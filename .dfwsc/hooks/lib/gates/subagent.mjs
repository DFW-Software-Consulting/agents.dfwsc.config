export function inspectSubagent(tool, input, policy = {}) {
  if (!['subagent', 'task'].includes(tool) || input?.sessionID) return null
  if (policy.requireModel === true && (typeof input?.model !== 'string' || !input.model.trim())) return 'model-required'
  if (policy.requireAcceptanceCriteria === true) {
    const prompt = input?.prompt
    if (
      typeof prompt !== 'string'
      || !/\b(?:done when|acceptance criteria|acceptance check|success criteria)\b\s*[:\-]/i.test(prompt)
    ) return 'acceptance-criteria-required'
  }
  return null
}
