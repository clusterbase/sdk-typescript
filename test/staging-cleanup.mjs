import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function removeSandbox(sandbox) {
  let observed = await sandbox.delete();
  const deadline = Date.now() + 120_000;
  while (observed.status !== "deleted" && Date.now() < deadline) {
    await delay(1000);
    observed = await sandbox.get();
  }
  assert.equal(
    observed.status,
    "deleted",
    `Cleanup incomplete for ${sandbox.id}`,
  );
  console.log(`Observed completed deletion for ${sandbox.id}`);
}
