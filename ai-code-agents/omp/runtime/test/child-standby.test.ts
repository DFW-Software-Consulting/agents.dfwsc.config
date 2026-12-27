import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AuthStorage } from "../packages/pi-ai/src/auth-storage.ts";
import {
  createAgentSession,
  type CreateAgentSessionOptions,
} from "../packages/coding-agent/src/sdk.ts";
import { ModelRegistry } from "../packages/coding-agent/src/config/model-registry.ts";
import { initializeExtensions } from "../packages/coding-agent/src/modes/runtime-init.ts";
import type { AgentSession } from "../packages/coding-agent/src/session/agent-session.ts";
import type { StandbyController } from "../../extensions/codex-standby/controller.ts";
import { makeExtension as makeStandbyExtension } from "../../extensions/codex-standby/index.ts";

const codexId = "gpt-5.6-luna";
const WINDOW_MS = 7_200_000;
const TRANSPORT = "offline synthetic transport reached provider";

type UsageReport = {
  provider: string;
  fetchedAt: number;
  limits: Array<{ window: { id: string; resetsAt: number }; amount: { unit: "percent"; used: number } }>;
};
type SyntheticUsage = {
  standbyReports: () => Promise<UsageReport[]>;
  reports: () => Promise<UsageReport[]>;
};

const report = (remaining: number, at: number): UsageReport => ({
  provider: "openai-codex",
  fetchedAt: at,
  limits: [{ window: { id: "5h", resetsAt: at + WINDOW_MS }, amount: { unit: "percent", used: 100 - remaining } }],
});

const until = async (predicate: () => boolean, message: string, attempts = 300) => {
  for (let i = 0; i < attempts && !predicate(); i++) await delay(0);
  assert.ok(predicate(), message);
};

