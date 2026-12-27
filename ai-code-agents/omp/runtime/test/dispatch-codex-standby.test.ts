import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldEventLoop, setTimeout as delay } from "node:timers/promises";
import { createNoOpUIContext } from "../packages/coding-agent/src/extensibility/extensions/noop-ui-context.ts";
import { decodeRequestBodyBytes } from "../packages/pi-ai/src/utils/request-body.ts";
import { AuthStorage } from "../packages/pi-ai/src/auth-storage.ts";
import { createAgentSession, type CreateAgentSessionResult } from "../packages/coding-agent/src/sdk.ts";
import { ModelRegistry } from "../packages/coding-agent/src/config/model-registry.ts";
import { Settings } from "../packages/coding-agent/src/config/settings.ts";
import { initializeExtensions } from "../packages/coding-agent/src/modes/runtime-init.ts";
import { makeExtension as makeStandbyExtension } from "../../extensions/codex-standby/index.ts";
import { makeExtension as makeUsageSwitchExtension } from "../../extensions/codex-usage-switch/index.ts";
import { clearOff, writeOff } from "../../extensions/codex-guard/state.ts";

const codexId = "gpt-5.6-luna";
const claudeId = "claude-sonnet-4-5";
const codex = `openai-codex/${codexId}`;
const claude = `anthropic/${claudeId}`;
const WINDOW_MS = 7_200_000;
const START = Date.UTC(2026, 0, 1);
const TRANSPORT_ERROR = /offline synthetic transport reached provider/;

type Outcome = "success" | "error";
type FixtureOptions = {
  initialRemaining?: number;
  codexOutcome?: Outcome;
  claudeOutcome?: Outcome;
  mainModel?: "codex" | "claude";
  claudeFallbackToCodex?: boolean;
};
type UsageReport = {
  provider: string;
  fetchedAt: number;
  limits: Array<{
    window: { id: string; resetsAt: number };
    amount: { unit: "percent"; used: number };
  }>;
};
type SyntheticUsage = {
  standbyReports: (signal?: AbortSignal) => Promise<unknown[]>;
  reports: (options?: { provider?: string }) => Promise<unknown[] | null>;
};
type Settled =
  | { status: "fulfilled" }
  | { status: "rejected"; error: unknown }
  | { status: "timeout" };
type StoppedMessages = readonly { role: string; stopReason?: string; errorMessage?: string }[];
type NetworkGuard = { denials: Array<{ api: string; target: string }> };

const readNetworkGuard = (): NetworkGuard | undefined => {
  const value: unknown = Reflect.get(globalThis, "__dfwscNetworkGuard");
  if (typeof value !== "object" || value === null || !("denials" in value) || !Array.isArray(value.denials)) {
    return undefined;
  }
  const denials: NetworkGuard["denials"] = [];
  for (const entry of value.denials) {
    if (typeof entry !== "object" || entry === null || !("api" in entry) || !("target" in entry)) return undefined;
    if (typeof entry.api !== "string" || typeof entry.target !== "string") return undefined;
    denials.push({ api: entry.api, target: entry.target });
  }
  return { denials };
};

const codexReport = (remaining: number, at: number, resetsAt: number): UsageReport => ({
  provider: "openai-codex",
  fetchedAt: at,
  limits: [{ window: { id: "5h", resetsAt }, amount: { unit: "percent", used: 100 - remaining } }],
});
const claudeReport = (at: number): UsageReport => ({
  provider: "anthropic",
  fetchedAt: at,
  limits: [{ window: { id: "5h", resetsAt: at + WINDOW_MS }, amount: { unit: "percent", used: 20 } }],
});
const offlineErrorBody = JSON.stringify({
  error: { type: "invalid_request_error", message: "offline synthetic transport reached provider" },
});
const offlineErrorResponse = (): Response =>
  new Response(offlineErrorBody, { status: 422, headers: { "content-type": "application/json" } });
const overloadedResponse = (): Response =>
  new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "offline synthetic overload" } }), {
    status: 529,
    headers: { "content-type": "application/json", "x-should-retry": "false" },
  });
const sseResponse = (events: readonly Record<string, unknown>[]): Response =>
  new Response(events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
const codexSuccessResponse = (): Response =>
  sseResponse([
    { type: "response.created", response: { id: "resp_offline", status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "msg_offline", type: "message", role: "assistant", status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      item_id: "msg_offline",
      part: { type: "output_text", text: "offline" },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      item_id: "msg_offline",
      delta: "offline",
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: "msg_offline",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "offline" }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_offline",
        status: "completed",
        output: [
          {
            id: "msg_offline",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "offline", annotations: [] }],
          },
        ],
        usage: {
          input_tokens: 1,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 2,
        },
      },
    },
  ]);
