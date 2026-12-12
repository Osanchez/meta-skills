/**
 * ro-tool-host.mjs — the read-only tool host (spec U6, Option C).
 *
 * A small process that runs `createTools({readOnly: true, ...})` and serves tool calls as JSON lines.
 * In uid sandbox mode the parent (lib/explore.mjs makeExecutor) starts it as uid 2000 through
 * sandbox.spawnArgv, so Read/Glob/Grep/GitLog can only reach what that uid can read; file tools never
 * run in the server process there.
 *
 * Protocol (one JSON object per line, UTF-8):
 *   argv[2]            JSON config: {roots:[abs], deny:[glob], appDirs?:[abs], gitLog?:boolean}
 *   host -> parent     {"type":"ready","definitions":[...]}            once, on start
 *                      {"type":"error","error":"..."}                  fatal start problem, then exit 1
 *   parent -> host     {"id":<any>,"call":{"name":..., "input":{...}}}
 *   host -> parent     {"id":<same>,"result":{"content":"...","isError":false}}
 * The host redacts results (createTools default); the parent redacts them again.
 *
 * This module also exports the GitLog tool (createGitLogTool), which the in-process dev executor uses
 * too, so both modes share one hardened argv.
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { createSandbox } from './sandbox.mjs';
import { createTools } from './tools.mjs';

export const GITLOG_MAX_COUNT = 30;
export const GITLOG_DEFAULT_COUNT = 20;
export const GITLOG_OUTPUT_CAP = 20 * 1024;
export const GITLOG_TIMEOUT_MS = 20_000;

export const GITLOG_DEFINITION = {
  name: 'GitLog',
  description: `Show recent commit history (hash, date, subject) of one repository, optionally for one path. Read-only. repo: absolute path of a listed repository (default: the first). path: optional file or directory inside it. n: number of commits (default ${GITLOG_DEFAULT_COUNT}, at most ${GITLOG_MAX_COUNT}).`,
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Absolute path of a listed repository (default: the first one).' },
      path: { type: 'string', description: 'File or directory inside the repository, relative to its root.' },
      n: { type: 'integer', description: `Number of commits, 1 to ${GITLOG_MAX_COUNT}.` },
    },
    required: [],
    additionalProperties: false,
  },
};

/**
 * The fixed argv of one `git log`. Repo-controlled config can run commands through fsmonitor, hooks,
 * pagers, textconv and external diff, so each is switched off on the command line (which outranks repo
 * config). `safe.directory=*` is needed because uid 2000 does not own the checkout. Only `log`.
 * @returns {string[]} the arguments after `git`
 */
export function buildGitLogArgv({ root, count = GITLOG_DEFAULT_COUNT, path = null }) {
  const n = Math.min(Math.max(Math.trunc(Number(count)) || GITLOG_DEFAULT_COUNT, 1), GITLOG_MAX_COUNT);
  return [
    '-c', 'core.fsmonitor=',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.pager=cat',
    '-c', 'safe.directory=*',
    '-c', 'log.showSignature=false',
    '--no-pager',
    '--literal-pathspecs',
    '-C', root,
    'log',
    '--no-ext-diff', '--no-textconv', '--no-color', '--no-show-signature',
    '--date=short', '--format=%h %ad %s',
    '-n', String(n),
    '--',
    ...(path ? [path] : []),
  ];
}

/** The env additions for git: no system config, no global config, empty HOME, no prompts or lock writes. */
export function gitLogEnv(home) {
  return {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: home, XDG_CONFIG_HOME: home,
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat',
  };
}

const safeReal = (p) => { try { return realpathSync(p); } catch { return null; } };
const inside = (root, p) => { const rel = relative(root, p); return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)); };

/**
 * The GitLog tool for createTools({extraTools}). Paths are confined to a root: `repo` must be one of
 * `roots`, `path` must stay inside it lexically and by real path.
 * @param {{roots: string[], runArgv: Function, gitBin?: string}} o  runArgv = sandbox.runArgv
 * @returns {{definition: object, handler: Function, dispose: Function}}
 */
