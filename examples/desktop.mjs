import { SandboxClient } from "@clusterbase/sdk";
import { writeFile } from "node:fs/promises";

const token = process.env.CLUSTERBASE_ACCESS_TOKEN;
if (!token) throw new Error("Set CLUSTERBASE_ACCESS_TOKEN");
const client = new SandboxClient({
  token,
  organizationId: process.env.CLUSTERBASE_ORGANIZATION_ID,
});

let sandbox;
try {
  sandbox = await client.create({
    template: { system: "desktop" },
    ttlSeconds: 600,
  });
  console.log("Created", sandbox.id);
  await sandbox.waitUntilRunning();
  await writeFile("desktop.png", await sandbox.desktop.screenshot(), {
    flag: "wx",
    mode: 0o600,
  });
  console.log("Saved desktop.png");
  await sandbox.desktop.withControl(async ({ keyboard }) => {
    await keyboard.press("Escape");
  });
} finally {
  try {
    if (sandbox)
      console.log("Deletion state:", (await sandbox.delete()).status);
  } finally {
    client.close();
  }
}
