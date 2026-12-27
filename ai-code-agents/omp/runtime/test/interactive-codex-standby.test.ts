import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

const runtime = join(import.meta.dir, "..");
const launcher = join(runtime, "omp-src");
const extension = join(runtime, "../extensions/codex-standby/index.ts");
// The child OMP is a separate Bun process; it must load the same network guard as the test runner.
const guard = join(runtime, "test/network-guard.mjs");

/**
 * Drives the real source launcher with a Python stdlib PTY. `script -qfec` leaves
 * stdin as a pipe, so the old harness only echoed commands before omp was ready.
 */
function runTui(home: string, agentDir: string): Promise<{ code: number | null; output: string }> {
  const driver = String.raw`
import os, pty, select, sys, time
launcher, cwd, extension, home = sys.argv[1:]
env = os.environ.copy()
env.update(HOME=home, XDG_CONFIG_HOME=os.path.join(home, ".config"), OMP_SKIP_SETUP="1", OMP_STANDBY_TUI="1", OPENAI_API_KEY="dummy")
pid, master = pty.fork()
if pid == 0:
    os.environ.update(env)
    os.chdir(cwd)
    os.execv(launcher, [launcher, "--cwd", cwd, "--extension", extension, "--no-session"])
output = bytearray()
deadline = time.monotonic() + 18
commands = [(b"/codex-standby on\r", b"Codex Standby: on", 1), (b"/codex-standby status\r", b"Codex Standby: on", 2), (b"/codex-standby off\r", b"Codex Standby: off", 1)]
index = 0
waiting = False
prompt_seen = False
while time.monotonic() < deadline:
    readable, _, _ = select.select([master], [], [], 0.1)
    if readable:
        try:
            chunk = os.read(master, 65536)
        except OSError:
            break
        if not chunk:
            break
        output.extend(chunk)
    text = bytes(output)
    if b"\xcf\x80 >" in text:
        prompt_seen = True
    if index < len(commands):
        command, marker, count = commands[index]
        if waiting and text.count(marker) >= count:
            index += 1
            waiting = False
        if index < len(commands) and not waiting and (index > 0 or prompt_seen):
            os.write(master, commands[index][0])
            waiting = True
    if index == len(commands) and b"Codex Standby: off" in text:
        os.write(master, b"/exit\r")
        break
try:
    os.waitpid(pid, 0)
except ChildProcessError:
    pass
sys.stdout.buffer.write(output)
sys.stdout.flush()
sys.exit(0 if index == len(commands) and bytes(output).count(b"Codex Standby: on") >= 2 and b"Codex Standby: off" in output else 1)
`;
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", driver, launcher, agentDir, extension, home], { cwd: runtime, env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), OMP_SKIP_SETUP: "1", OMP_STANDBY_TUI: "1", OPENAI_API_KEY: "dummy", BUN_OPTIONS: `--preload ${guard}` } });
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { output += String(chunk); });
    child.on("error", reject);
    child.on("close", code => resolve({ code, output }));
  });
}

test("real OMP TUI accepts codex-standby on/status/off in an isolated HOME", { timeout: 25_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-standby-tui-"));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(agentDir, { recursive: true })]);
  try {
    const result = await runTui(home, agentDir);
    assert.match(result.output, /Codex Standby: on/);
    assert.match(result.output, /Codex Standby: off/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
