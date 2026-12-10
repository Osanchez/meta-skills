/**
 * window-files.mjs — every file a procedure WINDOW read or wrote, including the ones that only ever
 * appear inside a shell command string.
 *
 * WHY THIS EXISTS, measured on the live corpus (13 real successful sessions, the same set
 * `loadMotifCorpus` clusters from):
 *
 *  - `similarity()` in cluster-intent.mjs compares `writeDirs`, and `writeDirs` comes from
 *    `envelopeFromRuns`, which reads `r.targets` for EDIT/WRITE runs — i.e. `tool_input.file_path`
 *    on an Edit/Write/MultiEdit step and nothing else. That is **656 path references, 243
 *    distinct**, across the whole corpus.
 *  - The same corpus names **2,410 paths inside `tool_input.command` (675 distinct)** — 3.7× as
 *    many — and the facet cannot see one of them. `sed -n '1,80p'
 *    web-app/billing/billing_common.py` is the single most common way work in this workspace
 *    touches a file, and it is invisible to the metric that decides whether two windows are the
 *    same procedure. (Three counts of the same thing, kept apart rather than averaged: the brief
 *    this was written from measured 3,623 / 731; a permissive re-measure — every dotted token, no
 *    exclusions — gives 5,534 / 1,459; this module, refusing every ambiguous shape below, gives
 *    2,410 / 675. The three disagree on REFERENCES by 2.3× and on DISTINCT PATHS by barely 2×, so
 *    most of what precision drops is the same handful of non-paths repeated. The conclusion the
 *    module rests on — the command string holds several times what the tool inputs do — survives
 *    all three; the exact multiple does not, and is not quoted anywhere as if it did.)
 *  - Files merely READ are not captured at all, at any grain. Two windows that read the same four
 *    files and wrote to different leaves score zero against each other on write directories, which
 *    is the fragmentation `writeBuckets` was added to fix one level up and the same mistake the
 *    verification sink documents for test FILES.
 *
 * So this module is the input a file-overlap facet needs, and it is deliberately NOT that facet:
 * nothing here scores, thresholds or clusters anything.
 *
 * **Precision over recall, stated as a rule rather than a preference.** These lists feed a
 * similarity metric, where a path that was never touched is worse than a path that was missed — a
 * false path invents agreement between two windows, and there is no downstream check that can tell
 * an invented overlap from a real one. Every ambiguous shape below is therefore refused, and the
 * comment says which real command shape it costs.
 *
 * Read/write classification is the STEP's intent, never a guess from the command text
 * (`CHANGE_INTENTS` per intents.mjs). One consequence is worth stating rather than hiding: no Bash
 * verb maps to EDIT or WRITE, so a file written by `cat > x.py <<'EOF'` is recorded as a read. That
 * is the honest answer for a classifier that reads intents — the alternative is a second, disagreeing
 * idea of what counts as a write, which is exactly how `verificationSink` and `verbIntent` drifted
 * apart until they were made to share one list.
 */

import { splitTopLevel, commandVerbs } from './cluster-evidence.mjs';
import { shortPath } from './cluster-intent.mjs';
import { canonicalRepoName, isKnownRepo } from './session-facets.mjs';
import { CHANGE_INTENTS, stepIntent } from './intents.mjs';

/**
 * Extensions that make a token a file by inspection.
 *
 * The workspace's own languages plus the config formats its procedures actually edit. Closed list
 * on purpose: an open rule ("a dot near the end") admits `appserver.settings`, `example.com` and
 * every version string in a `pip install` line.
 */
const FILE_EXT = /\.(?:py|go|ts|tsx|vue|mjs|cjs|js|jsx|sql|ya?ml|json|md|sh|scss|css|toml|cfg|ini|txt)$/i;

/**
 * Trees that are not work product.
 *
 * Matched as whole path SEGMENTS, after `shortPath` has stripped the leading slash — so `/tmp/x.py`
 * and the scratchpad's `/tmp/claude-<uid>/…` both reduce to a leading `tmp` segment, while
 * `.github/instructions/*.md` survives (`.github` is not `.git`) and a file named `dist.py` is not
 * mistaken for the `dist` tree.
 */
