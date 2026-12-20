// Output bounds and value checks of the main agent's read-only bash (extensions/delegate-gate/bash-allow.ts):
// gh text views, gh --json field allow-lists, git log listings, signature placeholders, --sort keys and
// "." / ".." as a repo owner or name. Strings are only judged by badBashInput; nothing is executed.
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { badBashInput } = await import(join(ompRoot, "extensions/delegate-gate/bash-allow.ts"))
const judge = (command) => badBashInput({ command })

const ALLOWED = [
  // rule 1, 2: plain auth status; text views with the final head
  "gh auth status",
  "gh pr view 5 | head -n 100", "gh pr view 5 --comments | head -n 100", "gh pr view 5 -c | head -n 100", "gh issue view 3 | head -n 100", "gh issue view 3 --comments | head -n 100",
  // rule 3: small json fields need no head
  "gh pr view 5 --json number,title,state", "gh pr view --json title,state", "gh pr view 5 --json statusCheckRollup", "gh pr list --json number,title,headRefName --limit 20", "gh pr status --json number,state",
  "gh pr checks 5 --json name,bucket,state,workflow", "gh issue view 3 --json number,title,state,labels", "gh issue list --json number,title,stateReason --limit 10",
  "gh run list --json databaseId,status,conclusion,headBranch --limit 5", "gh run view 1 --json status,conclusion,jobs", "gh repo view --json name,defaultBranchRef,visibility", "gh repo view a/b --json nameWithOwner,description",
  // rule 4: summary flags and a bounded listing
  "git log -n 20 --stat | head -n 100", "git log -n 5 --shortstat", "git log -n 5 --no-patch", "git log -n 5 --oneline", "git log -n 5 --format=%h", "git log -n 5 --name-only | head -n 100", "git log -n 5 --raw | head -n 50",
  "git log -n 5 --summary | head -n 50", "git log -n 5 --compact-summary | head -n 50", "git log -n 5 --numstat | head -n 50", "git log -n 5 --name-status | head -n 50",
  // rule 5: ordinary placeholders (lowercase g is reflog, not a signature)
  "git log -n 5 --format=%h", "git log -n 5 --format='%h %s'", "git log -n 5 --pretty=format:%an", "git log -n 5 --format=%gd", "git show HEAD --format=%h | head -n 20",
  // rule 6: sort keys
  "git branch --sort=-committerdate", "git branch --sort=refname", "git branch --sort=-version:refname", "git branch --sort=v:refname", "git branch --sort=authordate", "git branch --sort=-creatordate", "git branch --sort=objectsize",
  "git tag -l --sort=-version:refname", "git tag --list --sort=taggerdate",
  // rule 7: ordinary repo names, including dots inside a name
  // a tilde that bash would not expand: after a revision, quoted, or not after = or : (HEAD~1, main~3..HEAD, HEAD~2:path)
  "git diff --stat HEAD~1", "git diff --stat main~3..HEAD", "git show HEAD~2:README.md | head -n 20", "git log -n 5 --author='=~'", "git log -n 5 --author='a:~b'", "git log -n 5 --author=a~b",
  "gh pr view 5 -R a/b | head -n 50", "gh pr view 5 --repo a.b/c.d --json number", "gh pr view 5 -R a/..b --json number", "gh repo view a/b --json name",
]

test("bounded and checked forms stay allowed", () => {
  const wrong = []
  for (const command of ALLOWED) {
    const r = judge(command)
    if (r !== undefined) wrong.push({ command, got: r })
  }
  assert.deepEqual(wrong, [])
})

