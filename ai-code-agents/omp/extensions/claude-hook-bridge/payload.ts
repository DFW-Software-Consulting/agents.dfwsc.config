// Builds the Claude-shaped PreToolUse payload for a bash call. Pure.
export type BridgeAgent = { kind?: string; id?: string; name?: string }
export type PayloadInput = { command: string; cwd: string; sessionId: string; agent?: BridgeAgent }

export function buildPayload(input: PayloadInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: input.command },
    cwd: input.cwd,
    session_id: input.sessionId,
  }
  // Several scripts skip when agent_id is present, so it is set for subagents only.
  if (input.agent?.kind === "sub") {
    if (input.agent.id) payload.agent_id = input.agent.id
    if (input.agent.name) payload.agent_type = input.agent.name
  }
  return payload
}
