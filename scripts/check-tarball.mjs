import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [archive] = process.argv.slice(2);
if (!archive) throw new Error("Pass the path to the packed SDK tarball");

const project = mkdtempSync(join(tmpdir(), "clusterbase-sdk-consumer-"));
try {
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ private: true }),
  );
  execFileSync(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      resolve(archive),
    ],
    { cwd: project, stdio: "inherit" },
  );
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      'import { SandboxClient } from "@clusterbase/sdk"; new SandboxClient({ token: "package-test" }).close();',
    ],
    { cwd: project, stdio: "inherit" },
  );
} finally {
  rmSync(project, { recursive: true, force: true });
}