const claudeSuccessResponse = (): Response =>
  sseResponse([
    {
      type: "message_start",
      message: {
        id: "msg_offline",
        type: "message",
        role: "assistant",
        model: claudeId,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "offline" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);

const abortError = () => Object.assign(new Error("test standby sleep cancelled"), { name: "AbortError" });
type Waiter = { at: number; resolve: () => void; signal?: AbortSignal; onAbort?: () => void };

class ManualClock {
  #now: number;
  #waiters = new Set<Waiter>();
  constructor(start: number) { this.#now = start; }
  now = () => this.#now;
  get waiting(): number { return this.#waiters.size; }
  sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.reject(abortError());
    const pending = Promise.withResolvers<void>();
    const waiter: Waiter = { at: this.#now + Math.max(0, ms), resolve: pending.resolve, signal };
    if (signal) {
      waiter.onAbort = () => {
        this.#waiters.delete(waiter);
        pending.reject(abortError());
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    this.#waiters.add(waiter);
    return pending.promise;
  };
  async advanceTo(target: number): Promise<void> {
    assert.ok(target >= this.#now, "test clock cannot move backwards");
    this.#now = target;
    for (;;) {
      const due = [...this.#waiters].filter(waiter => waiter.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) return;
      this.#waiters.delete(due);
      if (due.signal && due.onAbort) due.signal.removeEventListener("abort", due.onAbort);
      due.resolve();
      await yieldEventLoop();
    }
  }
}

const settleWithin = async (promise: Promise<unknown>, ms = 3_000): Promise<Settled> => {
  return Promise.race([
    promise.then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    ),
    delay(ms).then(() => ({ status: "timeout" as const })),
  ]);
};

async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "omp-standby-dispatch-"));
  const agentDir = join(root, "home", ".omp", "agent");
  const clock = new ManualClock(START);
  const codexOutcome = options.codexOutcome ?? "success";
  const claudeOutcome = options.claudeOutcome ?? "success";
  let current = codexReport(options.initialRemaining ?? 50, START, START + WINDOW_MS);
  const guardPath = join(root, "guard.json");
  const admitted: string[] = [];
  const requestOrigins: string[] = [];
  const unexpectedRequests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const requestUrl = new URL(request.url);
      requestOrigins.push(requestUrl.origin);
      const path = requestUrl.pathname;
      const provider = path.includes("/responses") ? "openai-codex" : path.includes("/messages") ? "anthropic" : undefined;
      if (request.method !== "POST" || provider === undefined) {
        unexpectedRequests.push(`${request.method} ${path}`);
        return new Response("unexpected offline stub request", { status: 404 });
      }
      const raw = new Uint8Array(await request.arrayBuffer());
      let body = raw;
      try {
        body = decodeRequestBodyBytes(raw, request.headers.get("content-encoding"));
      } catch {}
      let modelId: string | undefined;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(body)) as { model?: unknown };
        if (typeof parsed.model === "string") modelId = parsed.model;
      } catch {}
      if (modelId === undefined) {
        unexpectedRequests.push(`${provider} request without model`);
        return new Response("missing model", { status: 400 });
      }
      admitted.push(`${provider}/${modelId}`);
      if (provider === "openai-codex") return codexOutcome === "success" ? codexSuccessResponse() : offlineErrorResponse();
      if (claudeOutcome === "success") return claudeSuccessResponse();
      return options.claudeFallbackToCodex ? overloadedResponse() : offlineErrorResponse();
    },
  });
  const guardDenialsAtStart = readNetworkGuard()?.denials.length ?? 0;
  let authStorage: AuthStorage | undefined;
  let sessionResult: CreateAgentSessionResult | undefined;
  try {
    authStorage = await AuthStorage.create(join(agentDir, "auth.db"));
    await authStorage.credentials.upsert("openai-codex", { type: "api_key", key: "synthetic-codex" });
    await authStorage.credentials.upsert("anthropic", { type: "api_key", key: "synthetic-claude" });
    const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"), {
      fetch: async () => { throw new Error("offline fixture model registry"); },
    });
    await modelRegistry.refresh();
    const model = modelRegistry.find("openai-codex", codexId);
    const fallback = modelRegistry.find("anthropic", claudeId);
    assert.ok(model, `registry did not load ${codex}`);
    assert.ok(fallback, `registry did not load ${claude}`);
    const stubUrl = `http://127.0.0.1:${server.port}`;
    model.baseUrl = stubUrl;
    fallback.baseUrl = stubUrl;
    assert.equal(modelRegistry.find("openai-codex", codexId)?.baseUrl, stubUrl, "registry did not retain the offline Codex target");
    assert.equal(modelRegistry.find("anthropic", claudeId)?.baseUrl, stubUrl, "registry did not retain the offline Claude target");

    // Synthetic usage adapters stand in for live OMP quota endpoints without changing extension or session wiring.
    const usage = authStorage.usage as unknown as SyntheticUsage;
    const claudeAt = () => claudeReport(clock.now());
    usage.standbyReports = async () => [current];
    usage.reports = async requestOptions => {
      if (requestOptions?.provider === "openai-codex") return [current];
      if (requestOptions?.provider === "anthropic") return [claudeAt()];
      return [current, claudeAt()];
    };

    const standby = makeStandbyExtension({
      now: clock.now,
      pollMs: 60_000,
      maxPollMs: 60_000,
      sleep: clock.sleep,
    });
    const usageSwitch = makeUsageSwitchExtension({
      now: clock.now,
      readChains: async () => ({ [codex]: [claude] }),
      readThresholds: async () => undefined,
      guardPath,
      env: { OMP_CODEX_GUARD_STATE: guardPath },
    });
    const settings = Settings.isolated({
      "retry.modelFallback": true,
      "retry.maxRetries": 0,
      "retry.fallbackChains": options.claudeFallbackToCodex ? { [claude]: [codex] } : { [codex]: [claude] },
      // Keep Codex on SSE and avoid background model traffic so each turn makes one observable request.
      "providers.openaiWebsockets": "off",
      "providers.cacheWarming": "off",
      "prewalk.enabled": false,
    });
    sessionResult = await createAgentSession({
      cwd: root,
      agentDir,
      modelRegistry,
      authStorage,
      model: options.mainModel === "claude" ? fallback : model,
      settings,
      disableExtensionDiscovery: true,
      enableMCP: false,
      enableLsp: false,
      noContextFiles: true,
      extensions: [standby, usageSwitch],
      getApiKey: () => "synthetic",
      disableModelFallback: false,
    });
    const notices: string[] = [];
    const uiContext = createNoOpUIContext(() => false);
    uiContext.notify = (message: string) => { notices.push(message); };
    const errors: Error[] = [];
    await initializeExtensions(sessionResult.session, {
      reportSendError: (_action, error) => errors.push(error),
      reportRuntimeError: error => errors.push(new Error(JSON.stringify(error))),
      uiContext,
    });
    const session = sessionResult.session;
    const storage = authStorage;
    const runner = session.extensionRunner;
    assert.ok(runner, "createAgentSession did not attach the extension runner");
    const runStandby = async (args: "on" | "off" | "status") => {
      const command = runner.getCommand("codex-standby");
      assert.ok(command, "codex-standby command missing");
      await runner.runScoped(() => command.handler(args, runner.createCommandContext(command.extensionPath)));
    };
    const until = async (predicate: () => boolean, message: string) => {
      for (let i = 0; i < 200 && !predicate(); i++) await yieldEventLoop();
      assert.ok(
        predicate(),
        `${message}; admitted=${JSON.stringify(admitted)} waiting=${clock.waiting} notices=${JSON.stringify(notices)} errors=${errors.map(error => error.message).join("; ")}`,
      );
    };
    const status = async () => {
      await runStandby("status");
      return notices.at(-1) ?? "";
    };
    const send = (text: string) => {
      const pending = session.sendUserMessage(text);
      return { pending, settled: settleWithin(pending) };
    };
    const assertOfflineOnly = (expectRequest: boolean) => {
      if (expectRequest) assert.ok(admitted.length > 0, "no provider request reached the local loopback stub");
      else assert.deepEqual(admitted, [], "aborted work reached the local loopback stub");
      const expectedOrigin = `http://127.0.0.1:${server.port}`;
      assert.ok(
        requestOrigins.every(origin => origin === expectedOrigin),
        `provider traffic left the local loopback stub: ${JSON.stringify(requestOrigins)}`,
      );
      assert.deepEqual(unexpectedRequests, [], "local loopback stub received unexpected requests");
      const guard = readNetworkGuard();
      if (guard) {
        assert.equal(
          guard.denials.length,
          guardDenialsAtStart,
          `network guard denied non-loopback request(s): ${JSON.stringify(guard.denials.slice(guardDenialsAtStart))}`,
        );
      }
    };
    return {
      root, clock, storage, session, admitted, errors, notices,
      guardPath, runStandby, status, send, until, assertOfflineOnly,
      setCodexReport: (remaining: number, resetsAt = clock.now() + WINDOW_MS) => {
        current = codexReport(remaining, clock.now(), resetsAt);
      },
      reset: START + WINDOW_MS,
      close: async () => {
        session.dispose();
        storage.close();
        server.stop(true);
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    sessionResult?.session.dispose();
    authStorage?.close();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

const expectPromptStopped = async (
  settled: Promise<Settled>,
  messages: StoppedMessages,
  pattern: RegExp | undefined,
  label: string,
  expectedStop = "error",
) => {
  const outcome = await settled;
  assert.notEqual(outcome.status, "timeout", `${label}: prompt did not settle`);
  if (outcome.status === "rejected") {
    const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    if (pattern) assert.match(message, pattern, `${label}: unexpected rejection message ${message}`);
    return;
  }
  const last = messages.at(-1);
  assert.equal(last?.role, "assistant", `${label}: no assistant message was recorded`);
  assert.equal(last?.stopReason, expectedStop, `${label}: unexpected assistant stop reason`);
  if (pattern) assert.match(last?.errorMessage ?? "", pattern, `${label}: unexpected assistant error ${last?.errorMessage ?? ""}`);
};
const expectPromptCompleted = async (settled: Promise<Settled>, messages: StoppedMessages, label: string) => {
  const outcome = await settled;
  assert.equal(outcome.status, "fulfilled", `${label}: prompt did not complete`);
  const last = messages.at(-1);
  assert.equal(last?.role, "assistant", `${label}: no assistant message was recorded`);
  assert.equal(last?.stopReason, "stop", `${label}: prompt stopped with ${last?.stopReason}`);
};

test("standby on stays Codex at 8% with Guard on, then automatic release dispatches Codex without Claude fallback", async () => {
  const fx = await fixture({ codexOutcome: "error" });
  try {
    await fx.runStandby("on");
    fx.setCodexReport(8, fx.reset);
    assert.match(await fx.status(), /^Codex Standby: on — standby \(8% remaining/);
    const { settled } = fx.send("standby codex probe");
    await fx.until(() => fx.clock.waiting > 0 || fx.admitted.length > 0, "standby did not hold the model dispatch");
    assert.deepEqual(fx.admitted, [], "low-usage Codex must be held before any provider dispatch");
    assert.equal(fx.clock.waiting > 0, true, "standby wait was not registered");

    await fx.clock.advanceTo(fx.reset - 1);
    assert.deepEqual(fx.admitted, [], "standby released before the reset time");
    fx.setCodexReport(50, fx.clock.now() + WINDOW_MS);
    await fx.clock.advanceTo(fx.reset + 60_000);

    await expectPromptStopped(settled, fx.session.messages, TRANSPORT_ERROR, "automatic release");
    assert.deepEqual(fx.admitted, [codex], "automatic release must dispatch Codex exactly once and never fall back to Claude");
    assert.match(await fx.status(), /^Codex Standby: on \(50% remaining\)/);
    assert.deepEqual(fx.errors, []);
    fx.assertOfflineOnly(true);
  } finally { await fx.close(); }
});

test("Guard off-to-on during a hold plus Standby off routes to Claude", async () => {
  const fx = await fixture();
  try {
    writeOff(fx.guardPath, fx.clock.now(), 60_000);
    await fx.runStandby("on");
    await fx.clock.advanceTo(fx.clock.now() + 30_000); // admission reuses a report younger than the 30s TTL
    fx.setCodexReport(8, fx.reset);
    const { settled } = fx.send("guard off to on probe");
    await fx.until(() => fx.clock.waiting > 0 || fx.admitted.length > 0, "standby did not hold the model dispatch");
    assert.deepEqual(fx.admitted, []);

    clearOff(fx.guardPath);
    await fx.runStandby("off");
    await expectPromptCompleted(settled, fx.session.messages, "Guard off-to-on release");
    assert.deepEqual(fx.admitted, [claude], "Guard on at 8% must route the released request to Claude");
    assert.deepEqual(fx.errors, []);
    fx.assertOfflineOnly(true);
  } finally { await fx.close(); }
});

test("Guard on-to-off during a hold plus Standby off sends Codex", async () => {
  const fx = await fixture();
  try {
    await fx.runStandby("on");
    await fx.clock.advanceTo(fx.clock.now() + 30_000); // admission reuses a report younger than the 30s TTL
    fx.setCodexReport(8, fx.reset);
    const { settled } = fx.send("guard on to off probe");
    await fx.until(() => fx.clock.waiting > 0 || fx.admitted.length > 0, "standby did not hold the model dispatch");
    assert.deepEqual(fx.admitted, []);

    writeOff(fx.guardPath, fx.clock.now(), 60_000);
    await fx.runStandby("off");
    await expectPromptCompleted(settled, fx.session.messages, "Guard on-to-off release");
    assert.deepEqual(fx.admitted, [codex], "Guard off at 8% must send the released request on Codex");
    assert.deepEqual(fx.errors, []);
    fx.assertOfflineOnly(true);
  } finally { await fx.close(); }
});

test("disabled standby keeps normal Guard-on routing to Claude", async () => {
  const fx = await fixture({ initialRemaining: 8 });
  try {
    assert.equal(await fx.status(), "Codex Standby: off");
    const { settled } = fx.send("disabled standby probe");
    await expectPromptCompleted(settled, fx.session.messages, "disabled standby");
    assert.deepEqual(fx.admitted, [claude], "normal policy at 8% with Guard on must route to Claude");
    assert.deepEqual(fx.errors, []);
    fx.assertOfflineOnly(true);
  } finally { await fx.close(); }
});

test("aborted held dispatch settles as aborted and is not sent when standby automatically releases", async () => {
  const fx = await fixture();
  try {
    await fx.runStandby("on");
    await fx.clock.advanceTo(fx.clock.now() + 30_000); // admission reuses a report younger than the 30s TTL
    fx.setCodexReport(8, fx.reset);
    const { settled } = fx.send("abort held probe");
    await fx.until(() => fx.clock.waiting > 0 || fx.admitted.length > 0, "standby did not hold the model dispatch");
    assert.deepEqual(fx.admitted, []);
    await fx.session.abort({ reason: "test abort of held dispatch" });

    await expectPromptStopped(settled, fx.session.messages, undefined, "aborted hold", "aborted");
    assert.deepEqual(fx.admitted, [], "aborted hold must not dispatch a provider call");
    assert.match(await fx.status(), /^Codex Standby: on — standby \(8% remaining/);

    fx.setCodexReport(50, fx.clock.now() + WINDOW_MS);
    await fx.clock.advanceTo(fx.reset + 60_000);
    await yieldEventLoop();
    assert.deepEqual(fx.admitted, [], "automatic release must not revive an aborted request");
    assert.deepEqual(fx.errors, []);
    fx.assertOfflineOnly(false);
  } finally { await fx.close(); }
});

test("standby on at 8% dispatches a Claude main-loop model immediately while Codex stays held", async () => {
  const fx = await fixture({ mainModel: "claude" });
  try {
    await fx.runStandby("on");
    fx.setCodexReport(8, fx.reset);
    assert.match(await fx.status(), /^Codex Standby: on — standby \(8% remaining/);
    const { settled } = fx.send("claude main loop probe");
    await expectPromptCompleted(settled, fx.session.messages, "Claude under Codex standby");
    assert.deepEqual(fx.admitted, [claude], "Claude must dispatch without waiting for Codex usage");
    assert.equal(fx.clock.waiting, 0, "a Claude request must not register a standby wait");
    assert.deepEqual(fx.errors, []);
    fx.assertOfflineOnly(true);
  } finally { await fx.close(); }
});

test("standby on keeps the Claude fallback chain for a Claude model", async () => {
  const fx = await fixture({ mainModel: "claude", claudeOutcome: "error", claudeFallbackToCodex: true });
  try {
    await fx.runStandby("on");
    const { settled } = fx.send("claude fallback under standby probe");
    // The loopback round trips are real I/O, so poll wall time rather than event-loop turns.
    for (let i = 0; i < 100 && fx.session.messages.at(-1)?.stopReason !== "stop"; i++) await delay(30);
    await expectPromptCompleted(settled, fx.session.messages, "Claude fallback under standby");
    assert.deepEqual(fx.admitted, [claude, codex], "Claude failure must still fall back to the configured chain under Standby");
    assert.deepEqual(fx.errors, []);
    fx.assertOfflineOnly(true);
  } finally { await fx.close(); }
});
