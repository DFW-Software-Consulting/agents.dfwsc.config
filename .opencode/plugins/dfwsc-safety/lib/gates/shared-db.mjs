const normalizeTable = (table) => table?.replace(/["'`\[\]]/g, '').toLowerCase()

export function inspectSharedDatabase(tool, input, policy = {}) {
  if (typeof tool !== 'string' || !/(?:execute_sql|apply_migration)$/.test(tool)) return null
  const sql = input?.query ?? input?.sql ?? input?.statement
  if (typeof sql !== 'string' || !sql.trim()) return null
  // Unsupported executable comments, dollar quotes and dialect comments cannot
  // be made safe by the small tokenizer below.
  if (/\/\*(?:!|M!)|\$[A-Za-z_0-9]*\$|#|\]\]|\r(?!\n)/i.test(sql)) return 'ambiguous-sql'
  if (policy.denySchemaChanges !== false && /\b(?:alter|create|drop|truncate|grant|revoke)\b/i.test(sql)) return 'schema-change'
  // Intentionally bounded subset, not a SQL parser. Remove literals/comments before
  // looking for WHERE; reject unterminated quotes and indirect/ambiguous write forms.
  const tokens = sql.match(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|[^'"`\[]/g)
  if (!tokens || tokens.join('') !== sql) return 'ambiguous-sql'
  if (tokens.some(token => (
    (/^['"`\[]/.test(token) && token.includes('\\'))
    || (token.startsWith('[') && !/^\[[A-Za-z_][\w$]*\]$/.test(token))
    || (token.startsWith('/*') && token.indexOf('/*', 1) !== -1)
    || (token.startsWith('--') && !/^--(?:\s|$)/.test(token))
  ))) return 'ambiguous-sql'
  const identifiers = tokens.map(t => /^(?:--|\/\*|')/.test(t) ? ' ' : t).join('')
  const clean = tokens.map(t => /^(?:--|\/\*|')/.test(t) ? ' ' : /^["`\[]/.test(t) ? '__identifier__' : t).join('')
  if (/\/\*|\*\//.test(clean)) return 'ambiguous-sql'
  const statements = clean.split(';').map(s => s.trim()).filter(Boolean)
  const writes = statements.filter(s => !/^(?:select|explain\s+select)\b/i.test(s))
  const verbs = clean.match(/\b(?:insert|update|delete|exec|execute|call|merge)\b/gi) ?? []
  if (verbs.length > 1 || (verbs.length && /^(?:select|explain)\b/i.test(clean.trim()))) return 'ambiguous-sql'
  if (/\binto\b/i.test(clean) && statements.some(s => /^(?:select|explain)\b/i.test(s))) return 'ambiguous-sql'
  const readWords = new Set(['in', 'and', 'or', 'where', 'exists', 'not', 'on', 'as', 'count', 'sum', 'avg', 'min', 'max'])
  if (/^(?:select|explain)\b/i.test(clean.trim()) && [...clean.matchAll(/\b([a-z_][\w.]*)\s*\(/gi)].some(match => !readWords.has(match[1].toLowerCase()))) return 'ambiguous-sql'
  if (statements.length > 1 && writes.length) return 'ambiguous-sql'
  if (writes.some(s => !/^(?:insert\s+into|update|delete\s+from|alter|create|drop|truncate|grant|revoke)\b/i.test(s))) return 'ambiguous-sql'
  if (writes.some(s => /\b(?:select|with|exec|execute|call|merge)\b/i.test(s))) return 'ambiguous-sql'
  if (/\b(?:from|join|using)\b/i.test(clean) && /^\s*(?:update|insert)\b/i.test(clean)) return 'ambiguous-sql'
  // Only simple optionally schema-qualified identifiers at the target position.
  const target = String.raw`(?:"[A-Za-z_][\w$]*"|[A-Za-z_][\w$]*|\[[A-Za-z_][\w$]*\]|` + '`[A-Za-z_][\\w$]*`' + ')'
  const table = `${target}(?:\\.${target})?`
  for (const statement of identifiers.split(';').map(s => s.trim()).filter(Boolean)) {
    if (/^update\b/i.test(statement) && !new RegExp(`^update\\s+${table}\\s+set\\b`, 'i').test(statement)) return 'ambiguous-sql'
    if (/^delete\b/i.test(statement) && !new RegExp(`^delete\\s+from\\s+${table}(?:\\s+where\\b|\\s*$)`, 'i').test(statement)) return 'ambiguous-sql'
    if (/^insert\b/i.test(statement) && !new RegExp(`^insert\\s+into\\s+${table}\\s*(?:\\(|values\\b|default\\s+values\\b)`, 'i').test(statement)) return 'ambiguous-sql'
  }
  if (
    policy.requireWhereForUpdateDelete !== false
    && /\b(?:update|delete\s+from)\b/i.test(clean)
    && !/\bwhere\s+\S/i.test(clean)
  ) return 'unbounded-write'

  const tables = [...identifiers.matchAll(/\b(?:insert\s+into|update|delete\s+from)\s+([^\s(;]+)/gi)]
    .map((match) => normalizeTable(match[1]))
    .filter(Boolean)
  const denied = new Set((policy.deniedTables ?? []).map(normalizeTable))
  const allowed = new Set((policy.allowedTables ?? []).map(normalizeTable))
  if (tables.some((table) => denied.has(table) || denied.has(table.split('.').at(-1)))) return 'denied-table'
  if (allowed.size && tables.some((table) => !allowed.has(table))) return 'table-not-allowed'
  return null
}
