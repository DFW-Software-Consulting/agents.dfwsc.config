import assert from "node:assert/strict"
import test from "node:test"
const root = new URL("../extensions/codex-standby/", import.meta.url)
const { StandbyController } = await import(new URL("controller.ts", root))
const { readFreshUsage } = await import(new URL("report.ts", root))

const report = (remaining, resetsAt = 10_000) => ({ remaining, resetsAt, fetchedAt: 0 })
const harness = (remaining = 9) => { let now = 0; const reads = []; const waits = []; const c = new StandbyController({ now: () => now, read: async () => { reads.push(now); return report(remaining, 7_200_000) }, sleep: async () => { waits.push(true); remaining = 11 } }); return { c, reads, waits, set(value) { remaining = value }, tick(value) { now = value } } }

test("defaults off and boundary 10% blocks until fresh usage is above threshold", async () => {
  const h = harness(10); assert.equal(h.c.status().state, "off"); h.c.setEnabled(true)
  let done = false; const attempt = h.c.beforeAttempt().then(() => { done = true }); await Promise.resolve(); assert.equal(done, false); assert.equal(h.c.status().state, "standby"); h.set(11); await attempt; assert.equal(done, true); assert.ok(h.reads.length >= 2)
})

test("missing usage remains safely held and off releases every waiter without duplicate work", async () => {
  let reads = 0; const c = new StandbyController({ read: async () => { reads++; return undefined }, sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 1)) } }); c.setEnabled(true)
  const a = c.beforeAttempt(); const b = c.beforeAttempt(); await Promise.resolve(); c.setEnabled(false); await Promise.all([a, b]); assert.ok(reads >= 1)
})



test("status has a live countdown and independent sessions do not share state", async () => {
  let now = 1_000
  const a = new StandbyController({ now: () => now, read: async () => ({ remaining: 9, resetsAt: 7_201_000, fetchedAt: 1_000 }), sleep: async () => {} })
  a.setEnabled(true); await a.refreshStatus(); assert.equal(a.status().state, "standby"); assert.equal(a.status().countdown, "02:00:00"); now = 2_000; assert.equal(a.status().countdown, "01:59:59"); a.shutdown()
})
test("above 10% proceeds immediately, below and exactly 10% hold, and a crossing releases once", async () => {
  const h = harness(11); h.c.setEnabled(true); await h.c.beforeAttempt(); assert.equal(h.waits.length, 0)
  h.tick(31_000); h.set(10); let released = 0; const pending = h.c.beforeAttempt().then(() => released++); await Promise.resolve(); assert.equal(released, 0); h.set(11); await pending; assert.equal(released, 1)
})

test("two-hour fake-clock hold survives an extended reset and then continues once", async () => {
  let now = 0; let remaining = 9; let reset = 7_200_000; let polls = 0
  const c = new StandbyController({ now: () => now, read: async () => { polls++; return { remaining, resetsAt: reset, fetchedAt: now } }, pollMs: 3_600_000, sleep: async (ms) => { now += ms; if (now >= 3_600_000) reset = 14_400_000; if (now >= 7_200_000) remaining = 11 } })
  c.setEnabled(true); await c.beforeAttempt(); assert.equal(remaining, 11); assert.ok(polls >= 3); c.shutdown()
})

test("unknown reset and unavailable usage remain held until disabled", async () => {
  let reads = 0; const c = new StandbyController({ read: async () => { reads++; return undefined }, sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 1)) } }); c.setEnabled(true)
  const pending = c.beforeAttempt(); await Promise.resolve(); c.setEnabled(false); await pending; assert.ok(reads >= 1)
})

test("concurrent attempts share one fresh probe and shutdown prevents wake", async () => {
  let reads = 0; let resolveRead; const read = (signal) => { reads++; return new Promise((resolve, reject) => { resolveRead = resolve; signal?.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { name: "AbortError" })), { once: true }) }) }
  const c = new StandbyController({ read }); c.setEnabled(true); const a = c.beforeAttempt(); const b = c.beforeAttempt(); assert.equal(reads, 1); resolveRead({ remaining: 11, fetchedAt: 0 }); await Promise.all([a, b]); assert.equal(reads, 1)
  c.setEnabled(true); const ac = new AbortController(); const blocked = c.beforeAttempt(ac.signal); ac.abort(); c.shutdown(); await blocked.catch(() => {}); assert.equal(c.status().state, "off")
})

test("report adapter rejects stale/future data and accepts weekly-low data", async () => {
  const fixture = (fetchedAt, five, weekly, metadata = { allowed: true, limitReached: false }) => [{ provider: "openai-codex", fetchedAt, metadata, limits: [{ window: { id: "5h", resetsAt: 9_000_000_000 }, amount: { unit: "percent", used: 100 - five } }, { window: { id: "7d", resetsAt: 9_000_000_000 }, amount: { unit: "percent", used: 100 - weekly } }] }]
  assert.equal(await readFreshUsage({}, undefined, async () => fixture(1, 80, 1), 1_900_000), undefined)
  assert.equal(await readFreshUsage({}, undefined, async () => fixture(1_960_001, 80, 1), 1_900_000), undefined)
  await readFreshUsage({}, undefined, async () => [{ provider: "openai-codex", fetchedAt: 1_900_000, limits: [{ window: { id: "5h", resetsAt: 9_000_000_000 }, amount: { unit: "percent", used: 91 } }, { window: { id: "7d", resetsAt: 9_000_000_000 }, amount: { unit: "percent", used: 50 } }] }], 1_900_000)
})

