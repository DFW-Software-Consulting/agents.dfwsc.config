// Tests for the omp free-model-reserve extension: the free OpenCode Go models skip omp's usage reserve
// (they stay usable when the Go plan is nearly used up); paid Go models, contributor models and every other
// provider keep the reserve. Fakes only: no network, no model calls.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { isExemptModel, exemptResult } = await import(join(ompRoot, "extensions/free-model-reserve/decide.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/free-model-reserve/index.ts"))

const FREE = "subq-savant-1.4-free"
const acct = (state) => ({ credentialId: "c", credentialType: "api_key", state, remainingFraction: 0.08 })
const result = (state) => ({ state, accounts: [acct(state)] })

async function withLocalFreeModelConfig(allowTrains, run, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "free-model-reserve-"))
  const stateDir = join(root, "state")
  const configPath = join(root, "config.yml")
  const subSmall = options.subSmall ?? FREE
  const selectedTerms = options.selectedTerms
  mkdirSync(stateDir)
  writeFileSync(configPath, `modelRoles:
  sub-small: opencode-go/${subSmall}
  free-candidate: opencode-go/${options.modelId ?? "iceman-contributor-free"}
freeModelWatch:
  allowTrains: ${allowTrains ? "true" : "false"}
`)
  const state = {
    checkedAt: Date.now(),
    models: {
      [options.modelId ?? "iceman-contributor-free"]: { terms: options.modelTerms ?? "trains", tools: true, deprecated: false },
    },
  }
  if (selectedTerms) state.explicitSelections = { [options.selectionId ?? subSmall]: { terms: selectedTerms } }
  writeFileSync(join(stateDir, "state.json"), JSON.stringify(state))
  const previousConfig = process.env.OMP_FREE_MODELS_CONFIG
  const previousState = process.env.OMP_FREE_MODELS_STATE_DIR
  process.env.OMP_FREE_MODELS_CONFIG = configPath
  process.env.OMP_FREE_MODELS_STATE_DIR = stateDir
  try {
    return await run()
  } finally {
    if (previousConfig === undefined) delete process.env.OMP_FREE_MODELS_CONFIG
    else process.env.OMP_FREE_MODELS_CONFIG = previousConfig
    if (previousState === undefined) delete process.env.OMP_FREE_MODELS_STATE_DIR
    else process.env.OMP_FREE_MODELS_STATE_DIR = previousState
    rmSync(root, { recursive: true, force: true })
  }
}

test("isExemptModel: only opencode-go ids ending in -free, never contributor", () => {
  assert.equal(isExemptModel("opencode-go", FREE), true)
  assert.equal(isExemptModel("opencode-go", "deepseek-v4.1-flash"), false)
  assert.equal(isExemptModel("opencode-go", "iceman-contributor-free"), false)
  assert.equal(isExemptModel("opencode-go", "Contributor-Free"), false)
  assert.equal(isExemptModel("opencode-go", "free-looking-paid"), false)
  assert.equal(isExemptModel("openai-codex", FREE), false)
  assert.equal(isExemptModel("anthropic", FREE), false)
  assert.equal(isExemptModel(undefined, FREE), false)
  assert.equal(isExemptModel("opencode-go", undefined), false)
})

test("free model with the plan inside the reserve is reported healthy, accounts kept", () => {
  const out = exemptResult("opencode-go", FREE, result("reserve"))
  assert.equal(out.state, "healthy")
  assert.equal(out.accounts.length, 1)
  assert.equal(out.accounts[0].state, "healthy")
  assert.equal(out.accounts[0].remainingFraction, 0.08)
})

test("paid Go model with the plan inside the reserve still reports reserve", () => {
  assert.equal(exemptResult("opencode-go", "deepseek-v4.1-flash", result("reserve")).state, "reserve")
})

test("contributor free model is not exempt", () => {
  assert.equal(exemptResult("opencode-go", "iceman-contributor-free", result("reserve")).state, "reserve")
})

test("watcher-approved free candidates are exempt only with the explicit local allowlist", () => {
  const approved = new Set(["opencode-go/beam-contributor", "opencode-go/iceman-contributor-free"])
  assert.equal(exemptResult("opencode-go", "beam-contributor", result("reserve"), undefined, approved).state, "healthy")
  assert.equal(exemptResult("opencode-go", "beam-contributor:high", result("reserve"), undefined, approved).state, "healthy")
  assert.equal(exemptResult("opencode-go", "arbitrary-contributor-free", result("reserve"), undefined, approved).state, "reserve")
  assert.equal(exemptResult("opencode-go", "arbitrary-contributor-free:high", result("reserve"), undefined, approved).state, "reserve")
  assert.equal(exemptResult("opencode-go", "beam-contributor", result("reserve")).state, "reserve")
})

