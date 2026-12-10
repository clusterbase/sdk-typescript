# Clusterbase SDK for TypeScript

Create sandboxes, run commands, and work with files from Node.js 22 or later.

[Sandbox API reference](docs/sandbox.md) · [Runnable example](https://github.com/clusterbase/sdk-typescript/blob/main/examples/lifecycle.mjs)

## Get started

Install the SDK in your Node.js project:

```sh
npm install @clusterbase/sdk
```

## Connect

Set `CLUSTERBASE_ACCESS_TOKEN` to your Clusterbase access token. This example lists your sandboxes without creating one:

```js
import { SandboxClient } from "@clusterbase/sdk";

const token = process.env.CLUSTERBASE_ACCESS_TOKEN;
if (!token) throw new Error("Set CLUSTERBASE_ACCESS_TOKEN");

const client = new SandboxClient({ token });
try {
  for (const sandbox of await client.list()) {
    console.log(sandbox.id);
  }
} finally {
  client.close();
}
```

A token with access to one organization is enough. If you belong to several, pass `organizationId` alongside `token`.

## Run a command in a sandbox

Once a sandbox is running, pass the executable and its arguments separately:

```js
const result = await sandbox.commands.run("echo", ["Hello from Clusterbase"]);
console.log(result.stdout);
```

For the complete flow, run the lifecycle example from the cloned repository:

```sh
git clone https://github.com/clusterbase/sdk-typescript.git
cd sdk-typescript
npm ci --ignore-scripts
npm run build
node examples/lifecycle.mjs
```

It creates a billable development sandbox, waits for it to start, writes `hello` to a file, then reconnects by ID and reads the file back. It prints the sandbox ID and requests deletion on exit. For a multi-organization account, set `CLUSTERBASE_ORGANIZATION_ID` before running the example.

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

- [Lifecycle and pagination](docs/sandbox.md#lifecycle-api) — create, reconnect, wait, list, and delete.
- [Commands and files](docs/sandbox.md#commands-and-files) — execute programs and transfer workspace files.
- [Failures and cleanup](docs/sandbox.md#failures-and-cleanup) — interpret errors and recover after a lost response.
- [Contributor guide](https://github.com/clusterbase/sdk-typescript/blob/main/CONTRIBUTING.md) — build, test, and release the SDK.
