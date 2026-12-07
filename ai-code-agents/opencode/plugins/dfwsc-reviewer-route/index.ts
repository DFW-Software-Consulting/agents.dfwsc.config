// DFWSC reviewer route guard. A DFWSC project installs its own `dfwsc-reviewer`
// subagent with no model; tools/model-profile.sh decides the personal route and
// exports it as OPENCODE_DFWSC_REVIEWER_ROUTE / OPENCODE_DFWSC_REVIEWER_MODEL.
//
// - Route blocked (provider-only profile without Claude, or free mode): the
//   subagent call is refused with an actionable error instead of running on
//   another model.
// - Route ok: the call is pinned to the approved reviewer model.
// - No launcher profile (plain `opencode`): the call is pinned to the approved
//   claude-agent/sonnet route explicitly, never left to inherit a model.
// - Per-call model overrides for the reviewer are always dropped: there is no
//   approved named fallback route, so capacity failures are reported, not rerouted.
//
// Written against the OpenCode V2 plugin API without importing @opencode/plugin,
// so it loads from this directory with no install step.

const REVIEWER = "dfwsc-reviewer"
const APPROVED_MODEL = "claude-agent/sonnet"
const SUBAGENT_TOOLS = new Set(["subagent", "task"])

type Env = Record<string, string | undefined>

/** Returns the rewritten subagent input, or throws when the reviewer route is blocked. */
export function routeReviewerCall(input: Record<string, unknown>, env: Env = process.env) {
  const agentID = typeof input.agent === "string" ? input.agent : input.subagent_type
  if (agentID !== REVIEWER) return input

  const route = env.OPENCODE_DFWSC_REVIEWER_ROUTE
  let model = APPROVED_MODEL
  if (route) {
    if (route !== "ok" || !env.OPENCODE_DFWSC_REVIEWER_MODEL) {
      const detail = route.startsWith("blocked:") ? route.slice("blocked:".length) : `invalid route ${route}`
      throw new Error(
        `[dfwsc-reviewer-route] dfwsc-reviewer is blocked: ${detail}. Report this blocker; do not substitute another reviewer or model.`,
      )
    }
    model = env.OPENCODE_DFWSC_REVIEWER_MODEL
  }

  const override = input.model
  if (override !== undefined && override !== "" && override !== model) {
    console.warn(`[dfwsc-reviewer-route] dropped reviewer model override ${String(override)}; using ${model}`)
  }
  return { ...input, model }
}

export async function setup(ctx: any) {
  await ctx.tool.hook("execute.before", (event: { tool: string; input: unknown }) => {
    if (!SUBAGENT_TOOLS.has(event.tool)) return
    const input = event.input as Record<string, unknown> | undefined
    if (!input) return
    event.input = routeReviewerCall(input)
  })
}

export default { id: "dfwsc.dfwsc-reviewer-route", setup }
