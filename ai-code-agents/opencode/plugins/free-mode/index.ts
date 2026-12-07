// Free mode swaps every non-internal subagent to one free model.
// It is enabled only by the model-profile launcher with OPENCODE_FREE=1.

type ModelRef = { providerID: string; id: string; variant?: string }

const EXCLUDED_AGENT_NAMES = new Set(["compaction", "title", "summary"])
const MIXED_ALLOWED_PROVIDERS = new Set(["opencode-go", "claude-agent"])
const DEFAULT_FREE_MODEL = "opencode-go/minimax-m3.1-flash-free"

const parseModel = (value: string): ModelRef | undefined => {
  const [ref, variant] = value.split("#", 2)
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return
  return {
    providerID: ref.slice(0, slash),
    id: ref.slice(slash + 1),
    ...(variant ? { variant } : {}),
  }
}

export async function setup(ctx: any) {
  if (process.env.OPENCODE_FREE !== "1") return

  const value = process.env.OPENCODE_FREE_MODEL || DEFAULT_FREE_MODEL
  const model = parseModel(value)
  if (!model) {
    console.error(`[free-mode] invalid OPENCODE_FREE_MODEL; free mode disabled`)
    return
  }

  const isMixed =
    process.env.OPENCODE_MODEL_PROFILE === "mixed" ||
    process.env.OPENCODE_DEFAULT_AGENT === "orchestrator-mixed"
  if (isMixed && !MIXED_ALLOWED_PROVIDERS.has(model.providerID)) {
    console.error(
      `[free-mode] OPENCODE_FREE_MODEL must use opencode-go/* or claude-agent/* in the mixed profile; free mode disabled`,
    )
    return
  }

  await ctx.agent.transform((editor: any) => {
    for (const agent of editor.list()) {
      if (agent.mode !== "subagent" || EXCLUDED_AGENT_NAMES.has(agent.id)) continue
      editor.update(agent.id, (draft: any) => {
        draft.model = model
      })
    }
    editor.update("title", (draft: any) => {
      draft.model = model
    })
  })
}

export default { id: "dfwsc.free-mode", setup }
