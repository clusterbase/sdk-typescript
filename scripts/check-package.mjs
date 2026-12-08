import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const [packed] = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
  }),
);
const files = packed.files.map((file) => file.path);
for (const path of [
  "dist/index.js",
  "dist/index.d.ts",
  "examples/lifecycle.mjs",
  "README.md",
  "package.json",
]) {
  assert.ok(files.includes(path), `Package is missing ${path}`);
}
assert.ok(
  files.every(
    (path) =>
      path.startsWith("dist/") ||
      ["examples/lifecycle.mjs", "README.md", "package.json"].includes(path),
  ),
);
