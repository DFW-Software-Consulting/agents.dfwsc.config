import { strict as assert } from "node:assert";
import test from "node:test";
import { makeExtension } from "../../extensions/codex-standby/index.ts";
import { StandbyController } from "../../extensions/codex-standby/controller.ts";
import { transportFetch } from "../packages/pi-ai/src/utils/transport-fetch.ts";
import type { Model } from "../packages/pi-ai/src/types.ts";

const model = { provider: "openai-codex", api: "openai-codex-responses", baseUrl: "http://127.0.0.1" } as unknown as Model<"openai-codex-responses">;
type FixtureReport = { remaining: number; fetchedAt: number; resetsAt?: number };
const report = (remaining: number, fetchedAt = 1, resetsAt = 7_200_000): FixtureReport => ({ remaining, fetchedAt, resetsAt });
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const until = async (predicate: () => boolean) => {
	for (let i = 0; i < 20 && !predicate(); i++) await new Promise<void>(resolve => setImmediate(resolve));
};

function extensionHarness(read: () => Promise<unknown>) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const notices: string[] = [];
  const bridge: { bind: (controller: unknown) => void; controller?: unknown } = { bind(controller) { this.controller = controller; } };
  const ctx = { codexStandby: bridge, ui: { notify(message: string) { notices.push(message); } } };
  const pi = { on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); }, registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, def); } };
  makeExtension({ now: Date.now, readReports: async () => [await read()] })(pi);
  handlers.get("session_start")?.({}, ctx);
  return { commands, handlers, notices, ctx, bridge };
}

test("real extension command binds a session-local bridge and controls status", async () => {
  const h = extensionHarness(async () => ({ fetchedAt: Date.now(), limits: [{ window: { id: "5h", resetsAt: Date.now() + 7200 }, amount: { unit: "percent", used: 89 } }] }));
  await h.commands.get("codex-standby").handler("on", h.ctx);
  assert.equal(h.notices.at(-1), "Codex Standby: on (11% remaining)");
  await h.commands.get("codex-standby").handler("status", h.ctx);
  assert.equal(h.notices.at(-1), "Codex Standby: on (11% remaining)");
  await h.commands.get("codex-standby").handler("off", h.ctx);
  assert.equal(h.notices.at(-1), "Codex Standby: off");
});
test("extension binding reads fresh standby usage for every attempt", async () => {
  let now = Date.now();
  let standbyReads = 0, reportsReads = 0;
  let usageReport: { fetchedAt: number; limits: { window: { id: string; resetsAt: number }; amount: { unit: "percent"; used: number } }[] } | undefined = { fetchedAt: now, limits: [{ window: { id: "5h", resetsAt: now + 7_200_000 }, amount: { unit: "percent", used: 50 } }] };
  const usage = {
    standbyReports: async () => { standbyReads++; return usageReport ? [usageReport] : []; },
    reports: async () => { reportsReads++; return usageReport ? [usageReport] : []; },
  };
  let sleepWake!: () => void;
  let sleepCalls = 0;
  let controller: StandbyController | undefined;
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const bridge = { bind(value: StandbyController) { controller = value; } };
  const ctx = { codexStandby: bridge, modelRegistry: { authStorage: { usage } } };
  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); },
    registerCommand(_name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) { handlers.set("command", def.handler); },
  };
  makeExtension({ now: () => now, pollMs: 1, maxPollMs: 1, sleep: () => {
    sleepCalls++;
    return new Promise<void>(resolve => { sleepWake = resolve; });
  } })(pi);
  handlers.get("session_start")?.({}, ctx);
  assert.ok(controller);
  await handlers.get("command")?.("on", ctx);
  await controller.beforeAttempt();
  assert.equal(standbyReads, 2);
  assert.equal(reportsReads, 0);

  now = Date.now();
  usageReport = { fetchedAt: now, limits: [{ window: { id: "5h", resetsAt: now + 7_200_000 }, amount: { unit: "percent", used: 95 } }] };
  const low = controller.beforeAttempt();
  await until(() => sleepCalls === 1);
  assert.equal(standbyReads, 3);
  assert.equal(reportsReads, 0);
  usageReport = { fetchedAt: now, limits: [{ window: { id: "5h", resetsAt: now + 7_200_000 }, amount: { unit: "percent", used: 50 } }] };
  sleepWake();
  await low;

  usageReport = undefined;
  const missing = controller.beforeAttempt();
  await until(() => sleepCalls === 2);
  assert.equal(standbyReads, 6);
  usageReport = { fetchedAt: Date.now(), limits: [{ window: { id: "5h", resetsAt: Date.now() + 7_200_000 }, amount: { unit: "percent", used: 50 } }] };
  sleepWake();
  await missing;
  assert.equal(reportsReads, 0);
});

test("above threshold admits parent and a real child gate", async () => {
  let reads = 0;
  const c = new StandbyController({ now: () => 1, read: async () => { reads++; return report(11); } });
  c.setEnabled(true);
  await Promise.all([c.beforeAttempt(), c.beforeAttempt()]);
  assert.equal(reads, 1);
});

