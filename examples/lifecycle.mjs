import { SandboxClient } from "@clusterbase/sdk";

const client = new SandboxClient({
  organizationId: process.env.CLUSTERBASE_ORGANIZATION_ID,
});
let sandbox;
try {
  sandbox = await client.create({
    template: { system: "development" },
    ttlSeconds: 900,
  });
  console.log(`Sandbox: ${sandbox.id}`);
  console.log(`Observed state: ${(await sandbox.waitUntilRunning()).status}`);
  await sandbox.files.writeText("hello.txt", "Hello from Clusterbase!\n");
  const result = await sandbox.commands.run("cat", ["/workspace/hello.txt"]);
  if (result.exitCode !== 0 || result.timedOut || result.error)
    throw new Error("Command failed");
  console.log(result.stdout);
  const reconnected = await client.connect(sandbox.id);
  console.log(await reconnected.files.readText("hello.txt"));
} finally {
  try {
    if (sandbox)
      console.log(`Deletion state: ${(await sandbox.delete()).status}`);
  } finally {
    client.close();
  }
}