const clear = [{ credentialId: "c", blockedUntilMs: undefined }]
const blocked = [{ credentialId: "c", blockedUntilMs: Date.now() + 60000, providerTimed: true }]

test("spent plan (depleted by the usage windows only, no credential block): the free model stays healthy", () => {
  const out = exemptResult("opencode-go", FREE, result("depleted"), clear)
  assert.equal(out.state, "healthy")
  assert.equal(out.accounts[0].state, "healthy")
})

test("spent plan with a paid Go model, a contributor model, Codex or Claude still falls back", () => {
  for (const [p, m] of [["opencode-go", "deepseek-v4.1-flash"], ["opencode-go", "iceman-contributor-free"], ["openai-codex", "gpt-6.3-astra"], ["anthropic", "claude-opus-5-5"]]) {
    assert.equal(exemptResult(p, m, result("depleted"), clear).state, "depleted", `${p}/${m}`)
  }
})

test("a real block on the free model's credential (refused request, rate limit, 401) keeps depleted so the chain runs", () => {
  assert.equal(exemptResult("opencode-go", FREE, result("depleted"), blocked).state, "depleted")
  assert.equal(exemptResult("opencode-go", FREE, result("depleted"), [...clear, ...blocked]).state, "depleted")
})

test("when the block list cannot be read or is empty, depleted is kept (cannot tell safely)", () => {
  assert.equal(exemptResult("opencode-go", FREE, result("depleted"), undefined).state, "depleted")
  assert.equal(exemptResult("opencode-go", FREE, result("depleted"), []).state, "depleted")
  assert.equal(exemptResult("opencode-go", FREE, result("depleted")).state, "depleted")
})

test("unknown and healthy usage change nothing; Codex and Claude keep the reserve", () => {
  assert.equal(exemptResult("opencode-go", FREE, result("unknown")).state, "unknown")
  assert.equal(exemptResult("opencode-go", FREE, result("healthy")).state, "healthy")
  assert.equal(exemptResult("openai-codex", "gpt-6.3-astra", result("reserve")).state, "reserve")
  assert.equal(exemptResult("anthropic", "claude-opus-5-5", result("reserve")).state, "reserve")
  assert.equal(exemptResult("opencode-go", FREE, undefined), undefined)
  assert.deepEqual(exemptResult("opencode-go", FREE, { state: "reserve" }), { state: "healthy" })
})

// ---- wiring: the extension wraps authStorage.health.model once per registry ----

function harness({ calls = [], states = {}, blocks = clear } = {}) {
  const health = {
    async model(provider, opts) {
      calls.push([provider, opts?.modelId])
      if (states.throw) throw new Error("boom")
      return result(states[`${provider}/${opts?.modelId}`] ?? "reserve")
    },
  }
  const handlers = {}
  const limits = {
    credentialBlocks: (provider, sessionId, modelId) => {
      calls.push(["blocks", provider, modelId])
      if (blocks === "throw") throw new Error("no blocks")
      return blocks
    },
  }
  const ctx = (extra = {}) => ({ modelRegistry: { authStorage: { health, limits } }, ...extra })
  return { health, handlers, ctx, pi: { on: (e, f) => void (handlers[e] = f) }, calls }
}

test("wiring: after session_start the preflight sees free as healthy and paid as reserve; the original is still called", async () => {
  await withLocalFreeModelConfig(false, async () => {
    const h = harness()
    makeExtension({})(h.pi)
    await h.handlers.session_start({}, h.ctx())
    assert.equal((await h.health.model("opencode-go", { modelId: FREE, reserveFraction: 0.1 })).state, "healthy")
    assert.equal((await h.health.model("opencode-go", { modelId: "deepseek-v4.1-flash" })).state, "reserve")
    assert.equal((await h.health.model("opencode-go", { modelId: "iceman-contributor-free" })).state, "reserve")
    assert.equal((await h.health.model("openai-codex", { modelId: "gpt-6.3-astra" })).state, "reserve")
    assert.equal(h.calls.length, 4)
  })
})

test("wiring: explicit local allowTrains enables the cached free candidate", async () => {
  await withLocalFreeModelConfig(true, async () => {
    const h = harness()
    makeExtension({})(h.pi)
    await h.handlers.session_start({}, h.ctx())
    assert.equal((await h.health.model("opencode-go", { modelId: "iceman-contributor-free" })).state, "healthy")
    assert.equal((await h.health.model("opencode-go", { modelId: "beam-contributor" })).state, "reserve")
  })
})