const NOT_WORK_PRODUCT = /(?:^|\/)(?:tmp|var\/tmp|node_modules|dist|\.git)(?:\/|$)/;

/**
 * Tokens that are not a resolvable path.
 *
 * Variables, command substitution, globs and brace expansion all name something other than what
 * they read as. The colon is here for git pathspecs — `git show HEAD:.ai-shared/metaskills/lib`
 * offered `HEAD:.ai-shared/metaskills/lib`, which is a real path wearing a prefix, and inventing a
 * rule to strip revisions is more machinery than the handful of reads it recovers is worth.
 */
const UNRESOLVABLE = /[$`*?[\]{}:]/;

/** Programs whose first positional is a PATTERN and whose remaining positionals are paths. */
const PATTERN_THEN_PATHS = /^(?:grep|rg|ag|ack|fd)$/;
/** Programs whose positionals are all paths, directories included. */
const PATHS_ONLY = /^(?:ls|find|tree)$/;
/**
 * Programs whose arguments are EXPRESSIONS that read as paths.
 *
 * `sed -i s/foo/bar/ x.py` offers `s/foo/bar/` — slash-separated, trailing slash, every segment a
 * plausible directory name. Only an extension match is accepted for these, which still recovers the
 * file being edited and refuses the substitution.
 */
const EXPRESSION_PROGRAMS = /^(?:sed|awk|perl|tr)$/;

/** Wrappers that are never the program — the same list cluster-evidence.mjs unwraps for verbs. */
const PREFIX_PROGRAMS = /^(?:sudo|timeout|env|nohup|time|nice|stdbuf|command|xargs)$/;

/** `bash -lc '<inner>'` / `sh -c "<inner>"` — the paths are inside the quoted string, and in this
 *  workspace that string is how every containerised run is written. */
const SHELL_C = /(?:^|\s)(?:ba|z|k)?sh\s+-[a-z]*c\s+(['"])([\s\S]*?)\1/;

const leaf = (p) => p.slice(p.lastIndexOf('/') + 1);
const parentOf = (p) => p.split('/').slice(0, -1).join('/');

/**
 * A path this pipeline is willing to record: repo-relative, and somewhere work actually lands.
 *
 * The leading `./` and `~/` are stripped because the corpus writes the same file every way in the
 * same session — `node --test ./tests/setup-isolated-state.mjs`, `cat tests/setup-isolated-state.mjs`,
 * `~/.claude/skills/report-bug/SKILL.md` against the absolute form `shortPath` already folds. Two
 * spellings of one path is a false DISagreement between two windows that read it, which is the
 * failure this module exists to remove rather than reintroduce.
 */
function admissible(path) {
  const p = shortPath(String(path || '')).trim()
    .replace(/^~\//, '')
    // `shortPath` folds `/home/<user>/<path>` but leaves a BARE home directory as `home/<user>` —
    // `ls /home/<user>` put a developer's username in the path set. Same rule the evidence
    // cards already hold to: nothing here prints a home directory.
    .replace(/^(?:home|Users)\/[^/]+(?:\/|$)/, '')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/{2,}/g, '/');
  if (!p || p === '.' || p === '..' || p === '/') return null;
  if (NOT_WORK_PRODUCT.test(p)) return null;
  return p;
}

/**
 * Quote-aware tokens of one already-split segment.
 *
 * `quoted` rides along because it decides what a token is allowed to BE: a quoted token may be a
 * file (an extension is unambiguous) but never a bare directory, which is what keeps a quoted sed
 * expression out of the directory list. Redirect targets are dropped — `npm run ms:eval > eval.json`
 * generated `eval.json`, it did not read it, and recording it as a read is an invented overlap with
 * every other window that redirected to the same name.
 */
function tokenize(segment) {
  const out = [];
  let buf = ''; let quote = null; let quoted = false; let drop = false;
  const flush = () => {
    if (buf) { if (!drop) out.push({ text: buf, quoted }); drop = false; }
    buf = ''; quoted = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) { if (ch === quote) quote = null; else buf += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; quoted = true; continue; }
    if (ch === '>') { flush(); drop = true; continue; }
    if (/\s/.test(ch)) { flush(); continue; }
    buf += ch;
  }
  flush();
  return out;
}

/** The program a segment actually runs, with assignments, wrappers and a container exec's
 *  `<name>` unwrapped — the same shapes segmentVerb unwraps, for the same reason. */
function effectiveProgram(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i].text)) i += 1;
  let guard = 0;
  while (i < tokens.length && PREFIX_PROGRAMS.test(leaf(tokens[i].text)) && guard++ < 4) i += 1;
  const head = leaf(tokens[i]?.text || '');
  if (/^(?:docker|podman)$/.test(head) && /^(?:exec|run)$/.test(tokens[i + 1]?.text || '')) {
    let j = i + 2;
    while (j < tokens.length && tokens[j].text.startsWith('-')) j += 1;
    return { program: leaf(tokens[j + 1]?.text || ''), from: j + 1 };
  }
  return { program: head, from: i };
}

/**
 * The paths one already-split segment names.
 *
 * `depth` bounds the `bash -lc` recursion; a shell nested more than three deep is not a procedure
 * anybody is going to write a skill from.
 */
function pathsInSegment(segment, depth, files, dirs) {
  const shell = SHELL_C.exec(segment);
  if (shell && depth < 3) {
    pathsInSegment(segment.slice(0, shell.index), depth + 1, files, dirs);
    for (const inner of splitTopLevel(shell[2])) pathsInSegment(inner, depth + 1, files, dirs);
    return;
  }

  const tokens = tokenize(segment);
  const { program, from } = effectiveProgram(tokens);
  const expression = EXPRESSION_PROGRAMS.test(program);
  const pathArgs = PATHS_ONLY.test(program) || PATTERN_THEN_PATHS.test(program);
  // The pattern is the first positional of a grep-family command, and it is the token most likely
  // to look like a path (`grep -rn core/container web-app/`).
  let positional = PATTERN_THEN_PATHS.test(program) ? -1 : 0;

  for (let i = from + 1; i < tokens.length; i++) {
    let { text, quoted } = tokens[i];
    if (text.startsWith('-')) {
      // `--config=vite.config.js`: the value is a path, the flag is not.
      const eq = text.indexOf('=');
      if (eq < 0) continue;
      text = text.slice(eq + 1); quoted = true;
    } else {
      positional += 1;
      if (positional === 0) continue;
    }
    // Whitespace means the token came out of a quoted string that is prose or code, not a
    // path: `git commit -m "fix web-app/x.py"` ends in a real extension and names no file.
    if (!text || /\s/.test(text) || UNRESOLVABLE.test(text) || /:\/\//.test(text)) continue;

    if (FILE_EXT.test(text)) {
      const p = admissible(text);
      if (p) files.add(p);
      continue;
    }
    if (expression || quoted) continue;
    // A directory, and only where the token says so unambiguously: a trailing slash
    // (`pytest tests/worker/`) or a path-taking program (`grep -rn foo web-app/appmain`). A bare word
    // is refused — `find . -type f` would otherwise contribute `f`.
    const trailing = text.endsWith('/');
    const body = trailing ? text.slice(0, -1) : text;
    if (!body.includes('/')) continue;
    if (!trailing && !pathArgs) continue;
    // A DOT IN THE LEAF means this is a file whose extension is simply not on the list —
    // `state/runs.jsonl`, `lib/python3.11` — or the `..` of a relative walk. Filing either as a
    // directory puts a path in the wrong bucket, which is worse than dropping it: the read/write
    // dir sets are what a similarity facet compares, and a file among them agrees with nothing.
    // A LEADING dot is the opposite case and stays: `.ai-shared` and `.claude` are directories.
    if (/\./.test(leaf(body).slice(1))) continue;
    const p = admissible(body);
    if (p) dirs.add(p);
  }
}

/** Every path a shell one-liner names, split into files and directories. Exported for the same
 *  reason `commandVerbs` is: it is the piece a test can pin without building a session. */
export function pathsInCommand(command) {
  const files = new Set();
  const dirs = new Set();
  if (typeof command === 'string' && command.trim()) {
    for (const segment of splitTopLevel(command)) pathsInSegment(segment, 0, files, dirs);
  }
  return { files, dirs };
}

/**
 * Files a command REDIRECTS INTO — `> f`, `>> f`, `tee f`.
 *
 * Matched on the redirect operator rather than on the verb, so it holds for `cat > f <<'EOF'`,
 * `python3 - <<'PY' > f`, `printf ... > f` and `node x.mjs > f` alike. `2>` and `2>&1` are excluded:
 * a stderr redirect is diagnostics plumbing, not authorship, and `/dev/null` is not a file.
 */
export function redirectTargets(command) {
  const out = new Set();
  if (typeof command !== 'string' || !command) return out;
  for (const segment of splitTopLevel(command)) {
    const re = /(?<![0-9&])>{1,2}\s*([^\s;|&()<>'"`]+)|\btee\s+(?:-a\s+)?([^\s;|&()<>'"`]+)/g;
    let m;
    while ((m = re.exec(segment))) {
      const raw = m[1] || m[2];
      if (!raw || raw.startsWith('/dev/') || raw.startsWith('&')) continue;
      const p = admissible(raw);
      if (p && FILE_EXT.test(p)) out.add(p);
    }
  }
  return out;
}

