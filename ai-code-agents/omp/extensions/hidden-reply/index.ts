import { BAD_ID, ID, capText, findSave, readSaved, saveDraft, setOutcome } from "./store.ts"

type Ctx = {
  agent?: { kind?: string; id?: string; name?: string }
  hasUI?: boolean
  ui?: { notify?: (text: string, kind?: string) => void }
  sessionManager?: { getArtifactsDir?: () => string | null | undefined }
}
type TaskResult = { id?: string; agent?: string; exitCode?: number; aborted?: boolean; error?: string; output?: string }
type Block = { type?: string; text?: unknown }
// The fields of the `input` and `tool_result` events this extension reads.
type Ev = {
  text?: string
  images?: unknown[]
  toolName?: string
  content?: Block[]
  details?: { results?: TaskResult[]; progress?: { agent?: string }[] } & Record<string, unknown>
}
type Pi = {
  on: (event: string, handler: (event: Ev, ctx: Ctx) => unknown) => void
  registerTool?: (tool: Record<string, unknown>) => void
  registerCommand?: (name: string, def: { description: string; handler: (args: string, ctx: Ctx) => unknown }) => void
  sendMessage?: (message: Record<string, unknown>, options?: Record<string, unknown>) => unknown
  getActiveTools?: () => string[]
  setActiveTools?: (names: string[]) => unknown
  zod?: { object: (shape: Record<string, unknown>) => unknown; string: () => unknown }
}

