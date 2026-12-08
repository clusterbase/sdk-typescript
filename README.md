# Cluster SDK for TypeScript

The shared TypeScript SDK for Cluster services, including Sandbox lifecycle, command execution, workspace previews, and binary file transfers
over public native gRPC. Product capabilities belong in this package as they are
implemented; templates and other service clients are not yet included.
The SDK supports Node.js 22+.
The public HTTP/JSON API remains available independently.

The first npm release is pending. Once published, install it in your Node.js project:

```sh
npm install @clusterbase/sdk
```

```ts
import { SandboxClient } from "@clusterbase/sdk";

const client = new SandboxClient({
  token: () => getCurrentAccessToken(),
});

let sandbox;
try {
  sandbox = await client.create({
    template: { system: "development" },
    ttlSeconds: 900,
  });
  console.log(sandbox.id); // Keep the ID even if waiting fails.
  await sandbox.waitUntilRunning({ timeoutMs: 120_000 });
  const reconnected = await client.connect(sandbox.id);
  const result = await reconnected.commands.run("sh", [
    "-c",
    "echo hello > /workspace/hello.txt",
  ]);
  if (result.timedOut || result.error || result.exitCode !== 0)
    throw new Error("Command failed");
  const file = await reconnected.files.read("/workspace/hello.txt");
  console.log(file.content); // hello
} finally {
  try {
    await sandbox?.delete();
  } finally {
    client.close();
  }
}
```

The package includes a runnable lifecycle example. Set
`CLUSTER_ACCESS_TOKEN` (set `CLUSTER_ORGANIZATION_ID` when choosing among multiple organizations),
then run `node node_modules/@clusterbase/sdk/examples/lifecycle.mjs` from the consuming project. It creates a billable sandbox and requests
cleanup in `finally`. Production qualification is pending for the initial release.

## Commands and files

`commands.run(program, args?, options?)` runs an executable with literal arguments.
Use a shell explicitly for redirection or pipelines. The result includes stdout,
stderr, exitCode, timedOut, error, and duration. The current guest merges stderr
into stdout. A nonzero exit is a result.
Request cancellation or expiry after dispatch can leave the command running.
Execution is never replayed. Set `timeoutSeconds` for the guest command and
`timeoutMs` for the whole request (default 10 seconds).

`files.list(path)` returns entries with names, paths, kinds and bigint byte sizes.
`files.read(path)` returns a UTF-8 workspace preview with content and total byte
size. Both operations report truncation. Check it before treating a result as
complete. Reading or listing workspace files can wake a paused guest through
the normal billing check or refresh a running guest’s idle timer. A lost
response leaves those effects uncertain.

For binary data, pass a workspace-relative path and a Uint8Array. Each transfer
supports 0 through 1,048,576 bytes. The parent directory must already exist.
Upload atomically replaces the destination. Download returns the complete file.
Use regular files. Directory paths must stay inside the workspace. Downloads
reject symbolic links and files with multiple hard links.
Both calls use normal Sandbox guest admission and accept request cancellation.

```ts
await sandbox.files.upload("input.bin", Uint8Array.of(0, 255, 128));
const connected = await client.connect(sandbox.id);
const bytes = await connected.files.download("input.bin");
```

## Lifecycle API

- `client.create({ template, ttlSeconds }, requestOptions)` returns an accepted
  handle. `creationPending` identifies a pending create receipt. `initial` retains
  the original observation; `launch` retains ready-create launch metadata.
- `client.connect(id)` fetches and reauthorizes an existing Sandbox.
- `client.list()` returns handles in the selected organization. A credential bound to one organization needs no selector. With multiple memberships, pass `organizationId` to the constructor for create and list.
- `sandbox.get()` returns a fresh observation with camelCase fields, a string
  lifecycle status, exact bigint `generation`, and nullable `expiresAt`.
- `sandbox.waitUntilRunning({ timeoutMs, signal })` waits for lifecycle state,
  not application readiness. Terminal states and authorization errors stop it.
- `sandbox.delete()` returns the observed teardown state. `destroying` does not
  mean cleanup has completed.
- `client.close()` releases the gRPC channel and cancels local calls. It does not
  delete Sandboxes. Close clients when their application scope ends, including
  when creation fails.

