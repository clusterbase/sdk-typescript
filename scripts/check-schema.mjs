import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const release = "v0.1.0";
const schema = "cluster/infra/v1/sandbox.proto";
const upstream = await fetch(
  `https://raw.githubusercontent.com/clusterbase/clusterbase-proto/${release}/proto/${schema}`,
  { signal: AbortSignal.timeout(30_000) },
);
if (!upstream.ok)
  throw new Error(`Fetch schema at ${release}: HTTP ${upstream.status}`);
const local = await readFile(new URL(`../schema/${schema}`, import.meta.url));
assert.ok(
  local.equals(Buffer.from(await upstream.arrayBuffer())),
  `Vendored Sandbox schema differs from clusterbase-proto ${release}`,
);
