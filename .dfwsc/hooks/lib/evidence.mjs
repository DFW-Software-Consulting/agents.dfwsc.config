import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { resolve, relative, sep } from 'node:path'

const digest = value => createHash('sha256').update(value).digest('hex')
export function probe(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 32 * 1024 * 1024, windowsHide: true })
  if (result.error || result.status !== 0) throw new Error(`Git state could not be inspected: ${result.error?.message ?? result.stderr}`)
  return result.stdout
}
export function evidencePath(cwd, mode) {
  return probe(cwd, ['rev-parse', '--path-format=absolute', '--git-path', mode === 'worktree' ? 'dfwsc-worktree-verification.json' : 'dfwsc-verification.json']).trim()
}
export function sourceIdentity(cwd, configContent, { mode = 'worktree' } = {}) {
  const root = realpathSync(probe(cwd, ['rev-parse', '--show-toplevel']).trim())
  const config = JSON.parse(configContent.toString().replace(/^\uFEFF/, ''))
  const staged = probe(root, ['ls-files', '--stage', '-z'])
  const publication = mode === 'publication'
  if (!publication && staged.split('\0').some(s => s.startsWith('160000 '))) throw new Error('Working-tree verification snapshots do not support submodules; clean publication verification remains available.')
  const declared = new Set(config.verification?.inputs ?? [])
  // A clean publication is already bound to HEAD and index objects, including
  // gitlinks and large files. Do not impose dirty snapshot limits on legacy use.
  const names = publication ? new Set(declared) : new Set(probe(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean))
  for (const name of declared) names.add(name)
  if (names.size > 20000) throw new Error('Verification snapshot exceeds 20000 files.')
  const h = createHash('sha256')
  h.update(staged)
  if (publication) h.update(probe(root, ['status', '--porcelain=v1', '--untracked-files=all', '-z']))
  let bytes = 0
  for (const name of [...names].sort()) {
    const path = resolve(root, name), rel = relative(root, path)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('Unsafe verification input path.')
    // Never follow a symlinked parent into external contents.
    const parts = rel.split(sep)
    for (let i = 1; i < parts.length; i++) {
      const parent = resolve(root, ...parts.slice(0, i))
      if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error('Symlinked verification input parent.')
    }
    h.update(JSON.stringify(name))
    let stat
    try { stat = lstatSync(path) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (declared.has(name)) throw new Error(`Declared verification input missing: ${name}`)
      h.update('missing'); continue
    }
    // Git reports opaque untracked nested repositories as "path/". They are
    // separate projects, not recursively covered source of this repository.
    if (stat.isDirectory() && name.endsWith('/') && !declared.has(name)) { h.update('nested-repository-contents-excluded'); continue }
    if (stat.isDirectory()) throw new Error(`Verification inputs must be files: ${name}`)
    if (stat.isSymbolicLink() && declared.has(name)) throw new Error(`Declared verification input cannot be a symlink: ${name}`)
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Unsupported verification input: ${name}`)
    if (stat.size > 32 * 1024 * 1024 || (bytes += stat.size) > 256 * 1024 * 1024) throw new Error('Verification snapshot size limit exceeded (32 MiB/file, 256 MiB total).')
    h.update(JSON.stringify([stat.mode, stat.isSymbolicLink() ? 'link' : 'file']))
    h.update(digest(stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)))
  }
  return {
    root,
    gitDir: realpathSync(probe(root, ['rev-parse', '--absolute-git-dir']).trim()),
    head: probe(root, ['rev-parse', 'HEAD']).trim(),
    sourceHash: h.digest('hex'),
    configHash: digest(configContent),
  }
}
export function atomicEvidence(path, evidence) {
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(temp, path)
}
export function receiptStatus(cwd, configContent, mode = 'worktree') {
  try {
    if (!configContent) throw new Error('DFWSC configuration is missing.')
    const path = evidencePath(cwd, mode)
    if (!existsSync(path)) throw new Error(`No ${mode} verification receipt exists.`)
    const receipt = JSON.parse(readFileSync(path, 'utf8'))
    const compatibleSchema = receipt.schemaVersion === 2 || (mode === 'publication' && receipt.schemaVersion === 1)
    if (!compatibleSchema || receipt.mode !== mode || !Array.isArray(receipt.checks) || !receipt.checks.length || receipt.checks.some(c => c.ok !== true) || !Number.isFinite(Date.parse(receipt.verifiedAt))) throw new Error('Verification receipt is incomplete or incompatible.')
    const commands = JSON.parse(configContent.toString().replace(/^\uFEFF/, '')).verification?.commands
    if (JSON.stringify(receipt.commands) !== JSON.stringify(commands) || receipt.checks.length !== commands?.length || receipt.checks.some((c, i) => c.status !== 0 || c.error || c.signal || c.timedOut || JSON.stringify(c.command) !== JSON.stringify(commands[i]))) throw new Error('Verification receipt check evidence is incomplete.')
    const identity = sourceIdentity(cwd, configContent, { mode })
    if (Object.keys(identity).some(key => receipt[key] !== identity[key])) throw new Error('Verification inputs changed or receipt belongs to another worktree.')
    return { ok: true, reason: `Verified at ${receipt.verifiedAt}.` }
  } catch (error) { return { ok: false, reason: error.message } }
}