test("wiring: active CLI evidence exempts the exact current sub-small", async () => {
  await withLocalFreeModelConfig(false, async () => {
    const h = harness()
    makeExtension({})(h.pi)
    await h.handlers.session_start({}, h.ctx())
    assert.equal((await h.health.model("opencode-go", { modelId: "iceman-contributor-free" })).state, "healthy")
  }, { subSmall: "iceman-contributor-free", selectedTerms: "trains" })

  await withLocalFreeModelConfig(false, async () => {
    const h = harness()
    makeExtension({})(h.pi)
    await h.handlers.session_start({}, h.ctx())
    assert.equal((await h.health.model("opencode-go", { modelId: "mystery-free" })).state, "healthy")
  }, { subSmall: "mystery-free", modelId: "mystery-free", modelTerms: "unknown", selectedTerms: "unknown" })
})

test("wiring: changed role and lost terms invalidate explicit reserve evidence", async () => {
  await withLocalFreeModelConfig(false, async () => {
    const h = harness()
    makeExtension({})(h.pi)
    await h.handlers.session_start({}, h.ctx())
    assert.equal((await h.health.model("opencode-go", { modelId: "iceman-contributor-free" })).state, "reserve")
  }, { subSmall: "iceman-contributor-free", selectedTerms: "trains", selectionId: "beam-contributor" })

  await withLocalFreeModelConfig(false, async () => {
    const h = harness()
    makeExtension({})(h.pi)
    await h.handlers.session_start({}, h.ctx())
    assert.equal((await h.health.model("opencode-go", { modelId: "iceman-contributor-free" })).state, "reserve")
  }, { subSmall: "iceman-contributor-free", modelTerms: "unknown", selectedTerms: "trains" })
})

test("wiring: a spent plan keeps the free model; a refused free request (credential blocked) falls back every time, with no loop", async () => {
  await withLocalFreeModelConfig(false, async () => {
    const spent = harness({ states: { [`opencode-go/${FREE}`]: "depleted", "opencode-go/deepseek-v4.1-flash": "depleted" } })
    makeExtension({})(spent.pi)
    await spent.handlers.session_start({}, spent.ctx())
    assert.equal((await spent.health.model("opencode-go", { modelId: FREE, sessionId: "s" })).state, "healthy")
    assert.equal((await spent.health.model("opencode-go", { modelId: "deepseek-v4.1-flash", sessionId: "s" })).state, "depleted")
    const refused = harness({ states: { [`opencode-go/${FREE}`]: "depleted" }, blocks: blocked })
    makeExtension({})(refused.pi)
    await refused.handlers.session_start({}, refused.ctx())
    for (let i = 0; i < 3; i++) assert.equal((await refused.health.model("opencode-go", { modelId: FREE })).state, "depleted")
    const broken = harness({ states: { [`opencode-go/${FREE}`]: "depleted" }, blocks: "throw" })
    makeExtension({})(broken.pi)
    await broken.handlers.session_start({}, broken.ctx())
    assert.equal((await broken.health.model("opencode-go", { modelId: FREE })).state, "depleted")
  })
})

test("wiring: wrapped once even when session_start runs for the parent and each subagent", async () => {
  const h = harness()
  makeExtension({})(h.pi)
  await h.handlers.session_start({}, h.ctx())
  const wrapped = h.health.model
  await h.handlers.session_start({}, h.ctx({ agent: { kind: "sub" } }))
  assert.equal(h.health.model, wrapped)
  await h.health.model("opencode-go", { modelId: FREE })
  assert.equal(h.calls.length, 1)
})

test("wiring: a failing preflight still throws to omp (which fails open); missing authStorage is silent", async () => {
  const h = harness({ states: { throw: true } })
  makeExtension({})(h.pi)
  await h.handlers.session_start({}, h.ctx())
  await assert.rejects(() => h.health.model("opencode-go", { modelId: FREE }))
  const bare = harness()
  makeExtension({})(bare.pi)
  assert.equal(await bare.handlers.session_start({}, { modelRegistry: {} }), undefined)
  assert.equal(await bare.handlers.session_start({}, undefined), undefined)
})

test("wiring: OMP_FREE_MODEL_RESERVE=keep leaves the preflight alone", async () => {
  const h = harness()
  const original = h.health.model
  makeExtension({ env: { OMP_FREE_MODEL_RESERVE: "keep" } })(h.pi)
  assert.deepEqual(Object.keys(h.handlers), [])
  assert.equal(h.health.model, original)
})