/**
 * The files and directories one procedure window touched.
 *
 * @param motif    a `segmentSession` window — `startStep`/`endStep` index into `session.steps`
 * @param session  the captured session the window was cut from
 */
export function windowFiles(motif, session) {
  const steps = (session?.steps || []).slice(motif?.startStep ?? 0, (motif?.endStep ?? -1) + 1);
  const read = { files: new Set(), dirs: new Set() };
  const written = { files: new Set(), dirs: new Set() };

  for (const step of steps) {
    const typed = stepIntent(step, { commandVerbs });
    const sink = typed && CHANGE_INTENTS.has(typed.intent) ? written : read;

    // Tool inputs are unambiguous — no parsing, so a path without an extension is a real directory
    // (`Grep` takes one) rather than a token that might be one.
    const direct = step?.tool_input?.file_path ?? step?.tool_input?.path;
    if (typeof direct === 'string') {
      const p = admissible(direct);
      if (p) (FILE_EXT.test(p) ? sink.files : sink.dirs).add(p);
    }

    const command = step?.tool_input?.command;
    const found = pathsInCommand(command);

    // A SHELL REDIRECT IS A WRITE, whatever the step's intent says.
    //
    // `stepIntent` can never return EDIT/WRITE for a Bash step — `verbIntent` types by command
    // verb, and no verb means "created a file". So `cat > lib/motifs.mjs <<'EOF'` typed as a read,
    // and this module's own header said so rather than guessing. Measured afterwards on the live
    // corpus: **93 shell-redirect writes across 68 distinct files**, against 129 write references
    // and 100 distinct files from every other source combined. Nearly half the writing this corpus
    // does is a heredoc, and the files are real source — lib/motifs.mjs, lib/pre-author-gates.mjs.
    //
    // That is not a stylistic quibble: the repo a window CHANGED is derived from `writeFiles`, so
    // a heredoc-written file landing in `readFiles` means the window reads as having changed
    // nothing at all. This is a redirect TARGET, which is unambiguous in the text — not an
    // inference about what a verb meant.
    const redirected = redirectTargets(command);
    for (const f of redirected) {
      read.files.delete(f);
      written.files.add(f);
      const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : null;
      if (dir) { read.dirs.delete(dir); written.dirs.add(dir); }
    }

    for (const f of found.files) if (!redirected.has(f)) sink.files.add(f);
    for (const d of found.dirs) sink.dirs.add(d);
  }

  const finish = (bucket) => {
    const files = [...bucket.files].sort();
    for (const f of files) { const d = parentOf(f); if (d) bucket.dirs.add(d); }
    return { files, dirs: [...bucket.dirs].sort() };
  };
  const r = finish(read);
  const w = finish(written);
  // `readDirs`/`writeDirs` are the parent directories of the files PLUS the directories that were
  // named directly (`grep -rn foo web-app/appmain/`). A directory argument is not the parent of
  // anything this window read — nothing tells us which file under it matched — but it is real
  // evidence about the area the work touched, and dropping it would discard the shape of every
  // search-led window in the corpus.
  return { readFiles: r.files, writeFiles: w.files, readDirs: r.dirs, writeDirs: w.dirs };
}

