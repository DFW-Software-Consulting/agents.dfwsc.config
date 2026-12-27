import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const failClosedInput = /(?:^|[^A-Za-z0-9_])(?:git|gh)(?:[^A-Za-z0-9_]|$)|execute_sql|apply_migration|\bsql\b/i;
const shellTools = new Set(['shell', 'bash']);
const editTools = new Set(['edit', 'write', 'patch', 'apply_patch']);
const readTools = new Set(['read']);
const reviewerTools = new Set(['read', 'grep', 'glob', 'yield']);
const GATE_OWNER = Symbol.for('dfwsc.omp.gate-owner');

function toolName(event) { return event?.toolName ?? ''; }
function toolInput(event) { return event?.input ?? {}; }
function blocked(reason) { return { block: true, reason: `[dfwsc-safety] ${reason}` }; }

const readVerb = /^(?:read|get|list|search|fetch|view|show|status|check|diff|find|lookup)(?:$|[_-])/;
// OMP's documented read-only github/gitlab operations; every other operation (create, update, delete, ...) is denied.
const readOperation = /^(?:search_\w+|file_read|repo_(?:view|list)|run_(?:view|list|watch|logs?)|job_(?:log|view|list)|pipeline_(?:view|list|status|jobs|watch|log)|(?:issue|pr|mr)_(?:view|list|diff|discussions|comments|checks|status|files))$/;
// OMP's lsp tool also has rename, rename_file, code_actions, reload and a raw request passthrough; only these read actions are allowed.
const readLsp = new Set(['diagnostics', 'definition', 'type_definition', 'implementation', 'references', 'hover', 'symbols', 'status']);
// Targets OMP's edit modes name inside `input`: sloppy `@@:open path`, hashline `[path#TAG]` and `MV path`, magic `# path`.
// Raw header text is returned; candidatePaths decodes and expands it.
function editModePaths(text) {
  if (typeof text !== 'string') return [];
  const found = [];
  for (const m of text.matchAll(/^[ \t]*@@:open[ \t]+(.+?)[ \t]*$/gm)) found.push(m[1]);
  for (const m of text.matchAll(/^[ \t]*MV[ \t]+(.+?)[ \t]*$/gm)) found.push(m[1]);
  for (const m of text.matchAll(/^[ \t]*#[ \t]+(\S.*?)[ \t]*$/gm)) found.push(m[1]);
  for (const m of text.matchAll(/^[ \t]*\[([^\]\n#]+)#[^\]\n]*\]/gm)) found.push(m[1].trim());
  for (const m of text.matchAll(/^[ \t]*(\[.*\])[ \t]*$/gm)) found.push(m[1]);
  for (const m of text.matchAll(/^[ \t]*(\[[^\]\n]*\])/gm)) found.push(m[1]);
  return found.filter(Boolean);
}
// OMP's patch extractor tolerates indentation, the historical `*** Edit File:` header and whitespace (including a
// line break) after the colon; both forms are matched so either reading is gated.
const patchHeaders = [
  /^[ \t]*\*\*\* (?:(?:Add|Update|Delete|Edit) File|Move to):\s*(.+?)\s*$/gm,
  /^[ \t]*\*\*\* (?:(?:Add|Update|Delete|Edit) File|Move to):[ \t]*(.+?)\s*$/gm,
];
const unicodeSpaces = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;
// OMP's write/edit wrapper: `[path#TAG]` or tag-less `[path]`, matched after trimEnd().
const ompWrapper = /^\[(?:([\s\S]+)#[0-9A-Fa-f]{4}|([^#]+))\]$/;
const looseWrappers = [/^\[([^\]\n#]+)#[^\]\n]*\]$/, /^\[([^#\]]+)#[\s\S]*\]$/];

// Every textual reading of one raw path target that OMP might act on. The adapter cannot know which reading OMP
// picks, so each transform (wrapper unwrap, JSON/quote decode, `:`/`@` prefix strip, `~` and `file://` expansion,
// unicode-space and whitespace trimming) is offered as an ADDITIONAL reading and applied in combination. The gate
// denies when any reading is denied, so a wrong guess about OMP can only add denials. Only a `file://` URL that
// cannot be converted (remote host, encoded separator) throws, because no reading of it can be trusted.
function readings(raw) {
  const home = homedir();
  const step = (text) => {
    const out = [];
    const trimmed = text.trim();
    out.push(text.trimEnd(), trimmed, text.replace(unicodeSpaces, ' '), trimmed.replace(unicodeSpaces, ' ').trim());
    for (const form of [text.trimEnd(), trimmed]) {
      const m = ompWrapper.exec(form);
      if (m) out.push(m[1] ?? m[2]);
      for (const loose of looseWrappers) {
        const l = loose.exec(form);
        if (l) out.push(l[1].trim());
      }
      if (form.length > 1 && /^["']/.test(form)) {
        if (form.startsWith('"')) { try { const d = JSON.parse(form); if (typeof d === 'string') out.push(d); } catch { /* quote stripped below */ } }
        out.push(form.slice(1), form.at(-1) === form[0] ? form.slice(1, -1) : form.slice(1));
      }
      if (/^[:@]/.test(form)) out.push(form.slice(1));
      if (form.startsWith('~')) {
        const rest = form.slice(1).replace(/^[\/\\]/, '');
        out.push(rest ? `${home}/${rest}` : home);
      }
      if (/^file:\/\//i.test(form)) {
        try { out.push(fileURLToPath(form)); } catch { throw new Error(`malformed file URL: ${raw}`); }
      }
    }
    return out;
  };
  const seen = new Set([raw]);
  let frontier = [raw];
  for (let round = 0; round < 8 && frontier.length && seen.size < 256; round += 1) {
    const next = [];
    for (const text of frontier) {
      for (const reading of step(text)) {
        if (reading && !seen.has(reading)) { seen.add(reading); next.push(reading); }
      }
    }
    frontier = next;
  }
  return [...seen];
}
// Absolute candidates for every reading, including backslash-as-separator variants of each.
function candidatePaths(raw, cwd) {
  if (typeof raw !== 'string' || !raw) return [];
  const out = new Set();
  for (const reading of readings(raw)) {
    out.add(resolve(cwd, reading));
    out.add(resolve(cwd, reading.replace(/\\/g, '/')));
  }
  return [...out];
}
const pathFields = ['path', 'filePath', 'file', 'filename'];
function remoteAction(name, input) {
  const tail = name.replace(/^(?:mcp[_.:/-]+)?(?:[a-z0-9-]+[_.:/-]+)?(?:github|gitlab)(?:[_.:/-]+|$)/, '');
  if (tail && tail !== name) return tail;
  // github/gitlab document `op`; other fields must not override it.
  const fields = input && typeof input === 'object' ? input : {};
  return typeof fields.op === 'string' ? fields.op : '';
}

function knownBypass(tool, input) {
  const name = String(tool).toLowerCase();
  if (new Set(['eval', 'debug', 'ssh', 'ast_edit']).has(name)) return true;
  if (name === 'lsp') return !(typeof input?.action === 'string' && readLsp.has(input.action.toLowerCase().replace(/-/g, '_')));
  if (!/(?:^|[_.:/-])(?:github|gitlab)(?:[_.:/-]|$)/.test(name)) return false;
  const action = remoteAction(name, input).toLowerCase().replace(/-/g, '_');
  return !(readVerb.test(action) || readOperation.test(action));
}

function normalizeInput(tool, input, cwd, patchFilePaths) {
  let value = input;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = { input: value }; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) value = { input: value };
  if (!editTools.has(tool)) return value;
  const named = [];
  for (const field of pathFields) {
    if (typeof value[field] === 'string') named.push(...candidatePaths(value[field], cwd));
  }
  const editTargets = (Array.isArray(value.edits) ? value.edits : [])
    .flatMap(item => (item && typeof item === 'object' ? [item.path, item.rename] : []))
    .flatMap(item => candidatePaths(item, cwd));
  const text = typeof value.patchText === 'string' ? value.patchText
    : (typeof value.patch === 'string' ? value.patch : (typeof value.input === 'string' ? value.input : ''));
  const paths = [...new Set([
    ...patchFilePaths(text, cwd),
    ...patchHeaders.flatMap((header) => [...text.matchAll(header)].flatMap((m) => candidatePaths(m[1], cwd))),
    ...editModePaths(text).flatMap((file) => candidatePaths(file, cwd)),
    ...named,
    ...editTargets,
  ])];
  return { ...value, ...(paths.length ? { paths } : {}) };
}

export default function dfwscSafety(pi) {
  const ready = Promise.all([
    import('../../.dfwsc/hooks/lib/core.mjs'),
    import('../../.dfwsc/hooks/lib/config.mjs'),
  ]).then(([core, config]) => ({
    evaluate: core.evaluate,
    patchFilePaths: core.patchFilePaths,
    loadConfig: config.loadConfig,
  })).catch((error) => ({ error }));
  const notifiedSessions = new Set();
  const blockedStopSessions = new Set();

  function eventSessionId(ctx, event) {
    return ctx?.sessionManager?.getSessionId?.() ?? event?.sessionId ?? ctx?.sessionId;
  }

  // Checked at event time: a user-level global bridge may load before or after this project extension.
  function deferredToGlobalBridge(ctx, event) {
    if (globalThis[GATE_OWNER]?.owner !== 'global-bridge') return false;
    const sessionId = eventSessionId(ctx, event) ?? '';
    if (!notifiedSessions.has(sessionId)) {
      notifiedSessions.add(sessionId);
      try {
        ctx?.ui?.notify?.('DFWSC safety extension deferred to the global bridge for this session.', 'info');
      } catch { /* notice is best effort; missing UI stays silent */ }
    }
    return true;
  }

  function sessionContext(ctx, event) {
    const cwd = typeof ctx?.cwd === 'string' && ctx.cwd ? ctx.cwd : undefined;
    if (!cwd) return null;
    return { cwd, sessionId: eventSessionId(ctx, event) };
  }

  pi.on('tool_call', async (event, ctx) => {
    if (deferredToGlobalBridge(ctx, event)) return undefined;
    const tool = String(toolName(event));
    const input = toolInput(event);
    const agent = ctx?.agent;
    if (agent?.kind === 'sub' && String(agent.name ?? '').toLowerCase() === 'dfwsc-reviewer' && !reviewerTools.has(tool)) {
      return blocked('reviewer: The DFWSC reviewer can only use read, grep, glob and structured handback tools.');
    }
    const cwd = typeof ctx?.cwd === 'string' && ctx.cwd ? ctx.cwd : undefined;
    const read = readTools.has(tool);
    const shell = shellTools.has(tool);
    const guardedShell = shell && (typeof input?.command !== 'string' || failClosedInput.test(input.command));
    if (knownBypass(tool, input)) return blocked(`bypass tool ${tool} is not permitted`);
    if (!cwd) return read ? undefined : blocked('effective working directory (ctx.cwd) unavailable; call cannot be evaluated');
    const lib = await ready;
    if (lib.error || !lib.evaluate || !lib.loadConfig) {
      // Same failure boundary as the stack's other hosts: guard git/gh and SQL, fail open otherwise.
      let guardedCall = guardedShell || failClosedInput.test(tool);
      if (!guardedCall) {
        try { guardedCall = failClosedInput.test(JSON.stringify(input ?? {})); } catch { guardedCall = true; }
      }
      if (guardedCall) return blocked(`load: The safety guard failed to load (${lib.error?.message ?? 'shared library unavailable'}); Git, gh and SQL calls are blocked until it is repaired.`);
      return undefined;
    }
    const config = lib.loadConfig(cwd, cwd);
    const directory = config.path ? dirname(dirname(config.path)) : cwd;
    if (editTools.has(tool) && config.value.safety?.subagents?.requireDelegatedEdits === true && agent?.kind !== 'sub') {
      return blocked('delegation: Primary-session edits are disabled; delegate this edit to a child agent.');
    }
    let normalized;
    try { normalized = normalizeInput(tool, input, cwd, lib.patchFilePaths); } catch (error) {
      return blocked(`unsupported path target: ${error.message}`);
    }
    // Gate inputs come from the documented task fields only; a model-supplied sessionID or prompt must not skip the checks.
    const taskEvent = ({ sessionID: _session, prompt: _prompt, ...item } = {}) => ({
      ...item,
      ...(typeof item.task === 'string' ? { prompt: item.task } : {}),
    });
    const events = tool === 'task' && Array.isArray(normalized?.tasks)
      ? normalized.tasks.map(taskEvent)
      : [tool === 'task' ? taskEvent(normalized) : normalized];
    const evaluatedTool = tool === 'apply_patch' ? 'patch' : tool;
    for (const item of events) {
      const decision = lib.evaluate({
        kind: shell ? 'shell' : 'tool', tool: evaluatedTool, input: item, cwd, directory, host: 'omp',
      }, { config });
      if (decision?.decision === 'deny' || decision?.decision === 'block') {
        return blocked(`${decision.gate ?? 'safety'}: ${decision.reason}`);
      }
    }
    return undefined;
  });

  pi.on('session_start', async (event, ctx) => {
    if (deferredToGlobalBridge(ctx, event)) return undefined;
    const located = sessionContext(ctx, event);
    if (!located) return undefined;
    blockedStopSessions.delete(located.sessionId ?? '');
    const lib = await ready;
    if (lib.error || !lib.evaluate || !lib.loadConfig) return undefined;
    try {
      const { cwd, sessionId } = located;
      const config = lib.loadConfig(cwd, cwd);
      const directory = config.path ? dirname(dirname(config.path)) : cwd;
      lib.evaluate({
        host: 'omp', phase: 'session-start', kind: 'tool', tool: 'session-start', input: {},
        cwd, directory, sessionId,
      }, { config });
    } catch { /* SessionStart never blocks on internal error */ }
    return undefined;
  });

  pi.on('input', async (event, ctx) => {
    if (deferredToGlobalBridge(ctx, event)) return undefined;
    blockedStopSessions.delete(eventSessionId(ctx, event) ?? '');
    return undefined;
  });

  pi.on('session_stop', async (event, ctx) => {
    if (deferredToGlobalBridge(ctx, event)) {
      blockedStopSessions.delete(sessionContext(ctx, event)?.sessionId ?? '');
      return undefined;
    }
    const located = sessionContext(ctx, event);
    if (!located) return undefined;
    const sessionKey = located.sessionId ?? '';
    const lib = await ready;
    if (lib.error || !lib.evaluate || !lib.loadConfig) {
      blockedStopSessions.delete(sessionKey);
      return undefined;
    }
    try {
      const { cwd, sessionId } = located;
      const config = lib.loadConfig(cwd, cwd);
      const directory = config.path ? dirname(dirname(config.path)) : cwd;
      const decision = lib.evaluate({
        host: 'omp', phase: 'stop', kind: 'tool', tool: 'stop', input: {},
        cwd, directory, sessionId, stopHookActive: blockedStopSessions.has(sessionKey),
      }, { config });
      if (decision?.decision === 'block') {
        blockedStopSessions.add(sessionKey);
        return { decision: 'block', reason: `[dfwsc-safety:${decision.gate ?? 'completion'}] ${decision.reason}` };
      }
    } catch { /* Stop never blocks on internal error */ }
    blockedStopSessions.delete(sessionKey);
    return undefined;
  });
}
