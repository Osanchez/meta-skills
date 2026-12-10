/**
 * ticket-key.mjs — what counts as an issue-tracker ticket key (`PROJ-1234`) in prompts, commits and
 * commands. Clustering normalises keys out of prompt terms, and the blob guard uses a shared key as
 * evidence two sessions were one piece of work, so both need the same answer.
 *
 * METASKILLS_TICKET_PROJECTS (comma list, e.g. "PROJ,OPS") restricts matching to those projects.
 * Unset, any Jira-shaped key matches: 2-10 letters/digits starting with a letter, a dash, and a
 * number of at least two digits, minus the common technical names that share that shape.
 */

const NOT_TICKETS = ['UTF', 'SHA', 'ISO', 'AES', 'RFC', 'TLS', 'SSL', 'HTTP', 'IPV', 'CRC', 'PEP', 'RSA', 'GPT', 'ES', 'MD', 'CVE', 'PR', 'NODE', 'PY', 'ECMA', 'X'];

const projects = String(process.env.METASKILLS_TICKET_PROJECTS || '')
  .split(',').map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z][A-Z0-9]{0,9}$/.test(s));

export const TICKET_KEY_SOURCE = projects.length
  ? `(?:${projects.join('|')})-\\d{1,6}`
  : `(?!(?:${NOT_TICKETS.join('|')})-)[A-Z][A-Z0-9]{1,9}-\\d{2,6}`;

/** A fresh regex each call: a shared /g regex carries lastIndex between callers. */
export const ticketKeyRe = (flags = 'g') => new RegExp(`\\b${TICKET_KEY_SOURCE}\\b`, flags);

/** A key whose number is all zeros (`PROJ-00000`) is a placeholder, never a real ticket. */
export const PLACEHOLDER_TICKET_RE = /^[A-Z][A-Z0-9]*-0+$/i;