/**
 * The repos a window CHANGED — derived from what it wrote, never from where the terminal was.
 *
 * `repoName` is `basename(cwd)`, and `deriveRepos` anchors on it, so the cwd view says a window
 * belongs to whichever directory the shell happened to sit in. Measured on the live corpus: the
 * changed-repo view and the cwd anchor DISAGREE on 63 of 119 windows, and web-app goes from 14
 * windows by cwd to 23 by what was actually edited. The live gate-passing cluster reads
 * `unknown-repo :: web-app/appmain/frontend` for exactly this reason.
 *
 * Three cases, and the third is the one that needs stating:
 *
 *  - the path names a known repo (`web-app/billing/x.py`) → that repo, canonicalised
 *    through `repos.yaml` so aliases collapse
 *  - the path is scratch, config or a bare filename (`/tmp/spec.md`, `$SC/out.txt`, `t.mjs`) → NO
 *    repo. Writing a spec to /tmp is the review procedure's signature and it is not a repo, and a
 *    naive first-segment rule mints `tmp`, `lib`, `tests` and `f.mjs` as repo names.
 *  - the path is RELATIVE (`lib/motifs.mjs`) → the session's repo. This is the one legitimate use
 *    of cwd: a relative path is by definition relative to it, so here the cwd is not a guess about
 *    the work, it is the missing prefix.
 *
 * An empty set is a real answer, not a gap: 40 of 119 windows changed nothing at all, and two
 * windows that both changed nothing must not read as agreeing about a repo.
 */
