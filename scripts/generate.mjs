import { execFileSync } from "node:child_process";
import { readFile, writeFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const sources = [
  {
    directory: "schema",
    schema: "cluster/infra/v1/sandbox.proto",
    generated: "cluster/infra/v1/sandbox_pb.ts",
    output: "sandbox_pb.ts",
  },
  {
    directory: "node_modules/google-proto-files",
    schema: "google/rpc/status.proto",
    generated: "google/rpc/status_pb.ts",
    output: "status_pb.ts",
  },
];
await mkdir(path.join(root, "node_modules/.cache"), { recursive: true });
const scratch = await mkdtemp(
  path.join(root, "node_modules/.cache/sandbox-proto-"),
);
try {
  for (const source of sources) {
    execFileSync(
      path.join(root, "node_modules/.bin/buf"),
      [
        "generate",
        "--path",
        source.schema,
        "--template",
        JSON.stringify({
          version: "v2",
          plugins: [
            {
              local: path.join(root, "node_modules/.bin/protoc-gen-es"),
              out: scratch,
              opt: ["target=ts"],
            },
          ],
        }),
      ],
      {
        cwd: path.join(root, source.directory),
        stdio: "inherit",
      },
    );
    const generated = await readFile(
      path.join(scratch, source.generated),
      "utf8",
    );
    const output = path.join(root, "src/generated", source.output);
    if (process.argv.includes("--check")) {
      if ((await readFile(output, "utf8")) !== generated)
        throw new Error("Protobuf drift: run npm run generate");
    } else {
      await mkdir(path.dirname(output), { recursive: true });
      await writeFile(output, generated);
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
