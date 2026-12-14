import { patchFilePaths } from '../lib/core.mjs'

// Codex PreToolUse/Stop payload -> normalized gate event.
export function normalize(payload) {
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd()
  const base = {
    host: 'codex',
    cwd,
    directory: cwd,
    projectRoot: cwd,
    sessionId: payload.session_id,
    turnId: payload.turn_id,
  }
  if (payload.hook_event_name === 'SessionStart') {
    return { ...base, phase: 'session-start', kind: 'tool', tool: 'session-start', input: {} }
  }
  if (payload.hook_event_name === 'Stop') {
    return { ...base, phase: 'stop', kind: 'tool', tool: 'stop', input: {}, stopHookActive: payload.stop_hook_active === true }
  }

  const name = payload.tool_name
  const input = payload.tool_input ?? {}
  const event = { ...base, phase: 'pre-tool' }
  if (name === 'Bash') return { ...event, kind: 'shell', tool: 'shell', input: { command: input.command } }
  if (name === 'apply_patch') {
    const text = typeof input.command === 'string' ? input.command : ''
    const paths = patchFilePaths(text, cwd)
    return { ...event, kind: 'tool', tool: 'edit', input: { path: paths[0], paths } }
  }
  if (name === 'Agent') {
    return { ...event, kind: 'tool', tool: 'subagent', input: { prompt: input.prompt, model: input.model, subagent_type: input.subagent_type } }
  }
  if (typeof name === 'string' && name.startsWith('mcp__')) return { ...event, kind: 'tool', tool: name, input }
  return { ...event, kind: 'tool', tool: 'other', input }
}
