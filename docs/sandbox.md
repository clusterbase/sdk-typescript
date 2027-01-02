# Sandbox API reference

## Lifecycle API

- `client.create({ template, ttlSeconds, idempotencyKey? }, requestOptions)` returns an accepted handle. `creationPending` identifies a pending create receipt. `initial` retains the original observation; `launch` retains ready-create launch metadata.
- `client.getByKey(idempotencyKey)` looks up a keyed allocation without creating a sandbox.
- `client.connect(id)` fetches and reauthorizes an existing Sandbox.
- `client.list()` returns handles in the selected organization. A credential bound to one organization needs no selector. With multiple memberships, pass `organizationId` to the constructor for create and list.
- `sandbox.get()` returns a fresh observation with camelCase fields, a string lifecycle status, exact bigint `generation`, and nullable `expiresAt`.
- `sandbox.waitUntilRunning({ timeoutMs, signal })` waits for lifecycle state, not application readiness. Terminal states and authorization errors stop it.
- `sandbox.delete()` returns the observed teardown state. `destroying` does not mean cleanup has completed.
- `client.close()` releases the gRPC channel and cancels local calls. It does not delete Sandboxes. Close clients when their application scope ends, including when creation fails.

Select `{ system: 'development' }` or `{ name: 'tools/python', expectedBuildId: 'stb_...' }` explicitly. TTL is 60–86400 seconds; zero explicitly requests persistence for eligible system Sandboxes. Named templates reject zero TTL. No SDK default silently requests persistence.

The public client reads `CLUSTERBASE_ACCESS_TOKEN` at construction when `token` is omitted. An explicit token or token provider takes precedence. A missing credential fails the first request with `invalid_credentials` before dispatch.

Every operation accepts `{ timeoutMs, signal }`. Defaults match the service: 10 seconds for observations, 360 seconds for create, 120 seconds for delete or waiting, and 14 minutes for pause or resume. Budgets include token resolution. Token providers receive an AbortSignal and are called once per request. Authentication remains server-owned. The SDK connects to Clusterbase’s production Sandbox API over TLS. Native TLS certificate and hostname verification stay enabled. Standard Node/gRPC CA configuration applies; there is no insecure TLS option.

Use `await client.list()` to collect the organization's non-deleted sandboxes. Use `await client.listPage({ pageSize: 50, pageToken })` to read a single page. Start with an empty token and pass each returned `nextPageToken` to the next request until it is empty.

## Pause and resume

```ts
await sandbox.pause();
const state = await sandbox.get();
if (state.vmStatus === "paused") await sandbox.resume();
```

Pause preserves files and processes. It stops runtime billing once confirmed. Storage charges continue and the original expiry still applies. Repeating a pause is safe. Resume checks billing and capacity before starting the guest. Calling it on a running guest refreshes its idle timer.

A paused Sandbox keeps its lifecycle `status` of `"running"`. Check `vmStatus` on a fresh inventory read for the guest state. It can be absent when the guest state is unknown. Reading inventory does not wake the guest.

A lost reply or `sandbox_pause_pending` leaves the outcome uncertain. Check inventory before retrying with backoff.

## Recover a create after a timeout

Save a unique key with the job before sending the request. Reuse it with the same template and TTL after a timeout or restart.

```ts
const desktop = await client.create({
  template: { system: "desktop" },
  ttlSeconds: 600,
  idempotencyKey: job.id,
});
await desktop.waitUntilRunning();
```

Use `client.getByKey(job.id)` to inspect the sandbox without creating one. A lookup can return `not_found` while the original request is still in flight. Keys accept 1–128 ASCII letters, digits, dots, underscores and hyphens. Use the same organization and creating principal. Replays return current state and preserve the original expiry. Changed inputs conflict. After deletion the key stays spent, even after sandbox history expires.

## Commands and files

`commands.run(program, args?, options?)` runs an executable with literal arguments. Commands on a running sandbox can execute concurrently. Await a command before starting another that depends on its results. Use a shell explicitly for redirection or pipelines. The result includes stdout, stderr, exitCode, timedOut, error, and duration. The current guest merges stderr into stdout. A nonzero exit is a result. Request cancellation or expiry after dispatch can leave the command running. Execution is never replayed. Set `timeoutSeconds` for the guest command and `timeoutMs` for the whole request (default 10 seconds).

