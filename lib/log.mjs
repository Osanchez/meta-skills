/**
 * log.mjs — the application log.
 *
 * What already existed, and why this is not a duplicate of it: the pipeline keeps six DOMAIN logs
 * (`audit.jsonl` for automated actions, `runs.jsonl` + `runs/<id>.log` per job, `llm-usage.jsonl`,
 * `skill-evals.jsonl`, `library-evals.jsonl`, `dropped.jsonl`). Each answers a question about the
 * pipeline. None answers a question about the PROGRAM: a request 500'd, the server restarted, a
 * gateway call came back truncated, a hook could not be installed. That went to `console.error` and
 * from there to journald if — and only if — the process happened to be running under systemd. Run it
 * any other way and the diagnostic was gone.
 *
 * Design constraints, each of which is a way this could otherwise go wrong:
 *
 *   - Logging must never break the caller. Every write is wrapped; a failed log is dropped, not
 *     thrown. A logger that can crash the request it was describing is worse than no logger.
 *   - It must not grow without bound. State lives on a developer's laptop, and a log that fills a
 *     disk is an outage this tool caused. Size-based rotation, bounded file count.
 *   - It must not become a place secrets leak. Detail objects are scrubbed through the same
 *     credential rules the capture layer uses, so a token in an error message or a URL is masked
 *     before it reaches disk. The rules are shared on purpose — a second, weaker copy here would be
 *     a hole that looks like a wall.
 *   - It must stay legible in journald. The console mirror is kept, so `journalctl --user -u
 *     metaskills` keeps working exactly as it does today; the file is an addition, not a move.
 */

import { appendFileSync, statSync, renameSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { STATE_DIR } from './paths.mjs';
import { redactText } from './redact.mjs';
import { CREDENTIAL_RULES } from './redact-rules.mjs';

export const APP_LOG_PATH = join(STATE_DIR, 'app.jsonl');

/** Numeric so a minimum level is a comparison, not a lookup table at every call site. */
export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const DEFAULTS = {
  level: 'info',
  // 5 MB per file, 3 rotations kept — about 20k events, which is weeks of a developer's usage and
  // still small enough to open in an editor.
  maxBytes: 5 * 1024 * 1024,
  keep: 3,
  console: true,
};

let settings = { ...DEFAULTS };

/**
 * Apply configuration. Called once at startup; safe to call again (tests do).
 * `METASKILLS_LOG_LEVEL` wins over config, so a noisy debug session needs no file edit.
 */
export function configureLogging(config = {}) {
  const fromConfig = config.logging ?? {};
  settings = { ...DEFAULTS, ...fromConfig };
  const env = process.env.METASKILLS_LOG_LEVEL;
  if (env && env in LEVELS) settings.level = env;
  return settings;
}

export function loggingSettings() {
  return { ...settings };
}

/**
 * Mask credential-shaped values anywhere in the detail object before it is written.
 *
 * Applied to the SERIALISED form rather than key-by-key: a token does not only appear under a key
 * called "token" — it turns up inside an error message, a URL, a command line. Scrubbing the whole
 * line is the only version that catches those.
 */
export function scrub(value) {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return value;
    // Every CREDENTIAL_RULES replacement is a literal `[REDACTED:*]` — no quotes, no backslashes —
    // so substituting inside the serialised form cannot produce invalid JSON. That is a property of
    // the rules, not an assumption: if a rule ever gains a replacement containing a quote, the
    // JSON.parse below throws and the catch records `unserializable` rather than leaking the
    // original.
    const { text } = redactText(json, CREDENTIAL_RULES);
    return JSON.parse(text);
  } catch {
    // Unserialisable (a cycle, a BigInt) or unparseable after scrubbing: record that it existed
    // rather than dropping the event or, worse, writing the unscrubbed original.
    return { unserializable: true };
  }
}

/** An Error is not JSON-serialisable — without this every caught error logs as `{}`. */
function normalize(detail) {
  if (detail instanceof Error) return { error: detail.message, stack: detail.stack };
  if (!detail || typeof detail !== 'object') return detail === undefined ? {} : { value: detail };
  const out = {};
  for (const [k, v] of Object.entries(detail)) {
    out[k] = v instanceof Error ? { error: v.message, stack: v.stack } : v;
  }
  return out;
}

function rotateIfNeeded(path) {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    return; // no file yet
  }
  if (size < settings.maxBytes) return;
  // Drop the oldest, then shift each file up one. Doing it oldest-first is what keeps `keep` a hard
  // ceiling rather than an ever-growing tail of .1 .2 .3 ...
  const oldest = `${path}.${settings.keep}`;
  if (existsSync(oldest)) rmSync(oldest, { force: true });
  for (let i = settings.keep - 1; i >= 1; i--) {
    const from = `${path}.${i}`;
    if (existsSync(from)) renameSync(from, `${path}.${i + 1}`);
  }
  renameSync(path, `${path}.1`);
}

/**
 * Write one event. `event` is a short stable slug (`http.error`, `job.failed`) so the log can be
 * grepped by kind; `detail` is arbitrary structured context.
 */
export function log(level, event, detail = {}) {
  try {
    if ((LEVELS[level] ?? 0) < (LEVELS[settings.level] ?? LEVELS.info)) return;
    const record = { ts: new Date().toISOString(), level, event, ...scrub(normalize(detail)) };
    const line = `${JSON.stringify(record)}\n`;

    if (settings.console !== false) {
      const rendered = `[${record.ts}] ${level.toUpperCase()} ${event}`;
      const extra = Object.keys(record).length > 3 ? ` ${JSON.stringify(scrub(normalize(detail)))}` : '';
      if (LEVELS[level] >= LEVELS.warn) console.error(rendered + extra);
      else console.log(rendered + extra);
    }

    mkdirSync(dirname(APP_LOG_PATH), { recursive: true });
    rotateIfNeeded(APP_LOG_PATH);
    appendFileSync(APP_LOG_PATH, line, { mode: 0o600 });
  } catch {
    // A logger that throws takes down the thing it was describing. Never.
  }
}

export const logger = {
  debug: (event, detail) => log('debug', event, detail),
  info: (event, detail) => log('info', event, detail),
  warn: (event, detail) => log('warn', event, detail),
  error: (event, detail) => log('error', event, detail),
};
