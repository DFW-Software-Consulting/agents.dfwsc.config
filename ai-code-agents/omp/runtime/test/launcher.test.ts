import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the real omp-src launcher in a throwaway runtime tree whose "bun" binaries are stubs.
let root: string;
let pathBin: string;

const stubBun = (path: string, version: string) => {
  writeFileSync(path, `#!/usr/bin/env bash\n[[ "\${1:-}" == --version ]] && { echo ${version}; exit 0; }\necho "ran-bun-${version}"\n`);
  chmodSync(path, 0o755);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omp-launcher-"));
  pathBin = join(root, "pathbin");
  mkdirSync(pathBin);
  mkdirSync(join(root, "packages/coding-agent/src"), { recursive: true });
  writeFileSync(join(root, "packages/coding-agent/src/cli.ts"), "");
  mkdirSync(join(root, "node_modules/@oh-my-pi"), { recursive: true });
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
  symlinkSync("../../packages/coding-agent", join(root, "node_modules/@oh-my-pi/pi-coding-agent"));
  copyFileSync(join(import.meta.dir, "../omp-src"), join(root, "omp-src"));
  chmodSync(join(root, "omp-src"), 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const launch = () => {
  const proc = Bun.spawnSync([join(root, "omp-src")], {
    env: { PATH: `${pathBin}:/usr/bin:/bin`, HOME: root },
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
};

test("prefers the pinned node_modules/.bin/bun over an older system bun", () => {
  stubBun(join(root, "node_modules/.bin/bun"), "1.4.4");
  stubBun(join(pathBin, "bun"), "1.3.14");
  const result = launch();
  expect(result.code).toBe(0);
  expect(result.out).toContain("ran-bun-1.4.4");
});

test("rejects an old system bun when the pinned bun is missing", () => {
  stubBun(join(pathBin, "bun"), "1.3.14");
  const result = launch();
  expect(result.code).toBe(127);
  expect(result.err).toContain("found 1.3.14");
});

test("falls back to a new-enough system bun when the pinned bun is missing", () => {
  stubBun(join(pathBin, "bun"), "1.5.0");
  const result = launch();
  expect(result.code).toBe(0);
  expect(result.out).toContain("ran-bun-1.5.0");
});

// --ignore-scripts installs leave node_modules/.bin/bun as a placeholder that exits 1.
const placeholderBun = (path: string) => {
  writeFileSync(path, `#!/usr/bin/env sh\necho "postinstall script was not run" >&2\nexit 1\n`);
  chmodSync(path, 0o755);
};
const ovenBun = (version: string) => {
  const dir = join(root, "node_modules/@oven/bun-linux-x64/bin");
  mkdirSync(dir, { recursive: true });
  stubBun(join(dir, "bun"), version);
};

test("selects the @oven binary when .bin/bun is an --ignore-scripts placeholder", () => {
  placeholderBun(join(root, "node_modules/.bin/bun"));
  ovenBun("1.4.4");
  stubBun(join(pathBin, "bun"), "1.3.14");
  const result = launch();
  expect(result.code).toBe(0);
  expect(result.out).toContain("ran-bun-1.4.4");
});

test("selects .bin/bun when the @oven bin directory is empty", () => {
  mkdirSync(join(root, "node_modules/@oven/bun-linux-x64/bin"), { recursive: true });
  stubBun(join(root, "node_modules/.bin/bun"), "1.4.4");
  stubBun(join(pathBin, "bun"), "1.3.14");
  const result = launch();
  expect(result.code).toBe(0);
  expect(result.out).toContain("ran-bun-1.4.4");
});

test("fails clearly when the only candidates are a placeholder and an old system bun", () => {
  placeholderBun(join(root, "node_modules/.bin/bun"));
  stubBun(join(pathBin, "bun"), "1.3.14");
  const result = launch();
  expect(result.code).toBe(127);
  expect(result.err).toContain("Bun >=1.4.4 is required");
  expect(result.err).toContain("found 1.3.14");
  expect(result.err).toContain(join(root, "node_modules/.bin/bun"));
});

test("falls back to a new-enough system bun when .bin/bun is a placeholder", () => {
  placeholderBun(join(root, "node_modules/.bin/bun"));
  stubBun(join(pathBin, "bun"), "1.5.0");
  const result = launch();
  expect(result.code).toBe(0);
  expect(result.out).toContain("ran-bun-1.5.0");
});