`files.list(path)` returns entries with names, paths, kinds and bigint byte sizes. `files.read(path)` returns a UTF-8 workspace preview with content and total byte size. Both operations report truncation. Check it before treating a result as complete. Reading or listing workspace files can wake a paused guest through the normal billing check or refresh a running guest’s idle timer. A lost response leaves those effects uncertain.

`files.writeText(path, text)` and `files.readText(path)` transfer complete workspace-relative UTF-8 files using the same 1 MiB limit and parent-directory rules as binary transfers. Reading preserves a leading BOM and replaces invalid UTF-8 with the replacement character.

Use `files.upload` and `files.download` for in-memory data up to 1 MiB. Pass a workspace-relative path and supply a `Uint8Array` for uploads. The parent directory must already exist. Upload atomically replaces the destination. Download returns the complete file. Use regular files. Directory paths must stay inside the workspace. Downloads reject symbolic links and files with multiple hard links. Both calls use normal Sandbox guest admission and accept request cancellation.

```ts
await sandbox.files.upload("input.bin", Uint8Array.of(0, 255, 128));
const connected = await client.connect(sandbox.id);
const bytes = await connected.files.download("input.bin");
```

### Stream files

Use a recent development or desktop Sandbox. Existing Sandboxes keep their original image. If streaming fails with `transfer_unavailable` and gRPC code 12, create a Sandbox from an updated image or use the in-memory methods for small files.

Use `uploadStream` with a Node.js readable or any async iterable of byte arrays. Pass the exact file size in bytes. The SDK closes a Node.js readable when the upload completes or fails. The SDK splits large chunks for you. The Sandbox replaces the destination atomically after the source ends with the expected byte count.

```ts
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

const { size } = await stat("input.zip");
await sandbox.files.uploadStream("input.zip", createReadStream("input.zip"), {
  size,
});

const download = sandbox.files.downloadStream("input.zip", { maxBytes: size });
const temp = await mkdtemp("./download-");
const partial = `${temp}/copy.zip`;
try {
  await pipeline(download, createWriteStream(partial));
  await rename(partial, "copy.zip");
} finally {
  await rm(temp, { recursive: true, force: true });
}
```

`downloadStream` starts when you read it. Use `for await` or `pipeline` and wait for completion before using the result. A transfer can still fail after the last byte. Set `maxBytes` to reject larger files up front. Zero permits only an empty file. Exiting the loop early cancels the download.

Both methods accept `signal` and `timeoutMs`. The SDK defaults to a two-minute timeout including authentication and guest admission. A larger `timeoutMs` allows more time for startup. The server still limits each transfer to two minutes after guest admission, or less if the Sandbox expires sooner. A 1 GiB file needs sustained throughput above 8.5 MiB/s to finish in time. Concurrent downloads share bandwidth. If you see `transfer_timeout`, try a smaller file or fewer simultaneous transfers. Increasing `timeoutMs` cannot extend the server limit.

A lost upload response leaves the result uncertain. Check the destination before retrying. The SDK never replays an upload.

## Interactive terminals

Use a terminal for full-screen tools and interactive shells. Pass arguments in the `args` array. Save `terminal.id` for reattachment. Working directory defaults to `/workspace`. Rows and columns must each be between 1 and 65535.

```ts
const size = { rows: 24, cols: 80 };
const terminal = await sandbox.terminals.start("/bin/sh", size);
try {
  await terminal.resize({ rows: 40, cols: 120 });
  await terminal.write(Buffer.from("pwd\nexit\n"));
  for await (const event of terminal) {
    if (event.type === "output") process.stdout.write(event.data);
    else console.error("Guest exit", event.exitCode);
  }
} finally {
  terminal.detach();
}
```

Read the event stream once. Await each write to respect backpressure and keep encoded requests within 64 KiB. Input and output are binary. The exit event carries the process status. A disconnect before exit leaves the outcome unknown. Never replay a launch or input automatically.

- `await sandbox.terminals.list()` returns live session IDs.
- `await sandbox.terminals.attach(id)` claims a detached session. One controller is allowed. Resize by one column and restore the original width to request a full-screen redraw.
- `terminal.detach()` or breaking the event loop releases the controller. The program continues without scrollback replay.
- `await sandbox.terminals.terminate(id)` stops the guest process.

