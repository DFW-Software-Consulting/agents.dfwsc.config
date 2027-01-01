// The omp-only /land command: a thin prompt over `wt-reap --pr`. What the text may authorize, that the script decides
// and nothing is removed by hand, and that the script it names is installed. No model call.
import assert from "node:assert/strict"
import { accessSync, constants, existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = () => readFileSync(join(root, "commands/land.md"), "utf8")

test("/land has frontmatter and takes the PR as its argument", () => {
  assert.match(read(), /^---\ndescription: .+\nargument-hint: "\[PR number or URL\]"\n---\n/)
  assert.match(read(), /\$ARGUMENTS/)
})

test("the script decides: report first, then --apply, and nothing by hand", () => {
  const text = read()
  const calls = [...text.matchAll(/`~\/\.omp\/agent\/dfwsc-hooks\/bin\/wt-reap ([^`]+)`/g)].map((m) => m[1])
  assert.deepEqual(calls, ["--repo <primary> --pr <n>", "--repo <primary> --pr <n> --apply"])
  assert.match(text, /The script decides what is safe to remove, not you\./)
  assert.match(text, /do not do its job by hand/i)
  assert.match(text, /Every task brief .*`Done when:`.*`Model reason:`/)
  // RULES.md keeps every agent off the primary checkout, so the brief has to carry the user's authorization
  assert.match(text, /brief for `--apply` also says that the user typed `\/land`.*primary checkout/)
  accessSync(join(root, "../claude/bin/wt-reap"), constants.X_OK)
  assert.ok(!existsSync(join(root, "../claude/bin/land-merged")))
})

test("destructive steps are only listed as not authorized, and refusals go to the user", () => {
  const text = read()
  const from = text.indexOf("It never authorizes:")
  const to = text.indexOf("## Which PR")
  assert.ok(from > 0 && to > from)
  const denied = text.slice(from, to)
  for (const rule of [/merging/, /`--force`/, /reset/, /stash/, /clean/, /checkout or switch/, /deleting a remote branch/, /rm -rf/])
    assert.match(denied, rule)
  assert.doesNotMatch(text.slice(0, from) + text.slice(to), /\bgit (worktree remove|branch -[dD]|reset|stash|clean|checkout|push|merge)\b|--force|--no-verify|\.off\b/)
  assert.match(text, /Run yourself/)
  assert.match(text, /wt-reap[^\n]*--apply[^\n]*own terminal/)
  assert.doesNotMatch(text, /git pull/)
  assert.match(text, /do not work around it, turn the gate off or retry it another way/)
})

test("a session sitting in the worktree is told how to move out", () => {
  assert.match(read(), /`\/move <primary checkout>`, then `\/land <n>` again/)
})
