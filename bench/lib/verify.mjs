/**
 * verify.mjs — run a test's `verify` commands: does the answer WORK, not just look right.
 *
 * Every other check in score.mjs is a regex over a diff, which proves the shape of an answer and
 * nothing about its behaviour — a `slugify` that returns the wrong slug passes every one of them.
 * A verify entry runs a real command in the working tree after the agent has finished and passes
 * on exit code 0.
 *
 * No shell, and only the executables in VERIFY_ALLOWED: probe files can be written from the web
 * UI and calibration executes them, so this must not become a way to run arbitrary commands.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { splitCommand, VERIFY_ALLOWED } from './test-spec.mjs';

const MAX_OUTPUT = 2000;

/** Run every verify entry of `spec` against `dirs` ({repo: path}). Returns one row per entry. */
export function runVerify(spec, dirs, { timeoutMs = 60_000 } = {}) {
  return (spec.expect.verify ?? []).map((v) => {
    const repo = v.repo ?? spec.repos[0];
    const cwd = dirs[repo];
    const argv = splitCommand(v.run);
    if (!cwd || !existsSync(cwd)) return { name: v.name, pass: false, exitCode: null, output: `no working tree for repo "${repo}"` };
    if (!VERIFY_ALLOWED.includes(argv[0])) return { name: v.name, pass: false, exitCode: null, output: `"${argv[0]}" is not an allowed verify command` };
    try {
      const out = execFileSync(argv[0], argv.slice(1), {
        cwd, timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        // No bytecode caches or module downloads left behind in the tree being scored.
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', GOTOOLCHAIN: 'local' },
      });
      return { name: v.name, pass: true, exitCode: 0, output: String(out).slice(0, MAX_OUTPUT) };
    } catch (e) {
      const output = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() || e.message;
      return { name: v.name, pass: false, exitCode: e.status ?? null, output: output.slice(0, MAX_OUTPUT) };
    }
  });
}

/**
 * Write a fixture's WHOLE-FILE answers to temp dirs and run `verify` there — how calibration proves
 * a verify check passes a known-good answer and fails a known-bad one. A fixture expressed as a
 * diff cannot be materialized (there is no base tree), and says so rather than passing.
 */
export function verifyFixture(spec, trees) {
  if (!(spec.expect.verify ?? []).length) return null;
  const roots = [];
  try {
    const dirs = {};
    for (const repo of spec.repos) {
      const t = trees?.[repo];
      if (t && t.touched.length && !Object.keys(t.files ?? {}).length) {
        return spec.expect.verify.map((v) => ({ name: v.name, pass: false, exitCode: null,
          output: 'this fixture is a diff — only whole-file fixtures can be executed for verify' }));
      }
      const root = mkdtempSync(join(tmpdir(), 'probe-verify-'));
      roots.push(root);
      for (const [p, text] of Object.entries(t?.files ?? {})) {
        const abs = resolve(root, p);
        if (!abs.startsWith(root + sep)) throw new Error(`fixture path escapes the tree: ${p}`);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text);
      }
      dirs[repo] = root;
    }
    return runVerify(spec, dirs, { timeoutMs: 30_000 });
  } finally {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  }
}
