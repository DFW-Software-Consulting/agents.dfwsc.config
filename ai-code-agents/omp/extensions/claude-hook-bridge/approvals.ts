// Merge approvals the person typed in omp. merge-gate.sh reads them from `host_approvals` when the
// hook payload has no transcript_path. No field in an omp session file proves a person typed a
// message, so the proof is omp's `input` event: the bridge records the phrase there, in memory only
// (never in a file a shell could write), and at tool_call hands the gate only the records whose
// message really is on the main session's current branch. A retracted, never sent or rewound message
// is not there. See the README for what this cannot see.
export type Approval = { text: string; at: number }

// The gate judges the phrase again (same pattern, repo, pull request, head and age); this only decides what is kept.
const PHRASE = /^merge\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+\s+[0-9a-f]{7,40}\.?$/i
const MAX_CHARS = 200
const MAX_RECORDS = 20
// Both are set by omp and by Claude Code in the shells they start for an agent.
const AGENT_SHELL_ENV = ["OMPCODE", "CLAUDECODE"]

type Session = { getSessionFile?: () => string | undefined; getBranch?: () => readonly any[] }
type Record_ = Approval & { file: string; session: Session }

// The whole message, or nothing: the trimmed text when it is exactly an approval phrase.
export function approvalPhrase(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined
  const t = text.trim()
  return t.length <= MAX_CHARS && PHRASE.test(t) ? t : undefined
}

export function agentShellMarker(env: Record<string, string | undefined>): string | undefined {
  return AGENT_SHELL_ENV.find((name) => env[name])
}

function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content) || content.some((c) => c?.type !== "text")) return undefined
  return content.map((c) => String(c.text)).join("").trim()
}

// Was this record's message sent, and is it still on the session's current branch?
function sent(r: Record_): boolean {
  if (r.session.getSessionFile?.() !== r.file) return false // new session or fork since it was typed
  return (r.session.getBranch?.() ?? []).some((e) => {
    const m = e?.type === "message" ? e.message : undefined
    if (m?.role !== "user" || m.attribution === "agent" || m.synthetic) return false
    const at = typeof m.timestamp === "number" ? m.timestamp : Date.parse(e.timestamp)
    return at >= r.at && messageText(m.content) === r.text
  })
}

export function makeApprovalStore() {
  const records: Record_[] = []
  return {
    // A repeat of a phrase replaces the record of one that never reached the session.
    drop(text: string): void {
      for (let i = records.length - 1; i >= 0; i--) if (records[i].text === text && !sent(records[i])) records.splice(i, 1)
    },
    add(text: string, at: number, session: Session): void {
      const file = session?.getSessionFile?.()
      if (!file) return // no session file: a subagent could not be matched to it
      records.push({ text, at, file, session })
      if (records.length > MAX_RECORDS) records.shift()
    },
    // The approvals this caller may use: the main session's own, or those of the session a subagent belongs to
    // (omp keeps a subagent's file under `<main session file without .jsonl>/`).
    forCaller(session: Session | undefined, kind: string | undefined): Approval[] {
      const file = session?.getSessionFile?.()
      if (!file) return []
      const own = (main: string) => (kind === "sub" ? main.endsWith(".jsonl") && file.startsWith(`${main.slice(0, -6)}/`) : file === main)
      return records.filter((r) => own(r.file) && sent(r)).map(({ text, at }) => ({ text, at }))
    },
  }
}
