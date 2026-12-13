import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export function inspectRead(tool, input, policy = {}, directory = '') {
  if (tool !== 'read' || policy.enabled !== true) return null
  const path = input?.path ?? input?.filePath
  if (typeof path !== 'string') return null
  const fullPath = resolve(directory, path)
  try {
    const content = readFileSync(fullPath)
    const maxBytes = Number.isFinite(policy.maxBytes) ? policy.maxBytes : 30_000
    const maxLines = Number.isFinite(policy.maxLines) ? policy.maxLines : 300
    const requestedLimit = input?.limit
    if (
      (content.byteLength > maxBytes || content.toString('utf8').split(/\r?\n/).length > maxLines)
      && !(Number.isInteger(requestedLimit) && requestedLimit > 0 && requestedLimit <= maxLines)
    ) return 'bounded-read-required'
  } catch {
    return null
  }
  return null
}