Terminal operations can wake a guest and resume billing. Start and attach accept `timeoutMs` and `signal` for the whole connection, capped at one hour or the remaining Sandbox lifetime. The session can outlive that connection for up to 24 hours while the guest exists.

## Desktop access

Create a Sandbox with `template: { system: "desktop" }` and await `sandbox.waitUntilRunning()`. The desktop helpers require Node.js 22.12 or later. A normal SDK install includes their dependencies. If automation fails with `desktop_unavailable` after omitting optional dependencies, reinstall with `npm install --include=optional @clusterbase/sdk` to enable automation.

See the [desktop example](../examples/desktop.mjs) for a complete session. Each call to `size()` or `screenshot()` uses a fresh view grant. Screenshots return PNG bytes as a `Uint8Array` and support up to 16,777,216 pixels. The first complete frame can be blank while applications start.

`withControl(callback)` returns the callback result. It renews the exclusive lease while the callback runs and attempts release on every exit. A disconnect or failed renewal stops input. Actions are never replayed. Acquire fresh control explicitly after a conflict.

Await each action before sending another.

- `mouse.move(x, y)` uses zero-based pixel coordinates.
- `mouse.click(x, y)` sends a left click. Pass `"right"` as the third argument for a right click.
- `mouse.scroll(x, y, "down")` scrolls one step. Use `"up"` for the other direction.
- `keyboard.press(...keys)` presses a chord and releases the keys in reverse order. Use printable ASCII keys or names such as Enter, Escape, Shift, Control (Ctrl), Alt and Meta. Interpretation depends on the guest keyboard layout.

Pass `{ signal, timeoutMs }` as the last argument to `size`, `screenshot` or `withControl`. The default budget is 45 seconds for viewing and five minutes for control. Pass the callback’s `signal` to other asynchronous work to stop it when control ends. Release uses a separate deadline. If the callback and release both fail, the callback failure wins.

### Direct VNC access

A view grant lets a VNC client read the screen. A control lease also lets it send keyboard and pointer input.

```js
const view = await sandbox.desktop.view();
const lease = await sandbox.desktop.acquireControl({ ttlSeconds: 90 });
try {
  // Connect with lease.endpoint and lease.token, then renew before expiry.
  const renewedUntil = await lease.renew();
} finally {
  await lease.release();
}
```

Both grants expose a WSS `endpoint`, a secret `token`, and the original `expiresAt` timestamp. A Node.js WebSocket client connects to `/websockify` with the `binary` subprotocol and sends the grant token in the Authorization bearer header. Keep the token out of URLs and logs.

Both methods default to 60 seconds. View grants accept 1–3600 seconds and control leases accept 10–900 seconds. Renewal defaults to the TTL requested at acquisition and returns the new expiry timestamp. All four calls accept `timeoutMs` and `signal`. The SDK sends each mutation once. When the service rejects a stale fence, expired lease, or competing acquisition, it throws `DesktopLeaseConflictError`, a `SandboxError` with code `control_lease_conflict`. Acquire fresh control explicitly when needed.

## Failures and cleanup

`SandboxError` exposes a stable `code`, optional numeric `grpcCode`, `outcome`, and `sandboxId` when known. Waiting attaches `lastObservation`. Typed service reasons such as `payment_required` are preserved; raw gRPC diagnostic text and credentials are omitted. Missing or invalid typed details use a stable `grpc_<status>` code.

| Outcome     | Meaning                                                   |
| ----------- | --------------------------------------------------------- |
| `not_sent`  | The SDK did not dispatch the operation.                   |
| `rejected`  | A definitive gRPC rejection was received.                 |
| `unknown`   | Mutation effects are uncertain; do not blindly replay it. |
| `read_only` | The failed operation was an observation.                  |

The client disables gRPC retries and never falls back to HTTP. Lost replies, deadlines, and cancellation do not prove server rollback. An unkeyed create with a lost reply may leave an unknown ID; the SDK cannot promise cleanup of that resource. GET cannot reconstruct create-only launch metadata after a pending response. Use known IDs to inspect and clean up resources explicitly.
