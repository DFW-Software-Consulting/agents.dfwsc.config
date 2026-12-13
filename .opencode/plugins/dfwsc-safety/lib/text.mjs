export function commandLines(command) {
  if (typeof command !== 'string') return []
  return command
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}
