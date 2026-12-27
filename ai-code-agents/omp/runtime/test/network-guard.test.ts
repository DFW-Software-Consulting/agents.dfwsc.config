import { strict as assert } from "node:assert";
import https from "node:https";
import test from "node:test";

test("network guard refuses non-loopback fetch and node:https requests", async () => {
  const guard = (globalThis as any).__dfwscNetworkGuard;
  assert.ok(guard, "test/network-guard.mjs was not preloaded");
  const before = guard.blocked;
  await assert.rejects(() => fetch("https://api.anthropic.com/v1/messages"), /dfwsc-network-guard/);
  assert.throws(() => https.request({ hostname: "api.anthropic.com", path: "/v1/messages" }), /dfwsc-network-guard/);
  assert.equal(guard.blocked, before + 2);
});
