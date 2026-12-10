// Keep the independent DFWSC reviewer on its approved route, regardless of
// per-call overrides. Read the sole model assignment source at call time.
import { readFileSync } from "node:fs"

const REVIEWER = "dfwsc-reviewer"
const SUBAGENT_TOOLS = new Set(["subagent", "task"])

export function routeReviewerCall(input: Record<string, unknown>) {
  const agentID = typeof input.agent === "string" ? input.agent : input.subagent_type
  if (agentID !== REVIEWER) return input

  const config = JSON.parse(readFileSync(new URL("../../global.opencode.json", import.meta.url), "utf8"))
  const model = config.agents?.[REVIEWER]?.model
  if (!model) throw new Error("[dfwsc-reviewer-route] missing approved reviewer binding; do not substitute another model")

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