export function createGitLogTool({ roots, runArgv, gitBin = 'git' }) {
  const rootList = roots.map((r) => resolve(r));
  const home = mkdtempSync(join(tmpdir(), 'ms-gitlog-home-'));
  const fail = (content) => ({ content, isError: true });
  return {
    definition: GITLOG_DEFINITION,
    dispose() { try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } },
    async handler({ repo, path, n } = {}) {
      let root = rootList[0];
      if (repo !== undefined) {
        const want = resolve(String(repo));
        root = rootList.find((r) => r === want || safeReal(r) === (safeReal(want) ?? want));
        if (!root) return fail(`Repository "${repo}" is not one of the listed repositories.`);
      }
      let pathArg = null;
      if (path !== undefined && path !== '') {
        if (String(path).includes('\0')) return fail('Invalid path.');
        const abs = resolve(root, String(path));
        if (!inside(root, abs)) return fail(`Path "${path}" is outside the repository.`);
        const real = safeReal(abs);
        const realRoot = safeReal(root);
        if (real && realRoot && !inside(realRoot, real)) return fail(`Path "${path}" is outside the repository.`);
        pathArg = relative(root, abs) || null;
      }
      const argv = buildGitLogArgv({ root, count: n, path: pathArg });
      const r = await runArgv(gitBin, argv, { cwd: root, timeoutMs: GITLOG_TIMEOUT_MS, outputCap: GITLOG_OUTPUT_CAP, env: gitLogEnv(home) });
      if (r.sandboxError) return fail(r.output);
      if (r.timedOut) return fail(`${r.output}\n[git log timed out]`);
      if (r.exitCode !== 0) return fail(r.output.trim() || `git log failed (exit ${r.exitCode}).`);
      return { content: r.output.trim() || '(no commits)', isError: false };
    },
  };
}

/**
 * The tools a read-only exploration gets: Read/Glob/Grep plus GitLog (unless gitLog === false), over
 * `roots`. Shared by the host process and the in-process dev executor.
 * @param {{roots:string[], deny?:string[], appDirs?:string[], gitLog?:boolean, sandbox?:object, transformResult?:Function}} o
 * @returns {{definitions:object[], execute:Function, dispose:Function}}
 */
export function createReadOnlyTools({ roots, deny = [], appDirs, gitLog = true, sandbox = null, transformResult } = {}) {
  const sb = sandbox ?? createSandbox({ config: {}, cwd: roots[0] });
  const git = gitLog ? createGitLogTool({ roots, runArgv: sb.runArgv }) : null;
  const tools = createTools({
    readOnly: true, roRoots: roots, deny, ...(appDirs ? { appDirs } : {}), ...(transformResult ? { transformResult } : {}),
    extraTools: git ? [git] : [],
  });
  return { definitions: tools.definitions, execute: (call) => tools.execute(call), dispose: () => git?.dispose() };
}

// ---------------------------------------------------------------------------------------------
// The host process.

function main() {
  const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  let cfg;
  let tools;
  try {
    cfg = JSON.parse(process.argv[2] ?? '{}');
    if (!Array.isArray(cfg.roots) || !cfg.roots.length) throw new Error('no roots');
    tools = createReadOnlyTools({ roots: cfg.roots, deny: cfg.deny ?? [], appDirs: cfg.appDirs, gitLog: cfg.gitLog !== false });
  } catch (e) {
    out({ type: 'error', error: String(e?.message ?? e).slice(0, 300) });
    process.exit(1);
  }
  out({ type: 'ready', definitions: tools.definitions });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    let req;
    try { req = JSON.parse(line); } catch { return out({ id: null, result: { content: 'Bad request.', isError: true } }); }
    let result;
    try { result = await tools.execute(req?.call ?? {}); } catch (e) { result = { content: `Tool host error: ${e?.message ?? e}`, isError: true }; }
    out({ id: req?.id ?? null, result: { content: String(result?.content ?? ''), isError: Boolean(result?.isError) } });
  });
  rl.on('close', () => { tools.dispose(); process.exit(0); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