export function changedRepos(motif, session, precomputed = null) {
  // `precomputed` lets a caller that ALREADY has the window's files skip a second parse of every
  // command string in the span. Measured by the caller in motifs.mjs: of 405 ms added to a
  // full-corpus segmentation, 106 ms was this function re-deriving files the caller had just
  // computed — a quarter of the cost, spent twice for the same answer.
  const { writeFiles } = precomputed ?? windowFiles(motif, session);
  const sessionRepo = session?.repoName ? canonicalRepoName(session.repoName) : null;
  const out = new Set();
  for (const f of writeFiles) {
    const head = String(f).split('/')[0];
    // A bare filename, a shell variable, or a dotfile directory is not a repo.
    if (!head || head === f || head.startsWith('$') || head.startsWith('.') || SCRATCH_HEAD.test(head)) {
      continue;
    }
    // `isKnownRepo`, not "did canonicalRepoName change the string" — that returns its argument
    // unchanged BOTH when the argument is already a canonical name and when nothing matched, so
    // branching on it filed every `web-app/...` path under the session's repo instead.
    if (isKnownRepo(head)) out.add(canonicalRepoName(head));
    else if (sessionRepo) out.add(sessionRepo);
  }
  return [...out].sort();
}

/** Directory heads that are never a repo. */
const SCRATCH_HEAD = /^(?:tmp|var|home|Users|root|opt|usr|etc|node_modules|dist|build|coverage)$/i;

/**
 * Which SKILLS the window invoked.
 *
 * The strongest per-window statement of intent in the whole capture, and until now read by nothing:
 * a `Skill` step names the procedure explicitly, in the author's own words, instead of leaving it to
 * be inferred from file paths and shell verbs. Two windows that both invoked `jira-review-ticket`
 * are not similar — they are the same procedure, by declaration.
 *
 * It is SPARSE and must be treated as such. Measured on the live corpus: 23 Skill calls, of which
 * 16 are one skill inside excluded Tier-3 eval runs. After the provenance filter, **4 of 152
 * windows** carry one and exactly **1** cross-session pair shares a skill. That is why this feeds
 * the discrete identity rule and NOT the weighted score — a facet firing on 1 pair in 9,846 would
 * be renormalised into irrelevance, while an identity clause is allowed to fire rarely and decide.
 */
export function windowSkills(motif, session) {
  const steps = (session?.steps || []).slice(motif?.startStep ?? 0, (motif?.endStep ?? -1) + 1);
  const found = new Set();
  for (const step of steps) {
    if ((step?.tool_name ?? step?.toolName) !== 'Skill') continue;
    const name = step?.tool_input?.skill;
    if (typeof name === 'string' && name.trim()) found.add(name.trim());
  }
  return [...found].sort();
}
