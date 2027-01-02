import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const [packed] = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
  }),
);
const files = packed.files.map((file) => file.path);
const publicFiles = [
  "docs/sandbox.md",
  "examples/lifecycle.mjs",
  "examples/desktop.mjs",
  "README.md",
  "package.json",
];
for (const path of ["dist/index.js", "dist/index.d.ts", ...publicFiles]) {
  assert.ok(files.includes(path), `Package is missing ${path}`);
}
assert.ok(
  files.every((path) => path.startsWith("dist/") || publicFiles.includes(path)),
);
