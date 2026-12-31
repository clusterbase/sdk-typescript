# Developing the TypeScript SDK

Open issues and pull requests in this public repository. Maintainers integrate accepted changes into Clusterbase Infra and sync the SDK source back here.

## Development and qualification

```sh
npm ci --ignore-scripts
npm run check
```

The vendored Sandbox schema tracks a tagged release of [clusterbase-proto](https://github.com/clusterbase/clusterbase-proto). To update, copy the released file into `schema/`, set the release tag in `scripts/check-schema.mjs`, and run:

```sh
npm run check:schema
npm run generate
npm run check
npm run test:staging
```

The staging gate uses the logged-in CCP staging context or
`E2E_STAGING_AUTH_TOKEN` and optional `E2E_ORG_ID`. It only targets
`api.staging.clusterbase.dev`, creates a short-lived Sandbox, discards
the initial reply and recovers it from another client. It checks concurrent
retries, execution, files and authentication, then observes deletion.
It does not deploy services. Local tests use a real native gRPC server and cover
deadlines, cancellation, identity, errors, and no replay/fallback.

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
