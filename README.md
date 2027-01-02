# Clusterbase SDK for TypeScript

Create sandboxes, run commands, and work with files from Node.js 22 or later.

[Sandbox API reference](docs/sandbox.md) · [Runnable example](https://github.com/clusterbase/sdk-typescript/blob/main/examples/lifecycle.mjs)

## Get started

Install the SDK in your Node.js project:

```sh
npm install @clusterbase/sdk
```

Set `CLUSTERBASE_ACCESS_TOKEN` to your Clusterbase access token and run:

```js
import { SandboxClient } from "@clusterbase/sdk";

const client = new SandboxClient();
let sandbox;
try {
  sandbox = await client.create({
    template: { system: "development" },
    ttlSeconds: 600,
  });
  await sandbox.waitUntilRunning();
  await sandbox.files.writeText("hello.txt", "Hello from Clusterbase!");
  const result = await sandbox.commands.run("cat", ["/workspace/hello.txt"]);
  console.log(result.stdout);
  const connected = await client.connect(sandbox.id);
  console.log(await connected.files.readText("hello.txt"));
} finally {
  try {
    if (sandbox) await sandbox.delete();
  } finally {
    client.close();
  }
}
```

This creates a billable sandbox and requests deletion on exit. A single-organization token is enough. For a multi-organization account, pass `{ organizationId }` to the constructor. Services can pass an explicit `token` string or token provider.

The [runnable lifecycle example](examples/lifecycle.mjs) performs this round trip and checks the command result.

## Stream a file into a sandbox

```ts
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

const { size } = await stat("data.csv");
await sandbox.files.uploadStream("data.csv", createReadStream("data.csv"), {
  size,
});
```

For downloads, use [`sandbox.files.downloadStream()`](docs/sandbox.md#stream-files) with a Node.js pipeline or a `for await` loop. Each transfer must finish within two minutes of guest admission. For larger files, check throughput on your connection first.

## Capture a desktop and send input

Use a running desktop Sandbox with Node.js 22.12 or later. A screenshot only needs view access. The SDK acquires and releases control around your input.

```js
const png = await sandbox.desktop.screenshot();

await sandbox.desktop.withControl(async ({ mouse, keyboard }) => {
  await mouse.click(320, 180);
  await keyboard.press("Enter");
});
```

The [desktop example](https://github.com/clusterbase/sdk-typescript/blob/main/examples/desktop.mjs) creates a billable desktop, writes `desktop.png` without overwriting an existing file, sends Escape and requests deletion. Run it from your project with `node node_modules/@clusterbase/sdk/examples/desktop.mjs`. See [desktop access](docs/sandbox.md#desktop-access) for timeouts, key combinations and direct VNC access.

## Learn more

- [Retrying a create](docs/sandbox.md#recover-a-create-after-a-timeout) — recover the same sandbox after a lost response.
- [Lifecycle and pagination](docs/sandbox.md#lifecycle-api) — create, reconnect, wait, list, and delete.
- [Commands and files](docs/sandbox.md#commands-and-files) — execute programs and transfer workspace files.
- [Failures and cleanup](docs/sandbox.md#failures-and-cleanup) — interpret errors and recover after a lost response.
- [Contributor guide](https://github.com/clusterbase/sdk-typescript/blob/main/CONTRIBUTING.md) — build, test, and release the SDK.