Select `{ system: 'development' }` or
`{ name: 'tools/python', expectedBuildId: 'stb_...' }` explicitly. TTL is
60–86400 seconds; zero explicitly requests persistence for eligible system
Sandboxes. Named templates reject zero TTL. No SDK default silently requests
persistence.

Every operation accepts `{ timeoutMs, signal }`. Defaults match the service:
10 seconds for observations, 360 seconds for create, and 120 seconds for delete
or waiting. Budgets include token resolution. Token providers receive an
AbortSignal and are called once per request. Authentication remains server-owned.
The SDK connects to Cluster’s production Sandbox API over TLS.
Native TLS certificate and hostname verification stay enabled. Standard Node/gRPC
CA configuration applies; there is no insecure TLS option.

## Failures and cleanup

`SandboxError` exposes a stable `code`, optional numeric `grpcCode`, `outcome`,
and `sandboxId` when known. Waiting attaches `lastObservation`. Typed service
reasons such as `payment_required` are preserved; raw gRPC diagnostic text and
credentials are omitted. Missing or invalid typed details use a stable
`grpc_<status>` code.

| Outcome     | Meaning                                                   |
| ----------- | --------------------------------------------------------- |
| `not_sent`  | The SDK did not dispatch the operation.                   |
| `rejected`  | A definitive gRPC rejection was received.                 |
| `unknown`   | Mutation effects are uncertain; do not blindly replay it. |
| `read_only` | The failed operation was an observation.                  |

The client disables gRPC retries and never falls back to HTTP. Lost replies,
deadlines, and cancellation do not prove server rollback. A lost create reply
may leave an unknown ID; the SDK cannot promise cleanup of that resource. GET
cannot reconstruct create-only launch metadata after a pending response. Use
known IDs to inspect and clean up resources explicitly.

## Source organization

One package contains the implemented service capabilities:

```text
src/
  index.ts                 # Public package exports
  sandbox/                 # Client, handle, observations, errors and models
  transport/               # Request options, deadlines and Sandbox gRPC adapter
  generated/               # Canonical protobuf bindings
```

Consumers import `SandboxClient` and its types from `@clusterbase/sdk`.
New service capabilities, such as templates, belong beside `sandbox/` when
implemented. Execution and file operations backed by envd belong on the Sandbox
capability through supported authenticated APIs. A direct envd client would need
its own supported public service contract. Transport currently includes the
concrete Sandbox adapter; generalize only when another implemented client needs
shared behavior.

## Release

From the repository root at the committed release revision, install the locked development dependencies and build the release artifact:

```sh
npm ci --ignore-scripts
npm pack
npm run check:tarball -- ./clusterbase-sdk-0.1.0.tgz
```

Packing runs the SDK gate. The tarball check installs the archive in a temporary consumer project and imports the public API. Use the version from `package.json` in the filename.

Before publishing, qualify the production quickstart with the release artifact, including create, command execution, file access, reconnect, and observed deletion. Using the authorized public npm publisher for the `@clusterbase` scope, publish the same tested archive and verify installation from a fresh consumer project:

```sh
npm publish ./clusterbase-sdk-0.1.0.tgz --access public --registry=https://registry.npmjs.org/
consumer=$(mktemp -d)
cd "$consumer"
npm init -y
npm install --save-exact @clusterbase/sdk@0.1.0
node --input-type=module -e 'import { SandboxClient } from "@clusterbase/sdk"; new SandboxClient({ token: "install-test" }).close();'
```

## Development and qualification

```sh
npm ci --ignore-scripts
npm run check
```

The public Sandbox schema in `schema/` comes from cluster-proto revision
`88adf9a611ce719ee893b6a56d40dfddf5643e61`. To update the contract, copy
the new public Sandbox schema, update the revision here, and regenerate the bindings.

```sh
npm run generate
npm run check
npm run test:staging
```

The staging gate uses the logged-in CCP staging context or
`E2E_STAGING_AUTH_TOKEN` and optional `E2E_ORG_ID`. It only targets
`api.staging.clusterbase.dev`, creates one short-lived Sandbox, validates SDK
lifecycle and rejected authentication, and observes deletion before returning.
It does not deploy services. Local tests use a real native gRPC server and cover
deadlines, cancellation, identity, errors, and no replay/fallback.

Use `await client.list()` to collect the organization's non-deleted sandboxes.
Use `await client.listPage({ pageSize: 50, pageToken })` to read a single page.
Start with an empty token and pass each returned `nextPageToken` to the next
request until it is empty.
