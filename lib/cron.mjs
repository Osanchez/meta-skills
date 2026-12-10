/**
 * cron.mjs — a stateless "does this expression match right now" matcher, used tick-and-match
 * style (check once a minute, don't compute a next-run time). Simpler than next-run computation
 * and self-correcting after a sleep/suspend — a missed tick just means the next tick catches it.
 *
 * Supports standard 5-field cron (minute hour day month weekday) with wildcards, exact values,
 * N-M ranges, step values (an asterisk or range followed by a slash and a number), and comma
 * lists — enough for the fixed job set this pipeline runs. Also accepts interval shorthand
 * ("15m", "1h", "30s") for jobs that care about elapsed time more than wall-clock alignment.
 */

function parseField(field, min, max) {
  if (field === '*') return null; // null = "matches anything"
  const values = new Set();
  for (const part of field.split(',')) {
    const step = part.match(/^(\*|\d+)(?:-(\d+))?\/(\d+)$/);
    if (step) {
      const start = step[1] === '*' ? min : Number(step[1]);
      const end = step[2] ? Number(step[2]) : max;
      for (let v = start; v <= end; v += Number(step[3])) values.add(v);
      continue;
    }
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      for (let v = Number(range[1]); v <= Number(range[2]); v++) values.add(v);
      continue;
    }
    if (!/^\d+$/.test(part)) throw new Error(`invalid cron field segment: "${part}"`);
    values.add(Number(part));
  }
  return values;
}

export function parseCronExpression(expr) {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`invalid cron expression (need 5 fields): "${expr}"`);
  const [minute, hour, day, month, weekday] = parts;
  return {
    minute: parseField(minute, 0, 59),
    hour: parseField(hour, 0, 23),
    day: parseField(day, 1, 31),
    month: parseField(month, 1, 12),
    weekday: parseField(weekday, 0, 6),
  };
}

function fieldMatches(set, value) {
  return set === null || set.has(value);
}

export function cronMatches(expr, date = new Date()) {
  const f = parseCronExpression(expr);
  return fieldMatches(f.minute, date.getMinutes())
    && fieldMatches(f.hour, date.getHours())
    && fieldMatches(f.day, date.getDate())
    && fieldMatches(f.month, date.getMonth() + 1)
    && fieldMatches(f.weekday, date.getDay());
}

const INTERVAL_RE = /^(\d+)(s|m|h)$/;

export function isIntervalExpr(expr) {
  return INTERVAL_RE.test(expr.trim());
}

export function intervalMs(expr) {
  const m = expr.trim().match(INTERVAL_RE);
  if (!m) throw new Error(`not an interval expression: "${expr}"`);
  const unitMs = { s: 1000, m: 60_000, h: 3_600_000 };
  return Number(m[1]) * unitMs[m[2]];
}

/** True if `expr` (cron or interval) is due to run, given when it last ran (null = never). */
export function isDue(expr, lastRunAt, now = new Date()) {
  if (isIntervalExpr(expr)) {
    if (!lastRunAt) return true;
    return now.getTime() - new Date(lastRunAt).getTime() >= intervalMs(expr);
  }
  return cronMatches(expr, now);
}
