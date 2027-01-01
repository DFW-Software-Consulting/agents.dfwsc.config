# Error log

Newest first. Before proposing a fix, search here for the failure's signature; an entry whose Status is not fixed, or with a `Tried and failed` line, changes the theory before another attempt. Entry fields: Signature (optional, the stable searchable part of the message or symptom), Cause, Fix, Tried and failed (optional, what was attempted that did not work and why), Guard (optional, the test, check or hook that now prevents a repeat), Status (optional: open, fixed or worked around; none means fixed), Date.
## A command file stated the user's approval as fact
- Signature: a command file says "The user typed `/x`", so an agent that only reads the file finds an approval nobody gave.
- Cause: the prompt was written for the expanded command, but the same text can be read as a file, by a subagent too. Seen in the omp `/land` command and then in `/ship`.
- Fix: write it as a condition ("When the user types `/x` ..."), say that reading the file is not approval, and limit the authorization to the named scope.
- Guard: the unconditional-claim tests in `ai-code-agents/omp/test/land-command.test.mjs` and `ship-command.test.mjs`. They match known phrasings only, so review new wording by hand.
- Status: fixed
- Date: 2027-01-01

## Gates gave a different answer for a very long command than for a short one
- Signature: gate decisions for the same command differed with the amount of surrounding text or with machine load; some runs returned no decision where a short command was denied.
- Cause: under `set -o pipefail`, `printf ... | grep -q` reports failure when grep exits at an early match while printf is still writing, so a match read as no match. Separately, a command passed to a Python checker in an environment variable stops the checker from starting once that one string passes the system limit, and a here-string can need a temp file that may not be writable.
- Fix: feed grep and jq through process substitution (`grep -q PATTERN < <(printf '%s' "$text" 2>/dev/null)`); send the command and working directory to the checker on stdin (`CMD_STDIN=1`, `read_input()`); cut reason text before passing it to `jq --arg`.
- Guard: the `large_gate` cases (`tests/_large-input.sh`) in the merge, git-guard, commit, checks, PR, worktree, public-text, no-google-url and delegation gate suites.
- Date: 2026-12-31

## Work that could not be finished counted as nothing to judge
- Signature: a gate returned no decision for a line it could not analyse, or when its tools or checker were unavailable.
- Cause: "not analysed" and "no working directory" shared one value that some rules skip on; regexes that rescan from every match start were quadratic, so a checker could outlive the host's hook timeout, which does not block the call; shell gates exited 0 when jq, python or the checker failed.
- Fix: an over-budget line is its own state (`BUDGET_WHY`) that only makes a decision stricter; linear searches (`Segmented`); each checker answers for itself after 4 s (`_deadline.py`), oversized commands are denied at once (`gate_read`); shell gates deny what could concern them when they cannot judge (`gate_has`, `gate_fault_deny`).
- Guard: `tests/_cannot-judge.sh` (`cannot_judge_cases`, `timed_gate`) and the over-budget cases in the gate suites.
- Date: 2026-12-31

## Text fed to a shell was judged in the session's directory
- Signature: a push from a linked worktree, fed to a shell after a `cd`, was refused as a default-branch push.
- Cause: git-guard walked fed text with the payload's cwd and ignored earlier `cd` commands on the line.
- Fix: judge it where the reading shell stands (`walk_fed` in `_cmd_dirs.py`).
- Guard: the `fed:` cases in `run-git-guard-tests.sh`.
- Date: 2026-12-31

## Prose commit snapshot recipes were ambiguous across approval calls
- Signature: prose-only snapshot instructions could be interpreted differently for deleted, renamed, untracked, mode, or symlink paths.
- Cause: a stateless router needs executable, byte-stable fingerprinting across calls; prose omitted enough command and metadata details to guarantee identical bytes.
- Fix: use `ai-code-agents/omp/scripts/commit-proposal-snapshot.mjs`, a single tested CLI shared through `~/.omp/agent/scripts`, and compare its `{root,branch,head,snapshot}` result before approval.
- Tried and failed: two rounds of prose recipes covering HEAD, path sets, status/diff bytes, and untracked metadata remained ambiguous.
- Guard: `ai-code-agents/omp/test/commit-proposal-snapshot.test.mjs` exercises stability, tracked/untracked/symlink drift, unsupported types, and malformed input.
- Status: fixed
- Date: 2026-12-28

## Existing bang-named grep paths were treated as exclusions (omp claude-hook-bridge)
- Signature: `grep` or `ast_grep` on an existing `!x/.env` path could evade the credential-path guard.
- Cause: the bridge filtered every bang-prefixed search path before checking whether it named an existing literal path; `ast_grep` has no exclusion syntax.
- Fix: native `grep` now treats `!` as exclusion only for non-existing literal paths; existing lexical and resolved paths remain positive scopes, while `ast_grep` keeps every bang-prefixed path positive.
- Guard: `ai-code-agents/omp/test/claude-hook-bridge-tools.test.mjs` covers protected and safe existing bang paths, non-existing exclusions, ast_grep globs and `gitignore:false` traversal.
- Status: fixed
- Date: 2026-12-28

## Runtime tests failed with `no such table: main.cache` on PATH Bun 1.3.14
- Signature: `SQLiteError: ... auth.db: no such table: main.cache` at `sqlite-credential-store.ts:1124`; 12 failures in `child-standby` and `dispatch-codex-standby`, plus `test() inside another test()` errors (16 pass / 12 fail / 6 errors).
- Cause: observed, not root-caused: the same tree fails on the PATH Bun 1.3.14 and passes 48/48 (runtime) and 701/701 (omp suite) on `node_modules/@oven/bun-linux-x64/bin/bun` 1.4.4; the runtime needs Bun >= 1.4.4 (bootstrap.sh enforces it). Unconfirmed hypothesis, never tested: Bun 1.3.x handles the query_only read pass in `initializeSqliteSchema` (`pi-utils/src/sqlite.ts:513-527`) differently. Not shown to be a schema or test-isolation bug.
- Fix: `runtime/test/network-guard.mjs` (preloaded by every run) throws a clear "need Bun >= 1.4.4" error on an older Bun. Run tests with the platform Bun package binary.
- Guard: the preload itself.
- Date: 2026-12-27

## Overlay script returned success while leaving the staged runner unpatched (`apply-overlays.sh`)
- Signature: `bootstrap.sh` printed `source runtime ready`, but `packages/coding-agent/src/extensibility/extensions/runner.ts` had no `codexStandby` wiring.
- Cause: the staged package lives inside the repository worktree. `git apply --no-index` still discovered the parent repository and reported every patch as `Skipped patch ...` with exit code 0; the script's forward check therefore treated a skipped patch as applied.
- Fix: set `GIT_DIR=/dev/null` for each `git apply`, forcing paths to resolve from the staged package directory rather than the parent repository.
- Guard: `ai-code-agents/omp/runtime/test/apply-overlays.test.ts` runs under a repository-contained temporary package, asserts wiring content, repeat digest stability, and incompatible-patch failure.
- Status: fixed
- Date: 2026-12-27

