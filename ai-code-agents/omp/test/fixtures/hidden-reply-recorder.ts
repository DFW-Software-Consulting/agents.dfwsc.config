// Test-only extension, loaded before the hidden-reply extension: appends what the host really produced (the raw `task`
// tool_result and every tool_execution_update-visible progress detail it can see) to HR_RECORD as JSON lines.
import { appendFileSync } from "node:fs"
export default (pi: { on: (e: string, h: (ev: any, ctx: any) => unknown) => void }) => {
  pi.on("tool_result", (ev, ctx) => {
    if (ev?.toolName === "task" && ctx?.agent?.kind === "main") appendFileSync(process.env.HR_RECORD!, `${JSON.stringify({ content: ev.content, details: ev.details })}\n`)
    return undefined
  })
}
