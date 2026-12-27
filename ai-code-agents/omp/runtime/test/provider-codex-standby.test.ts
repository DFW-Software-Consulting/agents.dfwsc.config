import { strict as assert } from "node:assert";
import test from "node:test";
import { UsageService } from "../packages/pi-ai/src/auth/usage.ts";
import type { UsageServiceDeps } from "../packages/pi-ai/src/auth/usage.ts";
import type { Model } from "../packages/pi-ai/src/types.ts";
import { transportFetch, withTransportFetch } from "../packages/pi-ai/src/utils/transport-fetch.ts";

const model = { provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://example.invalid" } as unknown as Model<"openai-codex-responses">;

test("Codex transport waits before every physical attempt and never sends early", async () => {
	const gate = Promise.withResolvers<void>();
	let calls = 0;
	const fetch = transportFetch(model, async () => { calls++; return new Response("ok"); }, async () => gate.promise);
	const attempt = fetch("https://example.invalid/v1/responses", { method: "POST" });
	await Promise.resolve();
	assert.equal(calls, 0);
	gate.resolve();
	await attempt;
	assert.equal(calls, 1);
});

test("Codex transport aborts a later physical attempt before dispatch", async () => {
	let waits = 0;
	let calls = 0;
	const controller = new AbortController();
	const fetch = transportFetch(model, async () => { calls++; return new Response("ok"); }, async signal => {
		waits++;
		if (waits === 2) { controller.abort(); throw controller.signal.reason; }
		signal?.throwIfAborted();
	});
	await fetch("https://example.invalid/v1/responses", { method: "POST" });
	await assert.rejects(fetch("https://example.invalid/v1/responses", { method: "POST", signal: controller.signal }));
	assert.equal(calls, 1);
	assert.equal(waits, 2);
});

test("non-Codex transport leaves the standby callback untouched", async () => {
	let standbyCalls = 0;
	const other = { ...model, api: "openai-responses" } as unknown as Model<"openai-responses">;
	const { fetch } = withTransportFetch(other, { fetch: async () => new Response("ok"), codexStandby: async () => { standbyCalls++; return true; } });
	await fetch("https://example.invalid/v1/responses", { method: "POST" });
	assert.equal(standbyCalls, 0);
});

test("standbyReports reads fresh Codex usage privately and coalesces concurrent polls", async () => {
	let fetches = 0;
	const usageProvider = { supports: () => true, fetchUsage: async () => ({ provider: "openai-codex", fetchedAt: ++fetches, limits: [] }) };
	const deps = {
		store: {}, pool: { providers: () => ["openai-codex"], entries: () => [] },
		overrides: { runtimeKey: () => "fixture-token", configKey: () => undefined, resolve: async (value: string) => value },
		refresher: {}, cache: { set: () => undefined }, blocks: {}, affinity: {}, strategies: {},
		usageProviders: () => usageProvider, fetch: async () => new Response("ok"), requestTimeoutMs: 1000,
		requestKey: async () => undefined, logger: { debug: () => undefined, warn: () => undefined },
	};
	const service = new UsageService(deps as unknown as UsageServiceDeps);
	const [first, second] = await Promise.all([service.standbyReports(), service.standbyReports()]);
	assert.equal(fetches, 1);
	assert.equal(first[0]?.fetchedAt, 1);
	assert.equal(second[0]?.fetchedAt, 1);
	const fresh = await service.standbyReports();
	assert.equal(fetches, 2);
	assert.equal(fresh[0]?.fetchedAt, 2);
});
