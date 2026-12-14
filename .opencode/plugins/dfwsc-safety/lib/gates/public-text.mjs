import { commandLines } from '../text.mjs'

const publicTextCommand = /\bgit\s+(?:commit|tag)\b|\bgh\s+(?:pr|issue)\s+(?:create|edit|comment|review)\b/i
const privateTextPatterns = [
  { id: 'private-ip', pattern: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/ },
  { id: 'email', pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i },
  { id: 'private-host', pattern: /\b(?:localhost|[a-z0-9-]+\.(?:local|internal|lan))\b/i },
]

export function inspectPublicText(command, policy = {}) {
  for (const line of commandLines(command)) {
    if (!publicTextCommand.test(line)) continue
    for (const candidate of privateTextPatterns) {
      if (candidate.pattern.test(line)) return candidate.id
    }
    for (const term of policy.blockedTerms ?? []) {
      if (typeof term === 'string' && term && line.toLowerCase().includes(term.toLowerCase())) return 'blocked-term'
    }
  }
  return null
}
