import { SandboxClient } from "@clusterbase/sdk";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before running this example`);
  return value;
}
const client = new SandboxClient({
  organizationId: process.env.CLUSTERBASE_ORGANIZATION_ID,
  token: required("CLUSTERBASE_ACCESS_TOKEN"),
});
let sandbox;
try {
  sandbox = await client.create({
    template: { system: "development" },
    ttlSeconds: 900,
  });
  console.log(`Sandbox: ${sandbox.id}`);
  console.log(`Observed state: ${(await sandbox.waitUntilRunning()).status}`);
  const result = await sandbox.commands.run("sh", [
    "-c",
    "echo hello > /workspace/hello.txt",
  ]);
  if (result.exitCode !== 0 || result.timedOut || result.error)
    throw new Error("Command failed");
  const reconnected = await client.connect(sandbox.id);
  const file = await reconnected.files.read("/workspace/hello.txt");
  console.log(file.content);
} finally {
  try {
    if (sandbox)
      console.log(`Deletion state: ${(await sandbox.delete()).status}`);
  } finally {
    client.close();
  }
}
