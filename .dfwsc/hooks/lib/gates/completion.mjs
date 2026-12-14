import { readSnapshot, treeSnapshot, writeSnapshot } from '../git-state.mjs'
import { verificationStatus } from '../git.mjs'
import { receiptStatus } from '../evidence.mjs'

// Opt-in: the core only calls this gate when config.safety.completion.enabled === true.
// Fires on phase 'stop' only. SessionStart records the baseline (snapshotCompletion);
// without one (old installs), the first Stop records it and allows. Blocks when the tree changed since the last snapshot
// (first stop of a session, or the previous allowed stop) and no valid verification
// stamp covers the current HEAD. The snapshot is written only on allow, so a block
// is repeatable (Codex may run the hook twice) and stopHookActive ends the loop.
/**
 * SessionStart hook: record the tree as it is when the session begins, so the first
 * Stop can tell what the session changed. No-op when a snapshot already exists.
 */
export function snapshotCompletion(event, _config, _git) {
  const cwd = event?.cwd || event?.directory
  const session = event?.sessionId
  if (!cwd || !session) return
  if (readSnapshot(cwd, session) !== null) return
  const current = treeSnapshot(cwd)
  if (current) writeSnapshot(cwd, session, current)
}

export function inspectCompletion(event, config, git) {
  if (event?.phase !== 'stop') return null
  const cwd = event.cwd || event.directory
  const session = event.sessionId
  if (!cwd || !session) return null
  const current = treeSnapshot(cwd)
  if (!current) return null

  if (event.stopHookActive) {
    writeSnapshot(cwd, session, current)
    return null
  }
  const previous = readSnapshot(cwd, session)
  // No snapshot yet, or one in the old fingerprint format (no "v2:" prefix): record and allow.
  if (previous === null || typeof previous !== 'string' || !previous.startsWith('v2:')) {
    writeSnapshot(cwd, session, current)
    return null
  }
  if (previous === current) return null
  const status = (git?.verificationStatus ?? verificationStatus)(cwd, config?.content)
  if (status.ok || receiptStatus(cwd, config?.content).ok) {
    writeSnapshot(cwd, session, current)
    return null
  }
  return `This session changed the working tree or commits and they are not verified (${status.reason}) Run "dfwsc-stack verify-worktree" for dirty implementation work, or tell the user why checks are blocked/unverified. No commit is required. Publication still requires clean-HEAD "dfwsc-stack verify".`
}
