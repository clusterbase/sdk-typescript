import { SandboxClient } from "@clusterbase/sdk";
import { keysyms } from "rfb2";
import { refreshScreen, saveScreenshot, withScreen } from "./screen.mjs";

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
  const view = await sandbox.desktop.view({ ttlSeconds: 90 });
  await withScreen(view, saveScreenshot);
  console.log("Saved desktop.png");

  const control = await sandbox.desktop.acquireControl({ ttlSeconds: 90 });
  try {
    await withScreen(control, async (screen) => {
      screen.keyEvent(keysyms.Escape, true);
      screen.keyEvent(keysyms.Escape, false);
      // Wait for a framebuffer response after sending the input.
      await refreshScreen(screen);
    });
  } finally {
    await control.release();
  }
} finally {
  try {
    if (sandbox)
      console.log("Deletion state:", (await sandbox.delete()).status);
  } finally {
    client.close();
  }
}