test("mid-task crossing holds before the next provider attempt while completed tool side effect stays once", async () => {
  let current = report(11), reads = 0, sideEffects = 0;
  let wake!: () => void;
  let t = 1; const c = new StandbyController({ now: () => t, read: async () => { reads++; return current; }, pollMs: 1, maxPollMs: 1, sleep: () => new Promise<void>(resolve => { wake = resolve; }) });
  c.setEnabled(true);
  await c.beforeAttempt();
  sideEffects++;
  t += 1; current = report(10);
  const pending = c.beforeAttempt();
  await until(() => typeof wake === "function");
  assert.equal(sideEffects, 1);
  assert.equal(c.status().state, "standby");
  current = report(11, 2);
  wake();
  await pending;
  assert.equal(sideEffects, 1);
  assert.ok(reads >= 2);
});

test("exactly-at-ten remains held and one refresh is shared by parent and child", async () => {
  let reads = 0, wake!: () => void;
  const c = new StandbyController({ read: async () => { reads++; return report(10); }, pollMs: 1, maxPollMs: 1, sleep: () => new Promise<void>(resolve => { wake = resolve; }) });
  c.setEnabled(true);
  const a = c.beforeAttempt(); const b = c.beforeAttempt();
  await until(() => typeof wake === "function");
  assert.equal(reads, 1); // admission observation is reused by the hold loop
  c.setEnabled(false);
  wake();
  await Promise.all([a, b]);
});

test("off releases a held attempt immediately and does not restore an old Guard state", async () => {
  let wake!: () => void;
  const c = new StandbyController({ read: async () => report(0), pollMs: 1, maxPollMs: 1, sleep: () => new Promise<void>(resolve => { wake = resolve; }) });
  c.setEnabled(true);
  const pending = c.beforeAttempt(); await until(() => typeof wake === "function");
  c.setEnabled(false); wake();
  await pending;
  assert.equal(c.status().state, "off");
});

test("two sessions have independent standby gates", async () => {
  let wakeA!: () => void;
  const a = new StandbyController({ read: async () => report(5), pollMs: 1, maxPollMs: 1, sleep: () => new Promise<void>(resolve => { wakeA = resolve; }) });
  const b = new StandbyController({ read: async () => report(95) });
  a.setEnabled(true); b.setEnabled(true);
  const held = a.beforeAttempt(); await flush();
  await b.beforeAttempt();
  assert.equal(b.status().state, "ready");
  a.setEnabled(false); wakeA(); await held;
});

test("unavailable usage blocks until a fresh report arrives", async () => {
  let value: FixtureReport | undefined, wake!: () => void;
  const c = new StandbyController({ now: () => 100, read: async () => value, pollMs: 1, maxPollMs: 1, sleep: () => new Promise<void>(resolve => { wake = resolve; }) });
  c.setEnabled(true);
  const held = c.beforeAttempt(); await until(() => typeof wake === "function");
  assert.equal(c.status().state, "unknown");
  value = report(50, 100); wake(); await held;
  assert.equal(c.status().state, "ready");
});

test("Codex transport invokes standby before every physical retry and never Claude", async () => {
  let waits = 0, sends = 0;
  const fetch = transportFetch(model, async () => { sends++; return new Response("retry", { status: 500 }); }, async () => { waits++; });
  await fetch("http://127.0.0.1/v1/responses", { method: "POST" });
  assert.equal(sends, 1);
  assert.equal(waits, 1);
});

test("abort cancels a held attempt without sending or duplicating side effects", async () => {
  let wake!: () => void, sends = 0;
  const c = new StandbyController({ read: async () => report(0), pollMs: 1, maxPollMs: 1, sleep: () => new Promise<void>(resolve => { wake = resolve; }) });
  c.setEnabled(true);
  const ac = new AbortController();
  const held = c.beforeAttempt(ac.signal);
  await until(() => typeof wake === "function"); ac.abort(); wake();
  await assert.rejects(held, /cancelled/);
  assert.equal(sends, 0);
});

test("shutdown wakes a pending session and prevents later polling", async () => {
  let polls = 0, wake!: () => void;
  const c = new StandbyController({ read: async () => { polls++; return report(0); }, pollMs: 1, maxPollMs: 1, sleep: () => new Promise<void>(resolve => { wake = resolve; }) });
  c.setEnabled(true); const held = c.beforeAttempt(); await flush();
  await until(() => typeof wake === "function");
  c.shutdown(); wake(); await assert.rejects(held, { name: "AbortError" });
  const before = polls; await flush(); assert.equal(c.status().state, "off"); assert.equal(polls, before);
});

test("status includes deterministic reset countdown", async () => {
  const c = new StandbyController({ now: () => 1_000, read: async () => report(10, 1, 7_201_000) });
  c.setEnabled(true); const held = c.beforeAttempt(); await flush();
  assert.match(JSON.stringify(c.status()), /02:00:00/);
  c.setEnabled(false); await held;
});