const settle = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return { rejected: false, message: "" };
  } catch (error) {
    return { rejected: true, message: error instanceof Error ? error.message : String(error) };
  }
};

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "omp-standby-child-"));
  const agentDir = join(root, "home", ".omp", "agent");
  const authStorage = await AuthStorage.create(join(agentDir, "auth.db"));
  await authStorage.credentials.upsert("openai-codex", { type: "api_key", key: "synthetic-codex" });
  await authStorage.credentials.upsert("anthropic", { type: "api_key", key: "synthetic-claude" });
  let current = report(50, Date.now());
  // The production bridge reads authStorage usage privately; stand in for live quota without endpoints.
  const usage = authStorage.usage as unknown as SyntheticUsage;
  usage.standbyReports = async () => [current];
  usage.reports = async () => [current];
  const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"), {
    fetch: async () => { throw new Error("offline child fixture model registry"); },
  });
  await modelRegistry.refresh();
  const model = modelRegistry.find("openai-codex", codexId);
  assert.ok(model, `registry did not load openai-codex/${codexId}`);
  // Make the parent's model observably different: the child must keep its own model.
  const parentModel = { ...model, id: "gpt-parent-marker", requestModelId: "gpt-parent-marker" };
  const childModel = { ...model, preferWebsockets: false };
  const claudeModel = modelRegistry.find("anthropic", "claude-sonnet-4-5");
  assert.ok(claudeModel, "registry did not load anthropic/claude-sonnet-4-5");

  let controller: StandbyController | undefined;
  type Bridge = { bind(value: StandbyController): void };
  const captureStandby = (pi: {
    on(event: string, handler: (event: unknown, ctx: { codexStandby?: Bridge }) => unknown): void;
  }) => {
    pi.on("session_start", (_event, ctx) => {
      const bridge = ctx.codexStandby;
      if (!bridge) return;
      const bind = bridge.bind.bind(bridge);
      bridge.bind = value => {
        controller = value;
        bind(value);
      };
    });
  };
  const standby = makeStandbyExtension({
    now: Date.now,
    pollMs: 5,
    maxPollMs: 5,
    readReports: async () => [current],
  });
  const parentResult = await createAgentSession({
    cwd: root,
    agentDir,
    modelRegistry,
    authStorage,
    model: parentModel,
    disableExtensionDiscovery: true,
    enableMCP: false,
    enableLsp: false,
    noContextFiles: true,
    extensions: [captureStandby, standby],
    getApiKey: () => "synthetic-codex",
    disableModelFallback: true,
  });
  await initializeExtensions(parentResult.session, {
    reportSendError: () => {},
    reportRuntimeError: () => {},
  });
  assert.ok(controller, "session_start did not bind parent standby controller");

  // This is the exact inherited option shape the task executor hands a child.
  const inheritedOptions = {
    cwd: root,
    agentDir,
    modelRegistry,
    authStorage,
    model: childModel,
    disableExtensionDiscovery: true,
    enableMCP: false,
    enableLsp: false,
    noContextFiles: true,
    getApiKey: () => "synthetic-codex",
    disableModelFallback: true,
    codexStandby: parentResult.session.codexStandby,
    codexStandbyEnabled: parentResult.session.codexStandbyEnabled,
  };
  const children: AgentSession[] = [];
  const createChild = async (overrides: Partial<CreateAgentSessionOptions> = {}) => {
    const result = await createAgentSession({ ...inheritedOptions, ...overrides });
    children.push(result.session);
    return result.session;
  };
  const childSession = await createChild();
  return {
    root,
    authStorage,
    controller,
    parentSession: parentResult.session,
    childSession,
    createChild,
    childModel,
    claudeModel,
    setReport: (remaining: number) => { current = report(remaining, Date.now()); },
    close: async () => {
      for (const child of children) child.dispose();
      parentResult.session.dispose();
      // Disposal records its exit entry asynchronously; let it land before the directory goes away.
      await delay(50);
      authStorage.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

type MockCall = { model: string };
const bodyModel = (body: BodyInit | null | undefined): string => {
  if (typeof body !== "string") return "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null || !("model" in parsed)) return "";
    return typeof parsed.model === "string" ? parsed.model : "";
  } catch {
    return "";
  }
};
function mockFetch(calls: MockCall[]) {
  const original = globalThis.fetch;
  // Bun's fetch type carries a preconnect static; the provider only calls it as a function.
  const replacement = (async (_input: string | URL | Request, init?: RequestInit) => {
    const model = bodyModel(init?.body);
    if (model !== "") calls.push({ model });
    return new Response(JSON.stringify({ error: { message: TRANSPORT } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  globalThis.fetch = replacement;
  return () => { globalThis.fetch = original; };
}

test("a child launched before activation holds its next attempt after the parent crosses, then resumes once on fresh recovery", async () => {
  const fx = await fixture();
  const calls: MockCall[] = [];
  const restoreFetch = mockFetch(calls);
  try {
    // Before crossing, the already-created child dispatches normally.
    await settle(fx.childSession.sendUserMessage("before crossing"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.model, codexId);

    // Parent crosses mid-task. The same child object now has to stop before any new provider request.
    // Low usage first: an initial refresh racing the flip must not cache a stale above-10% report.
    fx.setReport(5);
    fx.controller.setEnabled(true);
    const held = settle(fx.childSession.sendUserMessage("after crossing"));
    await until(() => fx.controller.status().state === "standby", "crossed child attempt did not enter standby");
    assert.equal(calls.length, 1, "the child dispatched while parent standby was active");

    // Fresh above-threshold usage lets the standby loop open the gate exactly once.
    fx.setReport(50);
    await held;
    await until(() => calls.length === 2, "recovered child attempt did not dispatch");
    assert.equal(calls.length, 2, "the held child attempt should resume with one provider dispatch");
    assert.equal(calls[1]?.model, codexId, "the child must keep its own model");
  } finally {
    restoreFetch();
    await fx.close();
  }
});

test("an active child can be released by off and a later repeated attempt is held again", async () => {
  const fx = await fixture();
  const calls: MockCall[] = [];
  const restoreFetch = mockFetch(calls);
  try {
    // Low usage first: an initial refresh racing the flip must not cache a stale above-10% report.
    fx.setReport(5);
    fx.controller.setEnabled(true);
    const first = settle(fx.childSession.sendUserMessage("held attempt one"));
    await until(() => fx.controller.status().state === "standby", "first child attempt did not enter standby");
    assert.equal(calls.length, 0);

    fx.controller.setEnabled(false);
    await first;
    await until(() => calls.length === 1, "off did not release the held child attempt");
    assert.equal(calls.length, 1, "off should release the held child once");

    // A repeat model attempt in the same child is gated again when the parent is re-enabled.
    fx.setReport(5);
    fx.controller.setEnabled(true);
    const second = settle(fx.childSession.sendUserMessage("held attempt two"));
    await until(() => fx.controller.status().state === "standby", "repeated child attempt did not enter standby");
    assert.equal(calls.length, 1, "repeated child attempt bypassed the inherited gate");

    fx.setReport(50);
    await second;
    await until(() => calls.length === 2, "recovery did not release the repeated child attempt");
    assert.equal(calls.length, 2);
  } finally {
    restoreFetch();
    await fx.close();
  }
});

test("async inherited callbacks across a worker-style boundary still gate and release", async () => {
  const fx = await fixture();
  const parentStandby = fx.parentSession.codexStandby;
  const parentEnabled = fx.parentSession.codexStandbyEnabled;
  assert.ok(parentStandby && parentEnabled);
  // Worker RPC exposes inherited functions as async remote callables. The enabled
  // callback resolves a Promise<boolean>, so it must never be tested for truthiness.
  const child = await fx.createChild({
    codexStandby: async signal => await parentStandby(signal),
    codexStandbyEnabled: async () => await parentEnabled(),
  });
  const calls: MockCall[] = [];
  const restoreFetch = mockFetch(calls);
  try {
    await settle(child.sendUserMessage("async child before crossing"));
    assert.equal(calls.length, 1);

    // Low usage first: an initial refresh racing the flip must not cache a stale above-10% report.
    fx.setReport(5);
    fx.controller.setEnabled(true);
    const held = settle(child.sendUserMessage("async child after crossing"));
    await until(() => fx.controller.status().state === "standby", "async child attempt did not enter standby");
    assert.equal(calls.length, 1, "async callback was treated as truthy while the child dispatched");

    fx.controller.setEnabled(false);
    await held;
    await until(() => calls.length === 2, "async child attempt did not resume after off");
    assert.equal(calls.length, 2);
  } finally {
    restoreFetch();
    await fx.close();
  }
});

test("aborting a parent-held child attempt cancels before dispatch and later release sends nothing", async () => {
  const fx = await fixture();
  const calls: MockCall[] = [];
  const restoreFetch = mockFetch(calls);
  try {
    // Low usage first: an initial refresh racing the flip must not cache a stale above-10% report.
    fx.setReport(5);
    fx.controller.setEnabled(true);
    const pending = fx.childSession.sendUserMessage("cancelled child attempt");
    await until(() => fx.controller.status().state === "standby", "cancelled child attempt did not enter standby");
    await fx.childSession.abort();
    await settle(pending);
    assert.equal(calls.length, 0);
    assert.equal(fx.controller.enabled, true);
    fx.setReport(50);
    await until(() => fx.controller.status().state === "ready", "standby did not observe recovery");
    assert.equal(calls.length, 0, "cancelled child work must not revive on later release");
  } finally {
    restoreFetch();
    await fx.close();
  }
});

test("a child's physical transport retry rechecks inherited standby after activation", async () => {
  const fx = await fixture();
  const calls: MockCall[] = [];
  const original = globalThis.fetch;
  // Bun's fetch type carries a preconnect static; the provider only calls it as a function.
  const replacement = (async (_input: string | URL | Request, init?: RequestInit) => {
    const model = bodyModel(init?.body);
    if (model === "") return new Response(null, { status: 500 });
    calls.push({ model });
    if (calls.length === 1) {
      // Cross mid-request, before the provider's retry reaches the wire.
      // Low usage first: an initial refresh racing the flip must not cache a stale above-10% report.
      fx.setReport(5);
      fx.controller.setEnabled(true);
      return new Response(JSON.stringify({ error: { message: TRANSPORT } }), {
        status: 500,
        headers: { "content-type": "application/json", "retry-after-ms": "0" },
      });
    }
    return new Response(JSON.stringify({ error: { message: TRANSPORT } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  globalThis.fetch = replacement;
  try {
    const stream = await fx.childSession.agent.streamFn(
      fx.childModel,
      { messages: [{ role: "user", content: "physical retry probe", timestamp: Date.now() }], tools: [] },
      { signal: new AbortController().signal, apiKey: "synthetic-codex" },
    );
    const consume = (async () => { for await (const _event of stream) {} })().catch(() => {});
    await until(() => calls.length === 1, "initial child transport attempt did not happen");
    await until(() => fx.controller.status().state === "standby", "retry did not enter the inherited gate");
    assert.equal(calls.length, 1, "the in-flight retry should be held");

    fx.controller.setEnabled(false);
    await consume;
    await until(() => calls.length === 2, "released retry did not reach the transport");
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = original;
    await fx.close();
  }
});

test("a Claude child dispatches while a Codex child stays held under the same standby", async () => {
  const fx = await fixture();
  const calls: MockCall[] = [];
  // The Anthropic transport does not use the mocked global fetch; point it at a loopback stub.
  const stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      calls.push({ model: bodyModel(await request.text()) });
      return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: TRANSPORT } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    },
  });
  fx.claudeModel.baseUrl = `http://127.0.0.1:${stub.port}`;
  const claudeChild = await fx.createChild({ model: fx.claudeModel, getApiKey: () => "synthetic-claude" });
  const restoreFetch = mockFetch(calls);
  try {
    // Low usage first: an initial refresh racing the flip must not cache a stale above-10% report.
    fx.setReport(8);
    fx.controller.setEnabled(true);
    const held = settle(fx.childSession.sendUserMessage("codex child under standby"));
    await until(() => fx.controller.status().state === "standby", "Codex child did not enter standby");
    assert.equal(calls.length, 0, "the Codex child dispatched while standby was active");

    await settle(claudeChild.sendUserMessage("claude child under standby"));
    await until(() => calls.length === 1, "Claude child was held by Codex standby", 2000);
    assert.equal(calls[0]?.model, "claude-sonnet-4-5");
    assert.equal(calls.length, 1, "the Codex child must remain held after the Claude child dispatched");

    fx.setReport(50);
    await held;
    await until(() => calls.length === 2, "Codex child did not resume after recovery");
    assert.equal(calls[1]?.model, codexId);
  } finally {
    stub.stop(true);
    restoreFetch();
    await fx.close();
  }
});
