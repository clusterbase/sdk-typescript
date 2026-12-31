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

The [desktop example](https://github.com/clusterbase/sdk-typescript/tree/main/examples/desktop) creates a billable graphical sandbox, saves a screenshot through a view grant, sends Escape under a control lease, releases control, and requests deletion. Use `sandbox.desktop.view()` to watch the screen and `sandbox.desktop.acquireControl()` to request input access. The returned lease exposes `renew()` and `release()`.

With Node.js 22.12 or later and `CLUSTERBASE_ACCESS_TOKEN` set, run:

```sh
git clone https://github.com/clusterbase/sdk-typescript.git
cd sdk-typescript/examples/desktop
npm ci --ignore-scripts
npm start
```

The example writes `desktop.png` in the current directory. Move an existing screenshot before running it again. Set `CLUSTERBASE_ORGANIZATION_ID` if your account belongs to multiple organizations.

## Learn more

- [Retrying a create](docs/sandbox.md#recover-a-create-after-a-timeout) — recover the same sandbox after a lost response.
- [Lifecycle and pagination](docs/sandbox.md#lifecycle-api) — create, reconnect, wait, list, and delete.
- [Commands and files](docs/sandbox.md#commands-and-files) — execute programs and transfer workspace files.
- [Failures and cleanup](docs/sandbox.md#failures-and-cleanup) — interpret errors and recover after a lost response.
- [Contributor guide](https://github.com/clusterbase/sdk-typescript/blob/main/CONTRIBUTING.md) — build, test, and release the SDK.
