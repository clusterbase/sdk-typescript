import { randomBytes, randomUUID } from "node:crypto";
import { SandboxClient } from "@clusterbase/sdk";
import { keysyms } from "rfb2";
import { refreshScreen, saveScreenshot, withScreen } from "./screen.mjs";

const token = process.env.CLUSTERBASE_ACCESS_TOKEN;
if (!token) throw new Error("Set CLUSTERBASE_ACCESS_TOKEN");
const client = new SandboxClient({
  token,
  organizationId: process.env.CLUSTERBASE_ORGANIZATION_ID,
});

// This example uses the public Sandbox HTTP API for these desktop grants.
async function grant(sandboxId, method, path, body) {
  const url = new URL(
    `/api/v1/sandboxes/${encodeURIComponent(sandboxId)}/${path}`,
    "https://api.clusterbase.dev",
  );
  const response = await fetch(url, {
    method,
    redirect: "error",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`${method} ${path} returned HTTP ${response.status}`);
  if (response.status !== 204) return response.json();
}

let sandbox;
try {
  sandbox = await client.create({
    template: { system: "desktop" },
    ttlSeconds: 600,
  });
  console.log("Created", sandbox.id);
  await sandbox.waitUntilRunning();
  const view = await grant(sandbox.id, "POST", "ports/desktop/access", {
    ttl_seconds: 90,
  });
  await withScreen(view, saveScreenshot);
  console.log("Saved desktop.png");

  const control = await grant(sandbox.id, "POST", "desktop-control", {
    lease_id: `sbxcl_${randomUUID()}`,
    token: `sbxt_${randomBytes(32).toString("base64url")}`,
    ttl_seconds: 90,
  });
  try {
    await withScreen(control, async (screen) => {
      screen.keyEvent(keysyms.Escape, true);
      screen.keyEvent(keysyms.Escape, false);
      // Wait for a framebuffer response after sending the input.
      await refreshScreen(screen);
    });
  } finally {
    await grant(sandbox.id, "DELETE", "desktop-control", {
      lease_id: control.lease_id,
      fence: control.fence,
    });
  }
} finally {
  try {
    if (sandbox)
      console.log("Deletion state:", (await sandbox.delete()).status);
  } finally {
    client.close();
  }
}
