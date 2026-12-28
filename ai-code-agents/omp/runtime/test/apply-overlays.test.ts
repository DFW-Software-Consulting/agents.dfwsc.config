import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";

const runtime = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const script = join(runtime, "apply-overlays.sh");
const patch = `diff --git a/src/extensibility/extensions/runner.ts b/src/extensibility/extensions/runner.ts
--- a/src/extensibility/extensions/runner.ts
+++ b/src/extensibility/extensions/runner.ts
@@ -1 +1,2 @@
 export class ExtensionRunner {}
+export const codexStandby = true;
`;

function run(root: string) {
  return spawnSync("bash", [join(root, "apply-overlays.sh")], { encoding: "utf8" });
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

test("overlay applies in a git worktree, is idempotent, and rejects incompatible patches", async () => {
  const root = await mkdtemp(join(runtime, ".tmp-overlay-"));
  try {
    const packageDir = join(root, "packages", "coding-agent");
    const patchDir = join(root, "patches", "coding-agent");
    await mkdir(packageDir, { recursive: true });
    await mkdir(patchDir, { recursive: true });
    await writeFile(join(root, "apply-overlays.sh"), await readFile(script));
    await writeFile(join(packageDir, "package.json"), JSON.stringify({ version: "19.8.14" }));
    const runner = join(packageDir, "src", "extensibility", "extensions", "runner.ts");
    await mkdir(join(packageDir, "src", "extensibility", "extensions"), { recursive: true });
    await writeFile(runner, "export class ExtensionRunner {}\n");
    await writeFile(join(patchDir, "standby.patch"), patch);
    await mkdir(join(root, "patches", "pi-ai"), { recursive: true });
    await mkdir(join(root, "packages", "pi-ai"), { recursive: true });
    await writeFile(join(root, "packages", "pi-ai", "package.json"), JSON.stringify({ version: "19.8.14" }));

    const first = run(root);
    assert.equal(first.status, 0, first.stderr);
    const applied = await readFile(runner, "utf8");
    assert.match(applied, /codexStandby = true/);
    const beforeRepeat = digest(applied);

    const second = run(root);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(digest(await readFile(runner, "utf8")), beforeRepeat);

    await writeFile(join(patchDir, "incompatible.patch"), patch.replace("ExtensionRunner", "MissingRunner"));
    const incompatible = run(root);
    assert.notEqual(incompatible.status, 0);
    assert.match(incompatible.stderr, /overlay does not apply cleanly/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
