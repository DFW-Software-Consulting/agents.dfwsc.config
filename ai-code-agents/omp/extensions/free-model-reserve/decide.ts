// Pure rules for the free-model-reserve extension. omp counts the free OpenCode Go models as part of the Go plan
// (the usage report is per API key, not per model), so a plan above 90% used puts them inside the usage reserve
// and omp falls back before the first request. The free models stay usable at the limit (opencode.ai/docs/go),
// so this one case is reported healthy. Everything else keeps the reserve.

export const GO_PROVIDER = "opencode-go"

// Only a free opencode-go model. A contributor model is not exempt.
export function isExemptModel(provider: unknown, modelId: unknown): boolean {
  if (provider !== GO_PROVIDER || typeof modelId !== "string") return false
  const id = modelId.toLowerCase()
  return id.endsWith("-free") && !id.includes("contributor")
}

type Health = { state?: string; accounts?: { state?: string }[] } & Record<string, unknown>

// A free model inside the reserve is healthy. A real exhaustion (depleted) and unknown stay as they are, so the
// normal fallback chain still runs when the plan is spent or the free model itself fails.
export function exemptResult<T extends Health | undefined>(provider: unknown, modelId: unknown, result: T): T {
  if (!result || result.state !== "reserve" || !isExemptModel(provider, modelId)) return result
  const accounts = Array.isArray(result.accounts) ? result.accounts.map((a) => (a?.state === "reserve" ? { ...a, state: "healthy" } : a)) : result.accounts
  return { ...result, state: "healthy", ...(accounts === undefined ? {} : { accounts }) } as T
}