## Hidden-reply hand-back reached the parent uncapped (omp async `task` result)
- Signature: `[custom:async-result]` row of ~5.7k code points holding `[hidden-reply id=...]` plus the whole draft in the parent session, while the `tool_result` hook saw only `Spawned agent ... (job ...)`.
- Cause: `task` spawns run in the background by default; the settled result is delivered later as an async-result message, not as the `task` tool result, so a `tool_result` hook never sees it. The first design also trusted a model-chosen id and the model's own marker, took the newest file for a bare `expand` after a failed save, and relied on the local:// root's mode.
- Fix: `reply-drafter` is `blocking: true` (supported frontmatter), so its result is the `task` tool result and `extensions/hidden-reply` rewrites it before the parent sees it. The id and the private (0700/0600) file come from the extension's `hidden_reply_save` tool; the hook sets the marker from what was really saved and a failed run marks `NOT SAVED` and invalidates the latest pointer. A shadowing agent without `blocking: true` gets a visible "not capped" notice, not a claim.
- Follow-up (2026-12-27): a child could close the host's `</output>`/`<task-result>` envelope inside its own output, so the old delimiter search capped only the first span and left the tail and forged markers in the result. The hook now matches the host-owned output by its exact string, makes envelope tags inert, withholds the whole result when the span is not found exactly once, and drops the child's text (incl. a `draft saved : met` line) when the save failed. File reads use `O_NOFOLLOW` plus fstat; drafts per session are limited (200 / 64 MiB). Not fixable from an extension: `tool_execution_update` progress (the save call's arguments and the child's output) reaches TUI/RPC/ACP observers uncapped, and subagent-started, background or revived drafter results are not seen by any hook.
- Follow-up 2 (2026-12-27): deleting whole child markers joined the halves of a nested one (`[hidden-[hidden-reply]reply id=...]` became a live marker). The hook now deletes markers, then replaces the `[` of any opener left (`&#91;`), and a test pins the exact payload.
- Tried and failed: capping `[hidden-reply id=` text in `tool_result` for a background spawn (never reached); extension hooks cannot rewrite `async-result` messages in omp 19.8.14.
- Guard: `ai-code-agents/omp/test/hidden-reply-host.test.mjs` (real `omp --mode rpc --no-ui`, loopback scripted model) and `hidden-reply.test.mjs`.
- Date: 2026-12-27

## Codex-standby runtime test reached api.anthropic.com with a synthetic key
- Signature: a 401 from `api.anthropic.com` for a synthetic API key during the runtime tests; the test had stubbed `globalThis.fetch` and saw no request.
- Cause: a Claude fixture sent its request through `coworkFetch`, which uses `node:https`, so the global fetch stub never saw it and the call left the machine.
- Fix: `runtime/test/network-guard.mjs` denies non-loopback fetch, WebSocket, net, tls, http/https, http2 and dns before connect. `runtime/bunfig.toml` (`[test] preload`) and the `test` script in `runtime/package.json` load it for every `bun test` run; the interactive PTY test passes `BUN_OPTIONS=--preload <guard>` so the spawned child OMP loads it too (the launchers are unchanged, normal `omp-codex-standby` use is not guarded). Fixtures use loopback `baseUrl`s only.
- Guard: `runtime/test/network-guard.test.ts` (non-loopback fetch and `node:https` request are refused).
- Limits: a child started by other means (a different launcher, a bare `bun` without `BUN_OPTIONS`) is not guarded.
- Status: fixed
- Date: 2026-12-26

## OMP parent could not message its own subagents (delegate gate refused `write agent://<id>`)
- Signature: `[delegate-gate] ... Blocked write target: agent://UpstreamSources. The main agent may write only local:// plan files.` (2026-12-21T04:09:59Z; the call input was `i`, `path`, `content`).
- Cause: the main agent's `write` was allowed for `local://` plan files only, and its input keys were `path`/`content`; omp's `write agent://<id>` is the way to message a live subagent.
- Fix: `decide.ts` allows one more `write` shape: keys `path`, `content`, optional string `i`; `path` exactly `agent://<id>` (letter, then letters/digits/`_`/`-`, 64 max, not `all`/`peers`/`model`/`effort`/`parent`/`main` in any case); `content` non-empty text not naming the off file. Everything else stays refused (suffix, query, dotted or numeric ids, other tools). Tests: `test/delegate-gate-agent-message.test.mjs`.
- Limits: the gate does not track spawned ids (a resumed session would lose the list and block real messages), so a sibling's or ended agent's id passes and omp decides. A message to an ended or parked subagent of this session is queued and revives it, which spends model usage; another omp process needs a numeric pid, which is refused. Message text is unchecked; the subagent's own hand-back gates apply. Separate, not changed: a `local://` write carrying the `i` key is still refused by the gate's old key list.
- Status: fixed
- Date: 2026-12-21

## OMP parent's first `task` call refused for a missing `Model reason:` line
- Signature: `[claude-hook-bridge] Task call: item N for agent `executor` needs a `Model reason:` line`; the retry fixes it, sometimes a second refusal (`needs non-empty `task` text or non-empty `steps`, not both`) shows only then.
- Cause: from the omp session logs, 5 of the 10 `task` calls of gpt-6.3-astra since 2026-12-21T00:00Z were refused: 4 had no `Model reason` text anywhere (git-workflow, codebase-analyzer, executor, general-purpose; the line was absent, not misplaced), 1 was a flat call that omitted `task`/`steps` altogether (the message said "not both"). The only JSON example in `APPEND_SYSTEM.md` used the small agent `sonic`, which needs no reason, and the guard stopped at the first problem.
- Fix: the example is an `executor` call with the reason and `Done when:` on their own lines (a test runs every documented example through the real validators); the instructions say `task` or `steps`, never both; `planTask` collects every problem into one refusal and the reason refusal shows the line to add. The refused/accepted set is unchanged and pinned by a table test.
- Tried and failed: none. Not covered: a missing `Done when:` is judged by `require-acceptance-criteria.sh` after planning, so it still appears only once the TS-side problems are fixed.
- Status: fixed
- Date: 2026-12-21

## OMP spawn hook tested on a hand-written event shape; real spawns never matched the slot
- Signature: per-slot (mid 30/20, high 25/15) thresholds never applied to real subagent spawns although the unit tests passed; every real spawn was judged at 20/10 ("other").
- Cause: `slotOf` read the role from `event.patterns` as `@sub-work`, and the tests fed hand-written aliases. The installed omp resolves every configured `@role` into concrete model ids before it emits `before_subagent_spawn`; the declared role arrives bare in `event.modelRole` (`sub-work`).
- Fix: `slotOf(event)` reads `modelRole` first, the alias in `patterns` only as a fallback. The tests build events with `test/spawn-event.mjs`, which documents the real shape and where it was read (strings of `~/.local/bin/omp`: `BA()`, `Yje()`, `Nm()`, `Ea()`).
- Lesson: pin an extension event's shape from the installed binary before writing fixtures for it, and keep one shared fixture builder that cites the evidence. A shape confirmed only from source is not a live spawn; none was run.
- Status: fixed
- Date: 2026-12-20

## OMP task routing could not import the host package at tool-call time
- Signature: `Cannot find package '@oh-my-pi/pi-coding-agent' imported from` the task-routing adapter in the compiled CLI.
- Cause: the compiled extension loader resolves host modules within the relative extension import graph, not from a separately lazy-loaded adapter.
- Tried and failed: deferred host imports, then a dynamically imported local adapter with static host imports; the offline RPC probe reached the handler but could not load the host package.
- Fix: the extension entrypoint statically imports the runtime adapter; Node tests use the bridge factory with injected routing.
- Manual verification: a one-time offline OMP RPC probe confirmed that the native adapter observed preset changes. The probe is not a standing test or regression guard.
- Date: 2026-12-14

## `[preflight] generic git project` digest mismatch on CI (workflow-integration.test.mjs)
- Signature: `not ok - [preflight] generic git project: generic, read-only, no stack dependency`, an AssertionError between two sha256 values, once, on PR #126 (job 156273774753, git 2.56.1); the same job passed on other runs and the test did not fail in 400 local runs.
- Cause: not proven. Best-supported theory: the fixture's `git commit` starts a detached background `git maintenance run --auto`, which can write inside `.git` while the test hashes the tree (confirmed with `GIT_TRACE2_EVENT` that the process starts; no file change was ever observed locally). PR #126 touched only omp files that this test cannot reach.
- Fix: the test's `git()` helper passes `-c maintenance.auto=false -c gc.auto=0` (fixture calls only; the preflight tool keeps its own git settings), and a digest mismatch now names the paths added, removed or changed. The comparison still covers all of `.git`.
- Guard: if it fails again, the message names the path; that settles the theory.
- Status: worked around (cause unproven)
- Date: 2026-12-20

