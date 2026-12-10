/**
 * safe-path.mjs — resolve a caller-supplied relative path inside a fixed root, or refuse.
 *
 * Every endpoint that reads a file named by the client needs this. `join(base, userPath)` is not
 * enough: join() NORMALISES, so `../../../../etc/passwd` resolves cleanly out of the root and the
 * read succeeds. Verified against the candidate file endpoint, which had exactly that shape.
 *
 * The repo standard (CLAUDE.md) is explicit: resolve to absolute and validate containment.
 */

import { resolve, sep } from 'node:path';

/**
 * @returns absolute path inside `root`, or null when the input escapes, is absolute, or is empty.
 * Callers should treat null as 400/404 — never fall back to the unchecked join.
 */
export function resolveWithin(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return null;
  // An absolute input must never be honoured: resolve() would discard the root entirely.
  if (relativePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relativePath)) return null;
  // A NUL byte can truncate the path at the syscall boundary in some runtimes.
  if (relativePath.includes('\0')) return null;

  const rootAbs = resolve(root);
  const target = resolve(rootAbs, relativePath);
  // Prefix-match on the separator so `/a/bcd` is not accepted as being inside `/a/b`.
  if (target !== rootAbs && !target.startsWith(rootAbs + sep)) return null;
  return target;
}
