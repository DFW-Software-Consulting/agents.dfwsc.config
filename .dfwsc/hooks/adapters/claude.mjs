import { resolve } from 'node:path'

const editTools = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

// Claude host PreToolUse/Stop payload -> normalized gate event.
export function normalize(payload) {
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd()
  const projectRoot = process.env.CLAUDE_PROJECT_DIR || cwd
  const base = {
    host: 'claude',
    cwd,
    directory: projectRoot,
    projectRoot,
    sessionId: payload.session_id,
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
  if (editTools.has(name)) {
    const file = input.file_path ?? input.notebook_path
    const path = typeof file === 'string' ? resolve(cwd, file) : undefined
    return { ...event, kind: 'tool', tool: 'edit', input: { ...input, path, paths: path ? [path] : [] } }
  }
  if (name === 'Read') {
    return { ...event, kind: 'tool', tool: 'read', input: { ...input, path: input.file_path, limit: input.limit } }
  }
  if (name === 'Agent' || name === 'Task') {
    return { ...event, kind: 'tool', tool: 'subagent', input: { prompt: input.prompt, model: input.model, subagent_type: input.subagent_type } }
  }
  if (typeof name === 'string' && name.startsWith('mcp__')) return { ...event, kind: 'tool', tool: name, input }
  return { ...event, kind: 'tool', tool: 'other', input }
}