// [command, a pattern the refusal text must match]
const REFUSED = [
  // rule 1
  ["gh auth status --hostname github.com", /--hostname/], ["gh auth status --hostname=evil.example.com", /--hostname/], ["gh auth status --hostname", /--hostname/],
  // rule 2: a text view without --json prints bodies and comments
  ["gh pr view 5", /head/], ["gh pr view", /head/], ["gh pr view 5 --repo a/b", /head/], ["gh pr view 5 --comments", /head/], ["gh pr view 5 -c", /head/], ["gh issue view 3", /head/], ["gh issue view 3 --comments", /head/], ["gh issue view 3 -c", /head/],
  ["gh pr view 5 | head -n 500", /500/], ["gh pr view 5 | head", /head/],
  // rule 3: fields outside the allow-list, by name
  ["gh pr view 5 --json body", /body/], ["gh pr view 5 --json number,comments", /comments/], ["gh pr view 5 --json reviews", /reviews/], ["gh pr view 5 --json latestReviews", /latestReviews/], ["gh pr view 5 --json commits", /commits/], ["gh pr view 5 --json files", /files/],
  ["gh pr view 5 --json=body", /body/], ["gh pr view 5 --json title,,state", /json/], ["gh pr view 5 --json number,title,", /json/],
  ["gh pr list --json body --limit 5", /body/], ["gh pr list --json statusCheckRollup --limit 5", /statusCheckRollup/], ["gh pr status --json comments", /comments/], ["gh pr status --json statusCheckRollup", /statusCheckRollup/],
  ["gh pr checks 5 --json body", /body/], ["gh pr checks 5 --json number", /number/],
  ["gh issue view 3 --json body", /body/], ["gh issue view 3 --json comments", /comments/], ["gh issue list --json body --limit 100", /body/], ["gh issue list --json number,comments", /comments/],
  ["gh run list --json jobs", /jobs/], ["gh run view 1 --json steps", /steps/], ["gh run list --json body", /body/],
  ["gh repo view --json assignableUsers", /assignableUsers/], ["gh repo view --json mentionableUsers", /mentionableUsers/], ["gh repo view --json issues", /issues/], ["gh repo view --json pullRequests", /pullRequests/],
  ["gh pr diff 5 --json number", /--json/], ["gh auth status --json x", /--json/],
  // --json together with --comments
  ["gh pr view 5 --json number --comments", /comments/], ["gh issue view 3 --json number -c", /comments|-c/],
  // rule 4: per-file listings of a log are as long as the history
  ["git log -n 100 --stat", /head/], ["git log -n 100 --numstat", /head/], ["git log -n 100 --name-only", /head/], ["git log -n 100 --name-status", /head/], ["git log -n 100 --summary", /head/], ["git log -n 100 --compact-summary", /head/], ["git log -n 100 --raw", /head/],
  ["git log -n 100 --stat | head -n 500", /500/],
  // rule 5: signature placeholders make git run gpg
  ["git log -n 5 --format='%G?'", /%G\?/], ["git log -n 5 --format=%GG", /%GG/], ["git log -n 5 --format=%GS", /%GS/], ["git log -n 5 --pretty=format:%h%GK", /%GK/], ["git log -n 5 --pretty=tformat:%GF", /%GF/],
  ["git log -n 5 --format=%+GG", /%\+GG/], ["git log -n 5 --format=%-GG", /%-GG/], ['git log -n 5 --format="% GG"', /% GG/], ["git log -n 5 --format=%%G", /%%G/], ["git log -n 5 --format='%h%G?'", /%G\?/],
  ["git show HEAD --format='%G?' | head -n 20", /%G\?/], ["git show --pretty=%GG HEAD | head -n 20", /%GG/],
  // rule 6: only plain keys; signature runs gpg
  ["git branch --sort=signature", /signature/], ["git branch --sort=-signature", /signature/], ["git branch --sort=authorname", /authorname/], ["git branch --sort=refname:short", /refname:short/], ["git branch --sort=--refname", /--refname/], ["git branch --sort=", /--sort/],
  ["git tag -l --sort=signature", /signature/], ["git tag --list --sort=-signature", /signature/], ["git tag -l --sort=taggername", /taggername/],
  // an unquoted ~ right after = or : inside a word, where bash expands it
  ["git log -n 5 --author=~x", /~/], ["git log -n 5 --format=a:~/b", /~/], ["ls x=~/y", /~/], ["git log -n 5 --author=a=~b", /~/], ["git log -n 5 --author=a:~", /~/],
  // rule 7: "." and ".." as owner or name
  ["gh pr view 5 --repo ./b | head -n 5", /\.\/b/], ["gh pr view 5 -R a/.. | head -n 5", /a\/\.\./], ["gh pr view 5 -R ../b | head -n 5", /\.\.\/b/], ["gh pr view 5 -R ./. | head -n 5", /\.\/\./],
  ["gh issue list --repo ../x", /\.\.\/x/], ["gh run list -R a/.", /a\/\./],
  ["gh repo view ./b --json name", /\.\/b/], ["gh repo view ../x --json name", /\.\.\/x/], ["gh repo view a/.. | head -n 5", /a\/\.\./], ["gh repo view a/. --json name", /a\/\./],
]

test("refused forms are refused and the refusal names the word", () => {
  const wrong = []
  for (const [command, why] of REFUSED) {
    const r = judge(command)
    if (r === undefined || !why.test(r)) wrong.push({ command, want: String(why), got: r ?? "allowed" })
  }
  assert.deepEqual(wrong, [])
})

test("a refused json field points to the text view with head", () => {
  assert.match(judge("gh pr view 5 --json body"), /head -n/)
  assert.match(judge("gh issue list --json comments"), /head -n/)
})
