// Builds Claude-shaped PreToolUse payloads. Pure.
export type BridgeAgent = { kind?: string; id?: string; name?: string }
export type PayloadInput = { command: string; cwd: string; sessionId: string; agent?: BridgeAgent }
export type ToolPayloadInput = { toolName: string; toolInput: Record<string, unknown>; sessionId: string; agent?: BridgeAgent }

// One payload for any tool. `cwd` is not set here: runChain adds the resolved working directory to
// every payload, so the payload and the spawn always agree.
export function buildToolPayload(input: ToolPayloadInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    hook_event_name: "PreToolUse",
    tool_name: input.toolName,
    tool_input: input.toolInput,
    session_id: input.sessionId,
  }
  // Several scripts skip when agent_id is present, so it is set for subagents only.
  if (input.agent?.kind === "sub") {
    if (input.agent.id) payload.agent_id = input.agent.id
    if (input.agent.name) payload.agent_type = input.agent.name
  }
  return payload
}

// The bash call's payload.
export function buildPayload(input: PayloadInput): Record<string, unknown> {
  const { hook_event_name, tool_name, tool_input, ...rest } = buildToolPayload({ toolName: "Bash", toolInput: { command: input.command }, sessionId: input.sessionId, agent: input.agent })
  return { hook_event_name, tool_name, tool_input, cwd: input.cwd, ...rest }
}
