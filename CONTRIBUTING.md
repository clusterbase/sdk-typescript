# Developing the TypeScript SDK

Open issues and pull requests in this public repository. Maintainers integrate accepted changes into Clusterbase Infra and sync the SDK source back here.

## Development and qualification

Run `npm ci --ignore-scripts` and `npm run check`. Local tests use real gRPC and WebSocket servers to exercise authentication, deadlines, cancellation and cleanup.

The Sandbox schema tracks a tagged [clusterbase-proto](https://github.com/clusterbase/clusterbase-proto) release. Copy the released file into `schema/`, update the tag in `scripts/check-schema.mjs`, then run `npm run check:schema`, `npm run generate`, `npm run check` and the staging gate.

Both staging tests target `api.staging.clusterbase.dev`, create a temporary Sandbox and verify deletion. Set `E2E_STAGING_AUTH_TOKEN` and optionally `E2E_ORG_ID`.

- `npm run test:staging` also accepts a logged-in CCP staging session. It tests recovery after a lost create reply, concurrent retries, execution, files and authentication.
- `npm run test:desktop:staging` verifies screenshots, input across lease expiry, cancellation and reacquisition.

## Source organization

Export public APIs from `src/index.ts`. Keep Sandbox operations in `src/sandbox/`, request deadlines and gRPC adapters in `src/transport/`, and generated bindings in `src/generated/`.

Add new services beside `sandbox/` as needed. Keep execution and files on the authenticated Sandbox API. Direct envd access would require a separate public contract.

## Release

From the repository root at the committed release revision, install the locked development dependencies and build the release artifact:

```sh
npm ci --ignore-scripts
version=$(node -p "require('./package.json').version")
archive="./clusterbase-sdk-$version.tgz"
npm pack
npm run check:tarball -- "$archive"
```

Packing runs the SDK gate. The tarball check installs the archive in a temporary consumer project and imports the public API.

Before publishing, qualify the production quickstart with the release artifact, including create, command execution, file access, reconnect, and observed deletion. Using the authorized public npm publisher for the `@clusterbase` scope, publish the same tested archive and verify installation from a fresh consumer project:

```sh
npm publish "$archive" --access public --registry=https://registry.npmjs.org/
consumer=$(mktemp -d)
cd "$consumer"
npm init -y
npm install --save-exact "@clusterbase/sdk@$version"
node --input-type=module -e 'import { SandboxClient } from "@clusterbase/sdk"; new SandboxClient({ token: "install-test" }).close();'
```

After verifying the npm install, publish GitHub Release notes for `v<version>` in this repository. Tag the public commit used to build the published tarball. Describe what developers can do with the release and include any upgrade steps.
