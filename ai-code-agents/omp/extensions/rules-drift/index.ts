// The omp rules in this folder are rewritten from the user's private Claude Code rules (~/.claude/CLAUDE.md), which omp
// does not read. ~/.claude/omp/source.sha256 records the version they were last written from. At session start of the
// main session this shows one line when the two differ or the record is missing. It never blocks, never shows any
// content and is quiet in subagents, without a UI and on a machine without that file. To accept a new version after
// bringing the rules up to date: sha256sum ~/.claude/CLAUDE.md | cut -d' ' -f1 > ~/.claude/omp/source.sha256
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type DriftDeps = { home?: string }

type Ctx = { agent?: { kind?: string }; hasUI?: boolean; ui?: { notify?: (text: string, kind?: string) => void } }
type Pi = { on: (event: string, handler: (event: unknown, ctx: Ctx | undefined) => unknown) => void }

const read = (path: string): Buffer | undefined => {
  try {
    return readFileSync(path)
  } catch {
    return undefined
  }
}

export function makeExtension(deps: DriftDeps = {}) {
  return (pi: Pi) => {
    pi.on("session_start", (_event, ctx) => {
      if (ctx?.agent?.kind === "sub" || ctx?.hasUI === false) return
      try {
        const claude = join(deps.home ?? homedir(), ".claude")
        const source = read(join(claude, "CLAUDE.md"))
        if (!source) return
        const accepted = /^[0-9a-f]{64}(?=\s|$)/.exec(read(join(claude, "omp", "source.sha256"))?.toString("utf8") ?? "")?.[0]
        if (accepted === createHash("sha256").update(source).digest("hex")) return
        ctx?.ui?.notify?.(
          `omp rules may be out of date: ~/.claude/CLAUDE.md ${accepted ? "changed since" : "has no"} ~/.claude/omp/source.sha256 (see the omp README, "Private rules").`,
          "warning",
        )
      } catch {
        // A warning that cannot be shown is dropped; the session starts as usual.
      }
    })
  }
}

export default makeExtension()
