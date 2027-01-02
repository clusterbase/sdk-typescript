import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { PNG } from "pngjs";
import { removeSandbox } from "./staging-cleanup.mjs";
import { testClient } from "./client.mjs";

const token = process.env.E2E_STAGING_AUTH_TOKEN;
if (!token) throw new Error("Set E2E_STAGING_AUTH_TOKEN");
const client = testClient({
  endpoint: "https://api.staging.clusterbase.dev",
  token,
  organizationId: process.env.E2E_ORG_ID,
});
let sandbox;
try {
  sandbox = await client.create({
    template: { system: "desktop" },
    ttlSeconds: 600,
  });
  console.log("Created", sandbox.id);
  await sandbox.waitUntilRunning();
  const screen = sandbox.desktop;
  const size = await screen.size();
  const { width, height } = PNG.sync.read(await screen.screenshot());
  assert.deepEqual(size, { width, height });
  console.log("Captured", size);
  await screen.withControl(async ({ mouse, keyboard, signal }) => {
    await mouse.move(100, 100);
    await keyboard.press("Escape");
    // Cross the original 60-second lease expiry.
    await delay(61000, undefined, { signal });
    await keyboard.press("Escape");
  });
  console.log("Input before and after lease renewal passed");
  const stop = new AbortController();
  await assert.rejects(
    screen.withControl(
      async () => {
        stop.abort();
        await new Promise(() => {});
      },
      { signal: stop.signal },
    ),
    { code: "cancelled" },
  );
  await screen.withControl(async ({ keyboard }) => keyboard.press("Escape"));
  console.log("Reacquired control after cancellation");
} finally {
  try {
    if (sandbox) await removeSandbox(sandbox);
  } finally {
    client.close();
  }
}
