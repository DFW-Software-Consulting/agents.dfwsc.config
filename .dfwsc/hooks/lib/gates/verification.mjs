import { ghPrPattern, isGhPrCreate, parseShell } from '../shell.mjs'
import { UNPARSED } from './worktree.mjs'

const ghPrCreate = ghPrPattern('create')
const pushOrPr = (text) => /\bgit\b[\s\S]*\bpush\b/i.test(text) || ghPrCreate.test(text)
const pushExemption = /\bgit\b[\s\S]*\bpush\b[\s\S]*(?:--dry-run\b|(?:^|\s)-n(?:\s|$)|--delete\b|(?:^|\s)-d(?:\s|$))/i
const exemptArgs = new Set(['--dry-run', '-n', '--delete', '-d'])

const UNRESOLVED = 'The repository directory for this push or pull request could not be determined (missing cwd or dynamic cd/-C target); run it from a literal directory.'

// Every segment must be resolved: a push / gh pr create is checked in its own
// directory; an unresolved segment whose text names one is denied.
export function inspectVerification(event, config, git) {
  const { directory } = event
  if (!directory || config.value.safety?.requireVerificationBeforePush !== true) return null
  const { segments } = parseShell(event.input?.command, { cwd: event.cwd })
  const check = (dir) => {
    if (dir == null) return UNRESOLVED
    const verification = git.verificationStatus(dir, config.content)
    return verification.ok ? null : `${verification.reason} Run "dfwsc-stack verify" first.`
  }
  for (const seg of segments) {
    if (seg.git?.dynamicSub && !seg.opaque) return UNPARSED
    if (seg.unresolved || seg.opaque) {
      if (pushOrPr(seg.text) && !pushExemption.test(seg.text)) return UNPARSED
      continue
    }
    const target = (seg.git?.sub === 'push' && !seg.git.args.some((a) => exemptArgs.has(a))) || (seg.prog === 'gh' && isGhPrCreate(seg.argv))
    if (!target) continue
    const reason = check(seg.dir)
    if (reason) return reason
  }
  return null
}