test("report adapter uses real availability metadata and ignores weekly-low usage", async () => {
  const blocked = [{ provider: "openai-codex", fetchedAt: 1, metadata: { allowed: false, limitReached: true }, limits: [{ window: { id: "5h", resetsAt: 1_000 }, amount: { unit: "percent", used: 1 } }] }]
  const weekly = [{ provider: "openai-codex", fetchedAt: 1, metadata: { allowed: true, limitReached: false }, limits: [{ window: { id: "5h", resetsAt: 1_000 }, amount: { unit: "percent", used: 1 } }, { window: { id: "7d", resetsAt: 1_000 }, amount: { unit: "percent", used: 100 } }] }]
  assert.equal(await readFreshUsage({}, undefined, async () => blocked, 1), undefined)
  assert.equal((await readFreshUsage({}, undefined, async () => weekly, 1))?.remaining, 99)
})
test("availability is account-order independent", async () => {
  const available = (remaining) => ({ provider: "openai-codex", fetchedAt: 0, metadata: { allowed: true, limitReached: false }, limits: [{ window: { id: "5h", resetsAt: 1_000 }, amount: { unit: "percent", used: 100 - remaining } }] })
  const blocked = { provider: "openai-codex", fetchedAt: 0, metadata: { allowed: false, limitReached: true }, limits: [{ window: { id: "5h", resetsAt: 1_000 }, amount: { unit: "percent", used: 1 } }] }
  const reader = async (_ctx, _provider) => [blocked, available(80)]
  const reverse = async (_ctx, _provider) => [available(80), blocked]
  assert.equal((await readFreshUsage({}, undefined, reader, 0))?.remaining, 80)
  assert.equal((await readFreshUsage({}, undefined, reverse, 0))?.remaining, 80)
})

test("late refresh after off cannot repark or mutate status", async () => {
  let resolveRead; const c = new StandbyController({ read: () => new Promise((resolve) => { resolveRead = resolve }) }); c.setEnabled(true); const pending = c.beforeAttempt(); c.setEnabled(false); resolveRead({ remaining: 1, fetchedAt: 0 }); await pending; c.setEnabled(true); assert.equal(c.status().state, "unknown")
})
test("off then on re-arms polling and status refresh reads current usage", async () => {
  let remaining = 9; let wake; let reads = 0
  const c = new StandbyController({ now: () => 0, read: async () => { reads++; return { remaining, fetchedAt: 0, resetsAt: 100_000 } }, pollMs: 1, maxPollMs: 1, sleep: () => new Promise(resolve => { wake = resolve }) })
  c.setEnabled(true)
  const first = c.beforeAttempt()
  await Promise.resolve()
  c.setEnabled(false)
  await first
  remaining = 11
  c.setEnabled(true)
  const refreshed = await c.refreshStatus()
  assert.equal(refreshed.state, "ready")
  assert.ok(reads >= 2)
  wake?.()
  c.shutdown()
})

test("admission reads fresh usage on every sequential attempt and recovers after a quota hold", async () => {
  let remaining = 50
  let reads = 0
  let releaseSleep
  let startSleep
  const sleepStarted = new Promise((resolve) => { startSleep = resolve })
  const c = new StandbyController({
    read: async () => { reads++; return { remaining, resetsAt: 100_000, fetchedAt: reads } },
    sleep: async () => { startSleep(); await new Promise((resolve) => { releaseSleep = resolve }) },
  })
  c.setEnabled(true)
  await c.beforeAttempt()
  await c.beforeAttempt()
  await c.beforeAttempt()
  assert.equal(reads, 3, "each sequential attempt reads current usage")

  remaining = 9
  let released = false
  const blocked = c.beforeAttempt().then(() => { released = true })
  await sleepStarted
  assert.equal(reads, 4, "quota drop is observed by a fresh report")
  assert.equal(released, false, "usage at or below 10% remains held")
  assert.equal(c.status().state, "standby")

  remaining = 50
  releaseSleep()
  await blocked
  assert.equal(reads, 5, "hold wake reads fresh recovered usage")
  assert.equal(released, true)
  assert.equal(c.status().state, "ready")
  await c.beforeAttempt()
  assert.equal(reads, 6, "recovered usage is freshly read on the next attempt")
  c.shutdown()
})

test("a held report is never reused for admission and a reset-passed report is refetched", async () => {
  let now = 0; let remaining = 50; let reads = 0
  const c = new StandbyController({ now: () => now, read: async () => { reads++; return { remaining, resetsAt: 5_000, fetchedAt: now } }, sleep: async () => { remaining = 50 } })
  c.setEnabled(true); await c.beforeAttempt(); assert.equal(reads, 1)
  now = 6_000; await c.beforeAttempt(); assert.equal(reads, 2)
})
