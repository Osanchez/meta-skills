/**
 * probeFrontmatter.js — read and set a probe's `targets:` line in its raw text.
 *
 * The probe FILE stays the single source of truth: the editor's target-skill picker rewrites this
 * one frontmatter line rather than holding a second copy that could disagree with what is saved.
 * Plain JS (no JSX) so the node test suite can import it.
 */

const FM = /^---\r?\n([\s\S]*?)\r?\n---/;

/** The skill names in `targets: [a, b]` (or `targets: a`), or [] when absent. */
export function readTargets(content) {
  const fm = String(content ?? '').match(FM)?.[1] ?? '';
  const line = fm.split('\n').find((l) => /^targets:/.test(l));
  if (!line) return [];
  const raw = line.replace(/^targets:\s*/, '').trim();
  const inner = raw.startsWith('[') ? raw.slice(1, raw.lastIndexOf(']')) : raw;
  return inner.split(',').map((t) => t.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

/** `content` with its `targets:` line set to `targets` — replaced, inserted after `kind:`/`repos:`,
 *  or removed when the list is empty. Content with no frontmatter is returned unchanged. */
export function writeTargets(content, targets) {
  const text = String(content ?? '');
  const m = text.match(FM);
  if (!m) return text;
  const lines = m[1].split('\n').filter((l) => !/^targets:/.test(l));
  if (targets.length) {
    const line = `targets: [${[...new Set(targets)].join(', ')}]`;
    const after = Math.max(lines.findIndex((l) => /^kind:/.test(l)), lines.findIndex((l) => /^repos:/.test(l)));
    lines.splice(after >= 0 ? after + 1 : lines.length, 0, line);
  }
  return text.replace(FM, `---\n${lines.join('\n')}\n---`);
}