export const AGENT = "reply-drafter"
export const TOOL = "hidden_reply_save"
// Whole child markers are dropped first; deleting can join the halves of a nested one (`[hidden-[hidden-reply]reply ...]`),
// so a second pass makes any opener left over inert by replacing only its `[` (which cannot create a new opener).
const MARKER = /\[\s*hidden-reply[^\]\n]*\]?/gi
const MARKER_OPEN = /\[(?=\s*hidden-reply)/gi
// The envelope tags a child could use to open or close a result of its own; kept as visible text, never as tags.
const TAGS = /<(?=\/?(?:output|task-result|task-summary)\b)/gi
const NOT_SAVED = "[hidden-reply NOT SAVED]\nThe draft was not saved, so there is nothing to expand for this attempt and the drafter's own hand-back was discarded."
const WITHHELD = "The reply-drafter result layout was not recognised, so the task result was withheld instead of shown uncapped."

// Soft workflow for a requested (opt-in) draft. `reply-drafter` (a `blocking: true` agent, so its result comes back inside the
// `task` call itself) saves the full draft with `hidden_reply_save`, which mints the id and stores the text privately,
// and hands back a bounded preview. The `task` result is then rewritten here, before the parent sees it: the marker comes
// from what the host really saved, never from the child's text, and the handback is cut to CAP code points. A bare
// `expand` or `/expand [id]` shows a saved draft without a model call. omp 19.8.14 has no hook that holds an ordinary
// reply before display, so nothing here gates anything but this delegated handback.
export function makeExtension() {
  return (pi: Pi) => {
    const dirOf = (ctx: Ctx) => ctx?.sessionManager?.getArtifactsDir?.() ?? undefined
    const isMain = (ctx: Ctx) => ctx?.agent?.kind === "main"

    // A warning notice in the TUI. Without a UI (rpc --no-ui, print) a notice is dropped, so it goes out as a
    // display-only row, which never reaches the model and never starts a turn.
    const tell = async (ctx: Ctx, text: string) => {
      if (ctx?.hasUI !== false && ctx?.ui?.notify) return ctx.ui.notify(text, "warning")
      await pi.sendMessage?.({ customType: "hidden-reply-notice", content: text, display: true, excludeFromContext: true })
    }

    const expand = async (ctx: Ctx, id?: string) => {
      const saved = await readSaved(dirOf(ctx), id)
      if (!saved.ok) return tell(ctx, saved.error)
      await pi.sendMessage?.({ customType: "hidden-reply-expand", content: saved.text, display: true, excludeFromContext: true })
    }

    if (pi.registerTool && pi.zod) {
      const z = pi.zod
      pi.registerTool({
        name: TOOL,
        label: "Save hidden reply",
        description: "Save the full text of a requested (opt-in) draft privately and get its id. Call it once with the complete draft; put the returned marker line first in your hand-back.",
        parameters: z.object({ text: z.string() }),
        async execute(_toolCallId: string, params: { text?: unknown }, _signal: unknown, _onUpdate: unknown, ctx: Ctx) {
          const out = (text: string, isError = false) => ({ content: [{ type: "text", text }], details: {}, isError })
          if (ctx?.agent?.kind !== "sub" || ctx.agent.name !== AGENT) return out("Only the reply-drafter agent can save a hidden reply.", true)
          const saved = await saveDraft(dirOf(ctx), ctx.agent.id ?? ctx.agent.name, typeof params?.text === "string" ? params.text : "")
          return saved.ok ? out(`[hidden-reply id=${saved.id}]`) : out(saved.error, true)
        },
      })
    }

    // Only reply-drafter gets the save tool: hide it from the main session and from every other agent.
    pi.on("session_start", async (_event, ctx) => {
      if (ctx?.agent?.kind === "sub" && ctx.agent.name === AGENT) return
      const active = pi.getActiveTools?.()
      if (active?.includes(TOOL)) await pi.setActiveTools?.(active.filter((name) => name !== TOOL))
    })

    pi.registerCommand?.("expand", {
      description: "Show the latest saved full reply of this session (or /expand <id>); no model call",
      handler: async (args, ctx) => {
        const words = String(args ?? "").trim().split(/\s+/).filter(Boolean)
        if (words.length > 1 || (words[0] !== undefined && !ID.test(words[0]))) return tell(ctx, BAD_ID)
        await expand(ctx, words[0])
      },
    })

    pi.on("input", async (event, ctx) => {
      if (!isMain(ctx) || event?.images?.length || String(event?.text ?? "").trim().toLowerCase() !== "expand") return undefined
      await expand(ctx)
      return { handled: true }
    })

    // The host writes each result as `<output>\n${result.output}\n</output>`. A child can put its own `</output>` and
    // `<task-result ...>` in its output, so no delimiter is searched for: the exact host-owned output string is the
    // span, and it must occur exactly once in exactly one text block. Anything else (not found, or ambiguous) cuts the
    // whole result instead, so an unexpected layout can never carry a draft or a forged marker through.
    const spanOf = (content: Block[], output: string): { block: Block; at: number } | undefined => {
      const needle = `<output>\n${output}\n</output>`
      let found: { block: Block; at: number } | undefined
      for (const block of content) {
        if (block.type !== "text" || typeof block.text !== "string") continue
        const at = block.text.indexOf(needle)
        if (at < 0) continue
        if (found || block.text.indexOf(needle, at + 1) >= 0) return undefined
        found = { block, at: at + "<output>\n".length }
      }
      return found
    }

    pi.on("tool_result", async (event, ctx) => {
      if (event?.toolName !== "task" || !isMain(ctx)) return undefined
      const results: TaskResult[] = Array.isArray(event.details?.results) ? event.details.results : []
      const drafts = results.filter((r) => r?.agent === AGENT && typeof r.id === "string")
      if (drafts.length === 0) {
        const ran = (Array.isArray(event.details?.progress) ? event.details.progress : []).some((p) => p?.agent === AGENT)
        // A same-named agent without `blocking: true` shadows ours: its handback arrives later as a background
        // result that no tool hook can rewrite. Say so instead of implying a cap.
        if (ran) await tell(ctx, "reply-drafter ran in the background, so its hand-back is not capped; use the blocking reply-drafter agent from this config.")
        return undefined
      }
      const original: Block[] = Array.isArray(event.content) ? event.content : []
      const content: Block[] = original.map((b) => ({ ...b }))
      const patched = results.map((r) => ({ ...r }))
      const edits: { block: Block; at: number; length: number; body: string }[] = []
      let exact = true
      for (const r of drafts) {
        const ok = r.exitCode === 0 && !r.aborted && !r.error
        const saved = ok ? await findSave(dirOf(ctx), r.id as string) : undefined
        await setOutcome(dirOf(ctx), saved ?? null)
        // A saved draft keeps the child's preview, minus child markers, any rejoined opener made inert (the host writes the only
        // marker). An unsaved one keeps none of the child's text: its own acceptance lines would claim a save.
        const rest = String(r.output ?? "").replace(MARKER, "").replace(MARKER_OPEN, "&#91;").replace(TAGS, "&lt;").replace(/^\n+/, "")
        const body = saved ? capText(`[hidden-reply id=${saved}]\n${rest}`) : NOT_SAVED
        patched[results.indexOf(r)].output = body
        const span = typeof r.output === "string" ? spanOf(content, r.output) : undefined
        if (span) edits.push({ ...span, length: r.output!.length, body })
        else exact = false
      }
      const sorted = edits.sort((x, y) => y.at - x.at)
      const overlap = sorted.some((x, i) => sorted.some((y, j) => i !== j && x.block === y.block && x.at < y.at + y.length && y.at < x.at + x.length))
      if (!exact || overlap) {
        const only = patched.filter((r) => r.agent === AGENT).map((r) => r.output).join("\n")
        return { content: [{ type: "text", text: capText(`${WITHHELD}\n${only}`) }], details: { ...event.details, results: patched } }
      }
      for (const e of sorted) e.block.text = `${(e.block.text as string).slice(0, e.at)}${e.body}${(e.block.text as string).slice(e.at + e.length)}`
      return { content, details: { ...event.details, results: patched } }
    })
  }
}
export default makeExtension()