## checkback add --at HH:MM already passed was due at the wrong hour under GNU date (bin/checkback)
- Signature: `checkback add --at 09:15` after 09:15 printed `due=2026-11-25T08:15:00Z` (zone UTC) instead of tomorrow 09:15; suite cases "add --at earlier than now: tomorrow", "exactly now counts as passed: tomorrow" and the local-zone "already passed" case failed under GNU coreutils date and passed under uutils date.
- Cause: the code ran `date -d "$day $at:00 + 1 day"`. GNU date reads a signed number after a clock time as a UTC offset, so `+ 1` shifted the time by an hour instead of adding a day; uutils date accepts the relative item, which hid it.
- Fix: resolve in two steps: tomorrow's calendar date in UTC (`date -u -d "$day + 1 day" +%Y-%m-%d`), then `date -d "$tomorrow $at:00"`. Never put a signed relative item after a clock time (`"$day 12:00 + 1 day"` returns the wrong day in Pacific/Auckland, Pacific/Kiritimati and Etc/GMT+12), and never add the day in local time (GNU date rejects `"$day + 1 day"` when 00:00 does not exist that day: Africa/Cairo 2026-04-24, America/Havana 2026-03-08). When tomorrow's date resolves but the clock time does not (a clock change skips it, e.g. America/Chicago 02:30 on 2026-03-08), the error names the time and date. uutils date moves such a time one hour later instead of rejecting it; that is left as is. Checked with GNU 9.7 and uutils 0.10.
- Guard: `local-hooks/tests/run-checkback-tests.sh` runs the three cases above plus an east-of-UTC case, the two daylight-saving cases, a Cairo transition-day case, an Auckland case and a skipped-time case (Chicago 02:30; the test probes `date` once to expect either the rejection message with nothing written, or 03:30 local); run it under GNU date as well as on a host with uutils date.
- Status: fixed
- Date: 2026-12-13

## Explicit grep path is not protected by read-tool secret denies (OpenCode)
- Signature: `LIMITATION-PROBE build: reviewer grep on explicit .env path returned the secret line: true`.
- Cause: the existing secret policy denies `read` and shell reads, but the runtime's explicit-path `grep` does not consult the `read` action.
- Status: open; observed using synthetic fixture data during configuration simplification, not introduced or fixed by that work.
- Guard: `ai-code-agents/opencode/test/workflow-integration.test.mjs` reports the limitation separately from passing reviewer routing and write-denial assertions.
- Date: 2026-12-10

