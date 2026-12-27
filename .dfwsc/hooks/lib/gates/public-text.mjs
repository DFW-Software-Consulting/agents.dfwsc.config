import { parseShell } from '../shell.mjs'
import { secretText } from './secrets.mjs'

const publicTextCommand = /\bgit\s+(?:(?:-[^\s]+|--[^\s]+)\s+)*(?:commit|tag)\b|\bgh\s+(?:(?:-[^\s]+|--[^\s]+)\s+)*(?:pr|issue)\s+(?:create|edit|comment|review)\b/i
const privateTextPatterns = [
  { id: 'private-ip', pattern: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/ },
  { id: 'email', pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i },
  { id: 'private-host', pattern: /\b(?:localhost|[a-z0-9-]+\.(?:local|internal|lan))\b/i },
]

function publicationSegment(segment) {
  if (segment?.git?.sub === 'commit' || segment?.git?.sub === 'tag') return true
  const argv = segment?.argv
  if (!Array.isArray(argv) || argv[0] !== 'gh') return false
  let i = 1
  while (i < argv.length && argv[i].startsWith('-')) i += /^-(?:R|repo|H|hostname)$/.test(argv[i]) ? 2 : 1
  return argv[i] === 'pr' || argv[i] === 'issue'
    ? ['create', 'edit', 'comment', 'review'].includes(argv[i + 1])
    : false
}

const textFlags = new Set(['-m', '--message', '-b', '--body', '-t', '--title'])

/** Values of message/body/title options, each judged on its own (a value is a line-start context for assignments). */
function textValues(segment) {
  const argv = segment?.argv
  if (!Array.isArray(argv)) return []
  const values = []
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') break
    if (textFlags.has(arg) || (/^-[A-Za-z]*m$/.test(arg) && segment.git)) values.push(argv[++i] ?? '')
    else if (/^--(?:message|body|title)=/.test(arg)) values.push(arg.slice(arg.indexOf('=') + 1))
    else if (segment.git && /^-[A-Za-z]*m./.test(arg)) values.push(arg.slice(arg.indexOf('m') + 1))
  }
  return values
}

export function inspectPublicText(command, policy = {}) {
  const segments = parseShell(command, {}).segments ?? []
  const published = segments.filter(publicationSegment)
  const candidates = published.map((segment) => segment.text)
  if (!candidates.length && publicTextCommand.test(typeof command === 'string' ? command : '')) candidates.push(command)
  for (const segment of published) {
    if (textValues(segment).some((value) => secretText(value))) return 'credential'
  }
  for (const text of candidates) {
    for (const candidate of privateTextPatterns) {
      if (candidate.pattern.test(text)) return candidate.id
    }
    if (secretText(text)) return 'credential'
    for (const term of policy.blockedTerms ?? []) {
      if (typeof term === 'string' && term && text.toLowerCase().includes(term.toLowerCase())) return 'blocked-term'
    }
  }
  return null
}