## `run-handback-tests.sh` and `run-reply-cap-tests.sh` failed on a machine without the developer's scratch directory
- Signature: `FAIL - ... without shared file`, `bash: /enforce-response-cap.sh: No such file or directory` (9 and 19 failures, only off the developer machine).
- Cause: both suites defaulted `SCRATCH` to a session scratchpad folder that exists only on one machine; `mkdir -p` failed silently and `TMPDIR` pointed at a missing folder, so every `mktemp -d` printed nothing.
- Fix: the default is `$HOME/scratchpad` (inside the suite's own temporary HOME, removed on exit); `SCRATCH` still overrides.
- Guard: run the suite as a non-root user with an empty HOME (what `tests/ci/run-suite.sh` does).
- Date: 2026-12-13

## Two suites failed on a clean machine; a python test file ran zero tests (run-cmd-dirs-tests.sh, run-repo-hygiene-tests.sh, tests/opencode_wiring_test.py)
- Signature: `FAIL - checks-gate: repository lookup exception: [...]` in `run-cmd-dirs-tests.sh`; `table rows with a wrong column count` for `docs/context/hooks-overview.md:12` in `run-repo-hygiene-tests.sh`; `python3 tests/opencode_wiring_test.py` prints nothing and exits 0.
- Cause: (1) the case passed `/home/u`, a directory that does not exist, so `pr_repo_flag()` in `_checks-gate-check.py` returned at its `os.path.isdir` guard and the forced `ghr.resolve` error was never reached. (2) Three unescaped `|` inside table cells (`go test|build`, `dbt run|build|test`). (3) The wiring file has no `unittest.main()`, so running it as a script runs no test.
- Fix: the case uses a real temporary directory (assertion unchanged; with the error left uncaught in `analyze()` the case now crashes, so it has teeth); the pipes are escaped as `\|`; run python tests with `python3 -m unittest -v <file>` (4 tests). `tests/ci/run-suite.sh` fails a node or python suite that ran zero tests. No hook changed.
- Guard: `tests/run-ci-scripts-tests.sh` (zero-test python and node cases); CI runs every discovered suite.
- Date: 2026-12-13

## Main worktree removed: every hook link dangles, gates silently off or Bash denied (live worktree)
- Signature: `~/.claude/{agents,commands,hooks,local-hooks,skills}` and `~/.claude-personal/{agents,commands,skills}` point at a missing path; hooks exit 127 (`bash <missing file>`), or exit 2 for the one registered as `python3 <missing file>`, and every Bash call is denied.
- Cause: a cleanup removed the long-lived main worktree. Exit 127 is a non-blocking error, so each `bash` gate stopped enforcing without any message; exit 2 blocks.
- Fix: recreate the worktree at the same path as a detached HEAD at `origin/main` (the primary checkout holds `main`), lock it, restore the `synced` skills folder and the helper link. No relinking is needed. Steps in hooks-shipping.md.
- Guard: the worktree is locked, so a plain `git worktree remove` refuses it. Cleanups must skip it and never unlock it.
- Date: 2026-12-10

## omp hand-back check never ran, then rejected good reports (claude-hook-bridge, handback-gate)
- Signature: `handback-gate.sh: Handback sent back (attempt 1 of 2). Your report has no 'Acceptance check' section` for a report that has one; or no `handback-gate.sh` line at all in a subagent run.
- Cause: (1) with omp's default `task.structured: false` a subagent has no `yield` and ends with a plain message, so the `yield` hook was never reached. (2) omp 19.6.0 with Anthropic sends `yield` `data` as a JSON-encoded string; its newlines are escapes on one line, so the script's line-anchored section check found nothing.
- Fix: `turn_end` of a subagent sends its finished final message to the script and a refusal goes back as a hidden follow-up message with `triggerTurn` (the executor waits for it); a string `data` that parses to an object or array is unwrapped first (`events.ts`).
- Tried and failed: `task.structured: true` in a `--config` overlay, and `structured: true` in the agent file, did not give the subagent a `yield`; only a task item with `outputSchema` did.
- Guard: `node --test ai-code-agents/omp/test/claude-hook-bridge-events.test.mjs` (the turn_end and JSON-string tests failed on 3f001cb).
- Date: 2026-12-13

## Pull request merged before its fix commit; looked like head sync lag (gh, GitHub)
- Signature: a review-fix commit pushed to a PR branch does not appear in the PR head, and waiting does not help.
- Cause: the PR was squash-merged from its first commit while the fix was being pushed. After a merge GitHub stops updating the PR head.
- Fix: cherry-pick the fix commit onto a new branch off main and open a new PR.
- Guard: before waiting on head sync, read the PR's merged state (`gh api repos/<owner>/<name>/pulls/<n>`).
- Date: 2026-12-10

## Combined short flags passed the OpenCode guard; `.env.example` shell allow (safety-guard plugin, global.opencode.json, git-runner)
- Signature: `git commit -nm x`, `git commit -anm x`, `git commit -sn -m x`, `git push -fu origin b` and `git push -uf origin b` were not blocked; `cat .env.example .env` was allowed through the `shell:* .env.example*` allow entry that followed the `.env` denies.
- Cause: the plugin and the glob policies matched `-n` and `-f` only as whole words (or `-f` followed by a space), so a flag inside a cluster slipped by. The `.env.example` allow matched any command that merely mentioned the example file, so it could cover a read of `.env` as well.
- Fix: two plugin rules without the `i` flag (so `-sn` is not excluded) placed after the existing rules, which keep their verdicts; enumerated deny entries: `global.opencode.json` has the `-n*` forms and the two-letter clusters `an`, `sn`, `vn`, `qn`, `uf`, `vf`, `qf`; `agents/git-runner.md` has only the `-n*`, `-an*`, `-sn*` and `-uf*` shapes (no `vn`, `qn`, `vf`, `qf`); the `.env.example` shell allow removed. Shell commands that name `.env.example` (`cat .env.example`, `git add .env.example`) are now denied; the read tool can still read it. Glob policies cannot express "before an argument-taking flag", so clusters beyond the enumerated ones are caught by the plugin only.
- Guard: `node --test ai-code-agents/opencode/test/safety-guard.test.mjs`; `node ai-code-agents/opencode/tools/validate-v2-config.mjs`; `node --test ai-code-agents/opencode/test/workflow-integration.test.mjs` (with `DFWSC_STACK_DIR` set to a dfwsc-stack checkout).
- Known leftovers: the same cluster gap on other commands (`checkout -fb`, `push -du`, `commit -qC`; `branch -Df` is covered by the forced-branch-deletion rules, see the branch-delete entry below), abbreviated long options, and the `*git*config *` dotted-path false positive are out of scope. Side effects: because the guard reads the whole command line, a later command in a chain is read as a flag cluster, so lines such as `git commit -m x && grep -rn foo .` or `git push origin b && rm -rf dist` are now blocked (run such commands separately); a commit message containing a word that starts with `-n` (for example "fix -nothing") is blocked by the plugin and denied by the `* -n*` globs; a backslash-newline inside a flag (`-\` newline `nm`) is not handled, which is older behaviour and also affects `--no-verify`. See the commit for what the runtime cases proved about rule ordering and plugin wiring.
- Date: 2026-12-07

## Merge gate bypass via indirection (merge-gate.sh)
- Signature: `merge gate bypass via indirection`: a merge with no typed approval got through through `x=merge; gh pr $x`, a shell alias in gh's config, a redirected `GH_CONFIG_DIR`, `eval "$CMD"`, `find -exec`/`xargs`/`ssh` wrappers, `git -c alias.X`, or an edit of `_gate-common.sh`.
- Cause: a PreToolUse hook sees only the text of one command line, not what it will execute.
- Tried and failed: round one matched merge text literally on the line (bypassed by dynamic words, aliases, config redirection, GraphQL variables, and it blocked ordinary work such as commit messages); round two narrowed the rule to executed text (bypassed by variables later passed to `eval`, wrappers the walker does not unwrap, git aliases, the unprotected shared helper). Both rounds shared one assumption: that a text-matching hook can see what a command will execute.
- Fix: stop chasing obfuscation. Treat the gate as a guard for honest direct calls and casual self-approval, not a barrier. Round three closed the visible indirections (see hooks-overview.md) and documented the rest as limits; everything else is out of scope. GitHub branch protection is the backstop.
- Guard: `tests/run-merge-gate-tests.sh` (round-3 cases).
- Date: 2026-11-27

## Typed merge approval never counted in omp (merge-gate.sh, claude-hook-bridge)
- Signature: `merge-gate (no-approval): the hook input has no session id or transcript path` on an omp merge, although the phrase was typed.
- Cause: the bridge sends no `transcript_path`, and an omp session file records nothing that proves a person typed a message.
- Fix: the bridge keeps the phrase in memory from omp's `input` event and sends it as `host_approvals`; see "Approving a merge" in `ai-code-agents/omp/README.md`. Still denied? Check `composer.predictions` is false, omp was not started from an agent's shell, and the phrase was typed in the main session since the last restart. "This subagent runs on a worker thread": from 9 subagents at once omp uses worker threads with their own copy of the bridge; the approval is still valid, run the merge from a subagent while fewer are running.
- Guard: `ai-code-agents/omp/test/claude-hook-bridge-merge-approval.test.mjs`, `claude-hook-bridge-merge-approval-host.test.mjs` (needs `omp` and `script`), the `host:` cases in `run-merge-gate-tests.sh`.
- Date: 2026-12-31

## Completion-gate suite failed about 1 run in 4 (`worktree created in the turn, no change: passes`)
- Signature: `FAIL - worktree created in the turn, no change: passes (expected silent, got block)` in `run-completion-gate-tests.sh`, intermittent (5 of 20 idle runs).
- Cause: the preceding case wrote `echo x >> $wt/a.txt` and ran a Stop check, then the next case took its UserPromptSubmit baseline with no pause. The hook counts a path as touched this turn when its mtime is at or after the baseline time minus a 50 ms slack (`SLACK` in `_completion-gate-check.py`, deliberate), so when the Stop run took under about 50 ms the earlier write counted and the hook blocked. A zero-gap run fails every time; gaps of 45 ms and more pass.
- Fix: `sleep_tick` right after that write. The hook is unchanged.
- Guard: rule for tests: leave more than the hook's mtime slack between a write that stays dirty and the next baseline (`sleep_tick`, or backdate the file with `touch -d`).
- Date: 2026-11-27
## A heredoc commit denied as an unreadable message file because a directory path held a plain word (no-agent-mention.py)
- Signature: "Cannot verify the commit-message file '-'" for a commit whose message comes from a here-document on standard input and whose directory, given to `git -C` or `cd`, contains a whole word from the redefine list (`config`, `hooks`, ...) as a path part; the same commit with a directory without such a word was accepted.
- Cause: `_Sources.code()` joined every word of the settled segments, argument values included, and the redefine list was searched over that text, so a path part such as `config` looked like a command that can change how the message is built and the message reader gave up.
- Fix: in `code()`, one plain path token (no leading dash, space, quote, glob, `=` or `:`) given to `cd` as its only argument, or as the word after `-C` before the `commit` word of a real git, is left out of the scanned text. The redefine list is unchanged.
- Stays as it is, on purpose: `pushd` before a commit is still denied (the earlier-command check accepts only `cd`; the path word is not the reason, so it was never part of this false denial); file arguments to `git add`; pathspecs after `--`; `--git-dir=` and `--work-tree=` values; an attached `-Cpath`; anything after the `commit` word; `cd -P dir`, `cd a b` and `cd -`. A `-C` whose value begins with a dash is accepted by the option walk today (git itself rejects the command); not changed here. Only `-C` values among git's global options before the subcommand are left out (the walk is the one `plain_commit` uses, so `git add -- -C config` and `git add -C config` are still scanned whole). The separate fail-open defect, in the entry "Clean commits and commands that are not commits denied as "unreadable message file"" (another program's `-F` on a line holding both words), is unchanged.
- Guard: the `path word:` cases in `tests/run-tests.sh` (allow cases, deny cases, and pins of the unchanged behaviour labelled pre-existing).
- Date: 2026-11-25

## A skill's loop read two ways after each wording fix (pr-converge review, fix, push, wait)
- Signature: review findings such as "review after a push is described three times in different places" or "the overnight prompt has no review cap and never waits for checks".
- Cause: the loop was described in fragments across several numbered steps and restated a second time in the overnight template, so each sentence fix moved the contradiction to another fragment.
- Fix: one canonical loop in `pr-converge/SKILL.md` (steps A to E, each naming its successor; reviews start only in B, fixes only in D, the one wait only in E, the cap checked before any review or fix); templates and docs point at it instead of restating the order. A second waiting command with different exit meanings was removed.
- Tried and failed: rewording single sentences (count every review, bound the wait, reorder push and review); rewriting the overnight flow as its own a to d list plus a wait-outcome paragraph.
- Guard: `run-pr-skills-tests.sh` asserts the step markers appear once each in order, the single-entry sentences appear once, the wait command appears once inside step E, each exit code maps to its successor with a numeric boundary, and the templates carry no second statement of the order.
- Date: 2026-11-25

## Differential suite failed only on some machines (`4:r1:c-cd`); checks gate recorded none_detected for this repo
- Signature: `FAIL - 4:r1:c-cd [credit]: baseline denies, current allows (not a listed exception)` on `cd /tmp; git commit -F c.txt;`, 2 failed of 1964.
- Cause: the case read `c.txt` in the shared `/tmp`; a stray `/tmp/c.txt` on the machine was found by the current hook (which resolves the message file) but not by the baseline, so the result depended on the machine. Separately, the repo had no `.claude/git-checks`, so `run-checks.sh` detected nothing and the checks gate passed any commit.
- Fix: the case changes into the corpus work directory's empty `sub/` instead of `/tmp`; `.claude/git-checks` runs `run-tests.sh`.
- Guard: `run-checks-tests.sh` asserts the declaration.
- Date: 2026-11-23

## Merged skill or agent changes did not go live (live links, `setup-agent-configs.sh`)
- Cause: the skills, agents and commands links in the Claude configuration directories pointed at the primary checkout, while merges and fast-forwards happen in the main worktree.
- Fix: since 2026-11-17 those links are whole-directory links into the main worktree (hooks-shipping.md). Check with `readlink -f` which checkout a link serves. Two skills committed as absolute links still resolve through the primary checkout.
- Date: 2026-11-17

## Reply-length hook replaced a headless job's result with a short acknowledgement (enforce-response-cap.sh)
- Cause: the Stop hook nagged every session, including scheduled `claude -p` runs that return their result as the final message; the forced apology turn became the output.
- Fix: the hook skips a run whose entrypoint is exactly `sdk-cli` or `sdk-ts`, read from `CLAUDE_CODE_ENTRYPOINT`, else from the transcript where every value must be the same allowed one. Unknown, missing or mixed values stay capped.
- Date: 2026-11-17

## Pushing a long-lived local branch published commits never pushed before
- Cause: the branch was reported as already pushed but was about 30 commits ahead of its remote; the push put local-only commits on this public repo, with identifiers in them.
- Fix: before pushing any branch that did not start from `origin/main` in this session, run `git status -sb` and `git log origin/<branch>..HEAD`, check the ahead count and scan the unpushed diff for identifiers (classes of identifier, not a few patterns). Verify a "already pushed" report yourself. Land such a branch through a scrubbed squash.
- Date: 2026-11-17

## `gh pr edit` fails with "Projects (classic) is being deprecated"
- Cause: `gh pr edit` queries the deprecated project cards through GraphQL and the call fails before editing.
- Fix: patch through the API instead: `gh api -X PATCH repos/<owner>/<name>/pulls/<n> -f title=... -f body=...`.
- Date: 2026-11-17

## `gh pr merge` from an automated sub-session refused
- Cause: the session's safety (auto) mode refuses to merge a pull request on a subagent's own say-so.
- Fix: the person, or the main session after being asked in the person's own words, runs the merge with `--match-head-commit <sha>`.
- Date: 2026-11-17

## A refreshed token scope is missing in the shell or session that was already open
- Cause: the shell exports `GITHUB_TOKEN` from `gh auth token` at startup, so refreshing the stored login (`gh auth refresh -s <scope>`) only reaches shells started afterwards.
- Fix: open a new shell or restart the session; check with `gh auth status` in that shell.
- Date: 2026-11-17

## Clean commits and commands that are not commits denied as "unreadable message file" (no-agent-mention.py)
- Signature: "Cannot verify the commit-message file '-'" for `git commit -F - <<'EOF'` with a clean message; the same for `'body=@f'` from `gh api -F body=@f`, `'|'` from `awk -F'|'`, `'c'` from `pg_dump -Fc`, or a `-F` inside a here-document body, on any line that also holds the words git and commit; `'f;'`, `'f)'` or a name ending in a backtick for a readable file named inside a brace group, substitution, loop or conditional.
- Cause: the flat scan reads every `-F` on the line as a commit message file, with shell punctuation glued to the name, and denies when it cannot read it; standard input is never readable at hook time.
- Fix: an unreadable value is checked against the line read with the walker's lexer (`_Sources`): a here-document that is provably the only standard input of a plain `git commit` is judged as the message; a glued name resolves to the readable file when nothing else on the line names it; a file written by `cat > f <<'EOF'` just before `git commit -F f` on a line of nothing else is judged by that body. None of these applies, and files are read exactly as before, when a command before the commit may change what a name runs or how git builds the message (eval, source or `.`, alias, a function definition, hash, command, builtin, exec, enable, PATH, BASH_ENV, ENV, export, git config, hooks, an editor, HOME, XDG_CONFIG_HOME, a GIT_ variable), when any earlier command is not a `cd`, `git add`, `git status`, a `cat` here-document writer or a read-only command without expansions or redirections, when the line is over 64 KB or names more than 50 message files; a message file is only opened when it is a regular file. Anything unclear is denied as before. Another program's `-F` on a line holding both words is still denied (the second item of the signature is not fixed). The lines judged and the words scanned did not change. Earlier attempts that skipped commands by name (an "inert" list, non-commit git subcommands) let `echo git commit ... | sh`, `git bisect run git commit ...`, `gh codespace ssh -- git commit ...`, `git-commit` and `git${IFS}commit` through; do not reintroduce skip lists.
- Review round, same change: a rule that took a `-F` for another program's when its command was a program on PATH was fooled by a name redefined out of its sight (a function made by `eval`, a script first on a changed PATH, `hash -p`, a sourced definitions file); it was removed, since whose flag a `-F` is cannot be decided soundly against shell indirection. Matching values was quadratic (about 100 KB of repeated `-F x` ran past the hook's time limit with no decision, which lets the command through) and a named pipe given with glued punctuation hung the hook because the probe opened it; resolution is now linear and bounded, and only regular files are opened.
- Not fixed here: another program's `-F` on a line holding both words; a line that `shlex` cannot split (an apostrophe in a here-document body) is still allowed unjudged, as before; a heredoc commit after commands outside the short list (`sed -i`, `python3 - <<EOF`, a build) still asks for `-m`.
- Date: 2026-11-17

## Another program's `--file` on a line holding git and commit denied as "unreadable message file" (no-agent-mention.py)
- Signature: "Cannot verify the commit-message file 'missing.json;'" for `sometool start --file missing.json; git add a; git commit -m x`, or for a line with no commit that only holds both words (`git status; sometool --file missing.json; echo "committed"`). The `;` in the name comes from the flat scan's `shlex` split; a spaced `;` was denied too.
- Cause: the flat scan reads every `--file` on the line as a commit message file, whatever command takes it.
- Fix: `_Sources.foreign` drops an unreadable long `--file` value from the deny when every place naming it is a top-level command that is plainly not git or gh (rules at `FOREIGN_RUNNERS` in the hook). Anything doubtful is denied as before. The short `-F` is unchanged (`gh api -F`, `awk -F`). Readable files are still judged. The lines judged and the words scanned did not change.
- Tried and failed: telling from the line's text whether an unknown owner is a git alias given a file written on the line. Denying a path "named twice" was beaten by another spelling of it (`./`, a directory prefix, a doubled slash). The text cannot show what a name runs; the owner must now resolve to an executable (`_program`), and the count rule is gone.
- Review round, same change: the first version allowed a file written earlier on the line and used through a git alias, and words handed to git by `xargs`, a pipe, a loop or `set --`; a value is now excused only when nothing on the line can pass words on.
- Guard: `run-tests.sh` ("another program's --file allowed", "--file still denied").
- Status: fixed
- Date: 2027-01-01

## A substitution glued to a word, or a quoted `<<`, hid the git command from every gate (`_cmd_dirs.py`)
- Signature: `git -C $(pwd)/a push origin main`, `git -C $(pwd)/a commit ...`, `sudo -u $(id -un)x git push`, `timeout $(echo 5)s git push`, `git 2>&1 push origin main`, `echo "$(git push origin main)"` and a here-document body holding `$(git push ...)` were allowed by git-guard, worktree-gate, commit-gate and pr-gate while the quoted spelling of the same command was denied. A quoted `<<`, as in `echo "x<<EOF"` or `git commit -m "use <<END in docs"`, started a phantom here-document that hid the following lines (`git push origin main` on the next line was allowed); so did a shift in `(( x = 1 << 3 ))`.
- Cause: the tokenizer splits `$( )` into `$`, `(`, words and `)`, so text glued after the closing parenthesis became a new word (`/a`) and the subcommand was lost. `words_after` stopped at any operator, `strip_heredocs` was a line regex that ignores quoting, and double-quoted text was opaque, so commands inside `"$(...)"` were never walked. The earlier text rewrite (`_embed`) was a second, partial lexer that gave up on any unbalanced quote and rewrote per word, which also hid secrets and public-text terms inside the rewritten substitution.
- Fix: `_lex` in `_cmd_dirs.py`, one linear pass that knows quotes, `$'...'`, comments, here-documents, `case` patterns, `${ }`, `$(( )` and every substitution form. Each outermost substitution becomes a placeholder inside its word, the words are restored to the original text after tokenizing, and the command text of each substitution is walked at the token that holds it. A redirection inside a command is skipped, `timeout` accepts a non-literal duration, `literal()` refuses `<(` and `>(`. A line the lexer cannot parse is one `body` entry that the gates judge as text (it fails closed; six tests in four suites plus the walker suite that expected silence for an unterminated quote now expect a denial when the text holds a guarded command). `_embed`, `_word_scan` and `_skip_quoted` are gone. checks-gate used to run the frozen legacy mode, which does not use the lexer; it now runs the normal mode (see "Checks gate ran on the walker's legacy mode" below).
- Second round: nesting was capped only for `$( )` and backticks, so hundreds of `${a:-`, `$((` or nested double quotes raised RecursionError and the wrapper allowed the line (now every frame counts toward MAX_NEST and any failure inside the lexer is a limit error, so the line is a body entry); the over-budget path (`cheap_commands`, `cheap_gates`) no longer read commands inside substitutions (it now reads them to the same nesting); `<<$'E'` and `<<$"E"` were not read as quoted delimiters and hid the next line (delimiters are now read like the shell reads them); an unquoted `${ }` is a span of its own (a plain `{` in it hid the rest of the line from the tokenizer); a redirection before the command word or after a wrapper (`2>&1 git push`, `sudo 2>&1 git push`) no longer hides the command; a comment after a line continuation, `$[ ]` and an array subscript no longer open a phantom here-document; backticks inside double quotes drop the backslash of `\"`.
- Not fixed here: an unresolvable refspec (`git push origin $(echo main)`), lines over about 128 KB (the command is passed as an environment string), the shell wrappers' word prefilters (`g""it push`, `git com""mit`, `\x67it`: the checker never starts), a command word that is or starts with an expansion (`$x git push`, `$(true)git push`), a line holding U+E000 or U+E001 (refused as a body entry), over-budget lines (judged without directories, so the default-branch rule is skipped), and the order of inner and outer entries (a substitution that is an argument is reported after its command).
- Date: 2026-11-16

## commit-gate, pr-gate and public-repo-text-gate stayed silent when the directory came from a variable or a wrapper (`_commit-gate-check.py`, `_pr-gate-check.py`, `_public-text-check.py`)
- Signature: `W=<path> && cd "$W" && git commit ...` with a staged `.env`, `(cd "$W" && git commit ...)`, `pushd "$W"`, `git -C "$W" commit`, `bash -c '...git commit...'`, `GIT_DIR=<path>/.git git commit` passed commit-gate; `cd "$W" && gh pr create` from a branch not on its remote, or with a secret in the title, passed pr-gate; a commit or `gh pr create` text with an infrastructure detail passed public-repo-text-gate, even `cd "$W" && gh pr create --repo <owner>/<name>` naming a public repository. Message and title secrets went unreported with an unknown directory.
- Cause: the three gates read directories from `_git-cmd-scan.py` (literal paths only) and treated "directory unknown" as "nothing to judge"; commands inside wrapper bodies and with explicit git directories were skipped.
- Fix: they use the shared walker `_cmd_dirs.py`. commit-gate denies a commit with an unknown directory ("could not tell which repository the commit runs in ... Write the directory literally") and always scans the message text; pr-gate denies `gh pr create` with an unknown directory (except `--web`, `--fill*`, `--template`, `--head owner:branch`, `-R`/`--repo`) and judges secrets from the text in every case, skipping the repository rules; public-repo-text-gate judges `--repo` whatever the directory and denies a detector hit when the repository cannot be established. A bare `mktemp -d` directory is allowed or silent. Resolvable plain assignments are judged like literal paths. Write the directory literally (`git -C <path> commit ...`).
- Review round, same signature: an over-budget line (several hundred commands) skipped `bash -c`/`eval` bodies (now denied as unknown); a missing `_cmd_dirs.py` silenced the gates (now a one-line stderr note and the previous scan); `GIT_DIR=<main>/.git/worktrees/<name> git commit` with a staged secret file was allowed (a linked worktree's git directory is now judged by its work tree); `gh pr create --fill --body <secret>` and `-R=owner/repo` were not judged; later, `gh pr create -R other/repo` skipped the secret rule entirely (and `gh pr -R o/r create`, `GH_REPO=`) and `GIT_DIR=<repo>/.git gh pr create` passed unjudged (both now judged: -R to another repository runs the secret rule only); second round: `VAR=$(cmd)/x gh ...` (and the backtick, `env` and `bash -c` forms) were not seen as commands by the walker, a git dir not named `.git` or a bare one was judged by the wrong HEAD, `GIT_WORK_TREE` replaced the repository, a `GIT_DIR` that may not reach gh was trusted, the override was compared without normalising `.git`/scp/host, secrets were skipped in a non-repository directory, beside an expansion and in a `<<<` here-string; `git commit -m -h` was skipped as help.
- Date: 2026-11-16

## A gate stayed silent when the directory came from a variable or a wrapper (worktree-gate.sh, git-guard.sh, `_cmd_dirs.py`)
- Signature: `W=<path> && cd "$W" && git commit ...`, `cd "$ENV_VAR"`, `git -C "$W"`, `(cd "$W" && ...)`, `pushd "$W"`, `env -C <dir> git ...`, `bash -c '...'` or `cd -` in front of a checkout-changing git command produced no worktree-gate denial; `GIT_DIR=x git push --force`, `git --git-dir=x push --force`, `bash -c 'git push --force'`, `sh -c`, `eval` or `env -C x git commit --no-verify` produced no git-guard denial; a push to `main` through `git -C "$W"` was not judged.
- Cause: the scanner followed `cd` and `-C` only for literal paths and treated "directory unknown" as "nothing to judge"; git commands with `--git-dir`, `GIT_DIR=` or inside a wrapper body were skipped entirely, even for rules that need no directory.
- Review round, same signature: a `mktemp -d` with `-p`/`--tmpdir`/a template, a TMPDIR set on the line, escaped quotes in a `bash -c "..."` body (`\"`), `mkdir t && cd t` (a directory not there yet), `GIT_DIR=<primary>/.git`, `env -C <dir> bash -c ...` still landed a change in a primary checkout. Fix: a directory counts as temporary only for a bare `mktemp -d` with TMPDIR untouched and a safe temp root; bodies are unescaped by their quoting (an unparseable body holding a guarded command is unknown); the nearest existing ancestor is judged; an explicit git directory is judged by its work tree; `env -C` carries into bodies.
- Fix: the shared walker `_cmd_dirs.py` (variables resolved only when certain, wrapper bodies followed three levels, explicit git directories reported). worktree-gate denies an unknown directory for checkout-changing commands (`mktemp -d` directories allowed); git-guard applies its text-only rules everywhere and, with an unknown directory, denies a push naming `main`/`master` or no destination. Write the directory literally (`git -C /absolute/path ...`).
- Date: 2026-11-15

## commit-gate misses a secret in a staged file when named by directory or glob, or when a big file is staged (`_commit-gate-check.py`)
- Signature: `git commit -m x d/` or `"d/*.js"` passes with an access key in a newly staged `d/s.js`; a small file with a secret passes when a 3 MB file is staged alongside; a path-limited first commit in an empty repository scans nothing.
- Cause: the directory and glob listing asked only for modified or untracked files; the whole content scan was skipped over 2 MB; the comparison against HEAD fails with no commits.
- Fix: also list index entries under the path; skip only files over 2 MB of added text and warn how many were not scanned; compare against the empty tree when HEAD does not exist.
- Date: 2026-11-15

## Push through a variable directory slipped past the checks gate (checks-gate.sh, `_checks-gate-check.py`)
- Signature: `W=<path> && cd "$W" && git push ...` or `git -C "$W" push ...` (also `gh pr create`) ran with no check record although `MODE=deny`; the gate printed nothing.
- Cause: the shared scanner follows `cd` and `-C` only for literal paths; with a variable it reported no directory and the gate treated "no directory" as "nothing to judge".
- Fix: an unknown directory now denies (deny mode) or warns, with "could not tell which repository"; text-only exemptions (dry run, delete, tags-only) still apply; a variable is resolved only from a standalone literal assignment certain to have run (a prefix assignment, a conditional or nested one, unset, read and the like leave it unknown, which denies); `bash -c`/`sh -c`/`eval` bodies are followed. Write the directory literally (`git -C /absolute/path push ...`). The scanner was not changed.
- Date: 2026-11-15

## Checks gate ran on the walker's legacy mode and missed pushes (`_checks-gate-check.py`)
- Signature: `timeout 5 git push --force`, `sudo -u root git push`, `nice -n 5`, `ionice`, `stdbuf`, `setsid`, `doas`, `env -u`/`-C`/`-S`, `xargs -n 1`, nested `bash -c "bash -c ..."` and `git -C $(pwd) push` ran with no check record although `MODE=deny`; `builtin cd "$V" && git push` was judged in the current directory instead of unknown.
- Cause: the gate called `walk(..., legacy=True)`, a frozen mode with its own command-prefix rule and no lexer; it did not see a git command after those wrappers, and its blanket `except Exception: pass` would have turned the normal mode's `Budget` error into a silent allow.
- Fix: the gate uses the normal mode; `analyze()` catches `Budget` and any other walker error and reports a push or `gh pr create` on the line as an unknown directory. `tests/checks-gate-analyze.pins` was regenerated (29 of 512 pins changed: 17 push behind a wrapper now seen, 3 unparseable line now unknown, 3 nested body or `env -C` body now seen, 3 `builtin cd` now judged, 2 other: argument text and `git -C $(pwd)`, one wrapper with an unknown directory). Legacy mode was removed from the walker. Not covered: an attached `-C$(pwd)/x` is still read as a literal directory by the walker (declined in the lexer change).
- Date: 2026-11-16

## Directory or fresh symlink counts as a fresh off-file (`gate_off_file_state_for`, `_gate-common.sh`)
- Cause: the helper tested the path with `-e` and read `stat -c %Y`, which does not follow links. A recently modified directory at the off-file path, or a new link to an old file, reported `fresh` and switched the gate off.
- Fix: require `[ -f ]` (regular file, links followed; directories and dangling links count as no file) and read the time with `stat -L`, so a link is judged by its target.
- Date: 2026-11-15

## Branch created from the remote default branch reads as unpushed (git-facts.sh, git-push, git-pr)
- Signature: `git worktree add -b x <path> origin/main` then `git-push` reports `new_branch: false`, or a branch pushed without `-u` is reported `unpushed` by git-pr.
- Cause: the new branch's upstream is `origin/main`, so ahead/behind against it says nothing about the branch's own remote copy; a push without `-u` leaves no upstream at all.
- Fix: judge pushed state from the same-name remote branch (`pushed`, `push_ref`, `push_ahead`, `push_behind` in git-facts.sh); use the upstream only when it is not the default branch.
- Date: 2026-11-15

## Subagent told to "use the X skill" never gets the skill (agents/git-workflow.md)
- Signature: agent prose says "use the X skill", the agent has an explicit `tools:` list without `Skill`, and it improvises instead of following the skill.
- Cause: such an agent cannot invoke skills, and prose delivers no skill content. Only names in the agent's `skills:` frontmatter list are injected, in full, at start. A wrong name is skipped with no error, and a skill with `disable-model-invocation: true` cannot be preloaded.
- Fix: list the skills under `skills:` in the agent frontmatter; run `run-agent-skills-tests.sh` to catch a mistyped name.

## pr-gate denies a pushed branch as "not pushed" (pr-gate.sh, `_pr-gate-check.py` `rule_a`)
- Signature: `pr-gate (not-pushed): branch <name> has <N> unpushed commits (ahead of origin/main)` right after `git push origin <name>`, for a branch made with `git worktree add -b <name> <path> origin/main`.
- Cause: that branch tracks `origin/main`, and a plain push (no `-u`) leaves the upstream unchanged, so counting `<name>@{u}..HEAD` counted the whole branch.
- Fix: judge `refs/remotes/<push remote>/<name>` first (push remote: `branch.<name>.pushRemote`, `remote.pushDefault`, the branch's remote, else origin); fall back to the upstream only when it is not the remote's default branch; an upstream that is the default branch, or none, means not pushed.
- Date: 2026-11-15

## Force push runs after approving a lease push (git-guard.sh, `_git-guard-check.py` `judge`)
- Signature: `git push --force-with-lease origin feat && git push -f origin other` produced only the ask; the second command was never judged.
- Cause: `judge` returned the "ask" decision as soon as it found one, ending the scan of the command line.
- Fix: treat ask as soft: judge every command, return the first deny, else one ask covering all lease pushes.
- Date: 2026-11-15

## `null || true` in a listing of hook commands
- Cause: in a listing that prints the last path segment of each hook command, a command ending in `2>/dev/null || true` shows as `null || true`. The hook is still registered; only the display misleads.
- Fix: read the full command string, not its last path segment.
- Date: 2026-11-15

## Output capture from a check hangs (run-checks.sh, `_run_checks.py`)
- Cause: reading a command's output through a pipe blocks while a backgrounded child holds the pipe open, and buffers all output in memory.
- Fix: write the output to a temporary file, wait only for the command's shell, then terminate its process group.
- Date: 2026-11-15

## `--force-w` or `--no-ver` not denied (git-guard.sh, `_git-guard-check.py`)
- Cause: git long options were matched by exact string, so abbreviations that git accepts were missed.
- Fix: match unambiguous prefixes against an explicit option list.
- Date: 2026-11-15

## `Task(subagent:name)` or `View` in a command's `allowed-tools` pre-approves nothing
- Cause: the subagent tool is named `Agent`, one subagent is `Agent(name)`, reading is `Read`. `allowed-tools` pre-approves tools rather than restricting them, so wrong names are silently ineffective. Affects files under `ai-code-agents/claude/commands/`.
- Fix: use `Agent`, `Agent(name)` and `Read`.
- Date: 2026-11-15

## Large file passes the size check through a symlink (read-size-gate.sh)
- Cause: `stat` on a symlink reports the link's own size.
- Fix: resolve the path first.
- Date: 2026-11-15

## `--format='a > b'` read as a redirect (`_bash-write-check.py`, `_git-cmd-scan.py`)
- Cause: tokenising shell with shlex in non-posix mode does not treat a quote that starts mid-word as a quote.
- Fix: a hand-written quote-aware scanner.
- Date: 2026-11-15

## Fenced code blocks still counted toward the reply cap (enforce-response-cap.sh)
- Cause: a jq regex meant to strip fenced code blocks used flags "sg", which does not make `.` match newlines, so blocks were never stripped.
- Fix: flags "gp".
- Date: 2026-11-15

## Stacked pull request needs a rebase and a force push
- Cause: squash-merging the base of a stacked pull request leaves the stacked branch needing a rebase and a force push.
- Fix: merge the stacked request into its base first, or do not stack.
- Date: 2026-11-15

## `exit 2, got allow` (15 tests fail in run-tests.sh)
- Cause: only `local-hooks/` was exported to test a merged main; `run-tests.sh` calls `../hooks/no-agent-mention.py`.
- Fix: export or check out both `local-hooks/` and `hooks/`.
- Date: 2026-11-15

## Relative message file read from the wrong directory (no-agent-mention.py), variable or body target not judged (delegate-gate.sh)
- Signature: `cd sub && gh pr create --body-file msg.txt` allowed without the right file read, `cd sub && git commit -F msg.txt` denied with "Cannot verify the commit-message file" although the file exists there; `F=/abs/f; echo hi > "$F"` and `bash -c 'echo hi > /abs/f'` not denied by the delegate gate; `M="..."; git commit -m "$M"` not judged.
- Cause: the hook opened a relative path from its own working directory and scanned only the literal words of the line; the write finder saw a variable as an unknown target and never looked inside command bodies.
- Fix: both use the shared walker (`_cmd_dirs.py`: `certain_env`, `subst`, `trace`). Unresolvable targets and messages stay allowed on purpose. If the module cannot be imported both fall back to the old behaviour.
- Date: 2026-11-16

## Stale variable value after a backtick assignment (`_cmd_dirs.py` certain_env)
- Signature: `W=/linked; W=\`cmd\`; cd "$W" && git commit` judged in `/linked`; `F=/out/x; F=\`mktemp\`; echo hi > "$F"` judged as `/out/x`; also `/y/{a,b}`, `/y/[ab]`, `~user/x` and `$'\x2f'` kept as values.
- Cause: the tokenizer splits a backtick into a separate `$` word, so the statement was not seen as an assignment and the old value stayed; brace, bracket, foreign tilde and escape values counted as literals.
- Fix: the statement is merged into `NAME=$` (poisoned) and `certain_literal` rejects those forms. Pinned checks-gate results did not change.
- Date: 2026-11-16

## context-docs-start tests fail 3 cases inside a session that sets CLAUDE_HANDBACK_MAX_CHARS
- Signature: `run-context-docs-start-tests.sh` reports 64 passed, 3 failed ("executor: output pin", "Explore: output pin", "executor: card is a suffix") when run from a Claude Code session; passes under `env -i`.
- Cause: the hook writes the hand-back limit from `CLAUDE_HANDBACK_MAX_CHARS` (default 4000), and a session can export another value (6000). The fixtures pin the default, so the limit line differed. Only that one variable matters; unsetting any other CLAUDE_* variable changed nothing.
- Fix: the test unsets `CLAUDE_HANDBACK_MAX_CHARS` next to `CLAUDE_ACCEPTANCE_GATE`. The hook is unchanged. A new test that depends on a hook env variable must unset it at the top.
- Date: 2026-12-10

## Forced branch deletion spelled without a lone `-D` passed the OpenCode guard (safety-guard plugin)
- Signature: `git branch -d -f x`, `git branch -df x`, `git branch --delete --force x`, `git branch -Dr origin/x` and `git -C /repo branch -d -f x` were not blocked; only a standalone `-D` was.
- Cause: the `Forced branch deletion` rule matched only a whole-word `-D` token, so `-df`, `-d -f`, the long forms and `-Dr` slipped by.
- Fix: two plugin rules after the existing one (the existing rule is unchanged). `-[a-zA-Z]*D` catches a `D` in any cluster; a delete token (`-d` cluster or `--delete`) and a force token (`-f` cluster or `--force`) in the same command, in any order, catch the rest. The `[^;&|\n]*` spans keep flags within one command, so `git branch -d x && rm -f /tmp/y` and `git branch -d x; git fetch --force` stay allowed.
- Guard: `node --test ai-code-agents/opencode/test/safety-guard.test.mjs ai-code-agents/opencode/test/safety-guard-cleanup.test.mjs`.
- Date: 2026-12-13

## `merge-gate (merge-api)` denies a `gh api` write that could not merge (variable in the endpoint)
- Signature: `the endpoint of this gh api write holds a variable or substitution`, on calls such as `R=o/r; gh api -X PATCH repos/$R/issues/comments/1 -F body=@f`.
- Cause: the gate judges the text and cannot know what the shell will put in place of a variable.
- Fix: write the owner, repository and number literally (`repos/OWNER/REPO/issues/comments/123`); keep variables to quoted body field values.
- Tried and failed: clearing variables assigned once on the same line (a word denylist and a text search for the name) and excepting a quoted-variable `DELETE`. Both were reviewed before push and allowed commands that expand to a PR merge: a computed name (`export "$x=..."`), a sourcing command after `!`, `time` or `noglob`, zsh `"$name[@]"`, unquoted flag values that move the endpoint, and `-i=t` hiding a later `-X`. Do not resolve shell variables by text.
- Guard: `tests/run-merge-gate-tests.sh` ("forms that text-based variable resolution got wrong").
- Date: 2026-12-31

## A half-removed nested worktree looks clean
- Signature: `git -C <primary>/worktrees/<slug> status` is clean although the folder has lost its `.git` file and other files.
- Cause: without the `.git` file git walks up and answers for the primary checkout, which ignores `worktrees/`.
- Fix: before trusting anything git says about a worktree, check that `rev-parse --show-toplevel` is that folder.
- Guard: `run-wt-reap-tests.sh`, "half-removed nested worktree (.git gone)".
- Status: fixed
- Date: 2026-12-31

## Local run-checks passed and CI failed on a suite it never ran
- Signature: `run-checks.sh` reports `passed`, then a CI job such as `repo-hygiene` or `opencode_wiring-py` fails on the same commit.
- Cause: `.claude/git-checks` ran `run-tests.sh`, which calls only some of the suites `tests/ci/list-suites.sh` finds for CI.
- Fix: `.claude/git-checks` runs `tests/ci/run-all.py`, which takes its list from `list-suites.sh`.
- Guard: `tests/run-all-suites-tests.sh`.
- Status: fixed
- Date: 2027-01-01

## handoff-pointer goes silent for a note of 5 or more header lines
- Signature: `FAIL - header shape: l4` with `rc=0 out= err=` in `run-handoff-pointer-tests.sh`, when many suites run at once; the suite alone passes.
- Cause: `handoff-pointer.sh` read the header with `head -c | head -n 5` under `set -o pipefail`. When the second `head` exits after its 5th line while the first is still writing, the pipeline fails and a valid note is skipped without a word. The hook's 2 s and 1 s time limits were not involved.
- Fix: one read of the bounded bytes, drained to the end; the 5 lines are cut inside bash.
- Tried and failed: running fewer suites at a time, on the theory that the time limits had tripped.
- Guard: "header written in two parts still matches" in `run-handoff-pointer-tests.sh` forces the early close.
- Same fault elsewhere: `behavior-doc-reminder.sh` matched the command with `printf | grep -q`, so a long commit, push or PR command gave no reminder. `grep` now reads from a process substitution, which leaves the writer's status out. Guard: the "long ..." cases in `run-behavior-doc-reminder-tests.sh`. Left alone, because the value is read and the status is not: `head -1` inside `$(...)` in `behavior-doc-reminder.sh` (`--base`), `completion-gate.sh` (`MODE`) and `brain-task-reminder.sh`.
- Status: fixed
- Date: 2027-01-01

## omp git-guard test fails in a checkout whose default branch is not main
- Signature: `not ok ... existing git-guard hook sees the bypass for one hour and ignores it afterward`, `actual: ''`, in a clone made from a feature branch.
- Cause: the test ran the hook in the checkout under test and expected a push to `main` to be denied. The hook reads the default branch from `origin/HEAD`, which in such a clone names the feature branch.
- Fix: the test builds its own repository whose `origin/HEAD` is `main`.
- Status: fixed
- Date: 2027-01-01

## handoff-pointer "jq hidden" case fails now and then with rc=141
- Signature: `FAIL - jq hidden` with `rc=141 out=` and a trace ending `command -v jq`, `exit 0`.
- Cause: the test, not the hook. The hook stops at its jq guard without reading stdin, and the test fed it with `printf | bash` under `pipefail`, so a broken pipe in `printf` became the result.
- Fix: the payload comes from a process substitution, so the exit code is the hook's.
- Guard: the payload is padded past a pipe's buffer, which makes a pipe fail every time.
- Status: fixed
- Date: 2027-01-01
