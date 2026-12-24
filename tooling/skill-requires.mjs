/**
 * skill-requires.mjs — what a skill says it needs, and whose work it credits.
 *
 * The Agent Skills spec allows `metadata` to be a map from string keys to string values only, so
 * both are flat strings:
 *
 *   metadata:
 *     requires-env: "ELEVENLABS_API_KEY; MESHY_API_KEY (optional)"
 *     requires-services: "ElevenLabs (paid); Meshy (paid, optional)"
 *     requires-mcp: "unity-mcp"
 *     requires-tools: "ffmpeg; blender (optional)"
 *     credits: "<author>, <project> (<licence>), <https url>"
 *
 * `extractFrontmatter` is a small line parser that silently drops or misreads other shapes (4-space
 * indents, lists of objects, dotted keys, trailing comments, folded strings). A dropped declaration
 * would look exactly like "nothing declared", so every value it returns is compared with a raw scan
 * of the frontmatter, and a line that did not arrive intact is an error.
 *
 * Error messages never quote a refused value: someone may have pasted a real key there.
 */

import { extractFrontmatter } from './judge-skills.mjs';

export const REQUIRES_MAX_ITEMS = 12;

const KINDS = {
  env: { key: 'requires-env', label: 'Environment variable', name: /^[A-Z][A-Z0-9_]{1,63}$/, flags: ['optional'] },
  services: { key: 'requires-services', label: 'Service', name: /^[A-Za-z0-9][A-Za-z0-9 .&+_-]{0,63}$/, flags: ['optional', 'paid'] },
  mcp: { key: 'requires-mcp', label: 'MCP server', name: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, flags: ['optional'] },
  tools: { key: 'requires-tools', label: 'Command', name: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, flags: ['optional'] },
};
const REQUIRES_KEYS = Object.values(KINDS).map((k) => k.key);

// Broader than the valid keys on purpose, so a misspelt or dotted key is reported, not ignored.
const REQUIRES_KEY = String.raw`(?:metadata\.)?requires[-_.][\w.-]+|metaskills\.(?:env|services|mcp|tools)`;
const CREDITS_KEY = String.raw`(?:metadata\.)?credits`;
const PLACEMENT = 'put it under metadata:, indented two spaces, as one double-quoted line';

/**
 * Every frontmatter line that tries to set a key matching `keyPattern`, and the values that arrived
 * intact. Text inside a block scalar (`description: |`) is prose, not a key.
 */
function readStrings(content, keyPattern, allowedKeys) {
  const text = String(content ?? '');
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  const metadata = extractFrontmatter(text).metadata;
  const keyLine = new RegExp(`^(\\s*)(?:-\\s+)?["']?(${keyPattern})["']?\\s*:(.*)$`, 'i');
  const flowKey = new RegExp(`[{,]\\s*["']?(${keyPattern})["']?\\s*:`, 'gi');
  const values = new Map();
  const errors = [];
  const seen = new Set();
  let declared = false;
  let blockIndent = null;

  for (const line of front.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const indent = line.match(/^\s*/)[0].length;
    if (blockIndent !== null && indent > blockIndent) continue;
    blockIndent = /^\s*[\w.-]+:\s*[|>][-+\d]*\s*(?:#.*)?$/.test(line) ? indent : null;

    if (/^metadata:\s*\{/.test(line)) {
      for (const [, key] of line.matchAll(flowKey)) {
        declared = true;
        errors.push(`${key}: ${PLACEMENT}`);
      }
      continue;
    }
    const m = line.match(keyLine);
    if (!m) continue;
    declared = true;
    const key = m[2];
    if (seen.has(key)) {
      errors.push(`${key}: is written more than once`);
      values.delete(key);
      continue;
    }
    seen.add(key);
    if (/^requires-/.test(key) && !allowedKeys.includes(key)) {
      errors.push(`${key}: is not a known key; use ${allowedKeys.join(', ')}`);
      continue;
    }
    const quoted = m[3].trim().match(/^"([^"\\]*)"$/)?.[1];
    const arrived = metadata && Object.hasOwn(metadata, key) ? metadata[key] : undefined;
    // String(): the frontmatter parser turns "true" into a boolean, and `true` is a valid command.
    if (m[1] !== '  ' || quoted === undefined || arrived === undefined || String(arrived) !== quoted) {
      errors.push(`${key}: ${PLACEMENT}`);
      continue;
    }
    values.set(key, quoted);
  }
  return { values, errors, declared };
}

function parseItems(value, kind, errors) {
  const { key, name: nameRule, flags: allowed } = KINDS[kind];
  const parts = value.split(';').map((p) => p.trim());
  if (parts.length > REQUIRES_MAX_ITEMS) {
    errors.push(`${key}: has ${parts.length} items; the limit is ${REQUIRES_MAX_ITEMS}`);
  }
  const items = [];
  parts.forEach((part, i) => {
    const where = `${key}: item ${i + 1}`;
    if (!part) { errors.push(`${where} is empty`); return; }
    const m = part.match(/^([^()]*?)\s*(?:\(([^()]*)\))?$/);
    if (!m || !nameRule.test(m[1])) {
      errors.push(`${where} is not a valid name; give the name only, never a value`);
      return;
    }
    const flags = m[2] === undefined ? [] : m[2].split(',').map((f) => f.trim());
    if (flags.includes('paid') && !allowed.includes('paid')) {
      errors.push(`${where}: "paid" is only allowed in ${KINDS.services.key}`);
      return;
    }
    if (flags.some((f) => !allowed.includes(f))) {
      errors.push(`${where} has an unknown flag; use ${allowed.join(' or ')}`);
      return;
    }
    if (items.some((it) => it.name === m[1])) { errors.push(`${where} repeats an earlier name`); return; }
    const item = { name: m[1], optional: flags.includes('optional') };
    if (kind === 'services') item.paid = flags.includes('paid');
    items.push(item);
  });
  return items;
}

/**
 * What the skill declares it needs. `declared: false` means nothing was written, which is not the
 * same as needing nothing.
 * @returns {{ env: object[], services: object[], mcp: object[], tools: object[], errors: string[], declared: boolean }}
 */
export function parseRequires(content) {
  const { values, errors, declared } = readStrings(content, REQUIRES_KEY, REQUIRES_KEYS);
  const out = { env: [], services: [], mcp: [], tools: [], errors, declared };
  for (const [kind, { key }] of Object.entries(KINDS)) {
    if (values.has(key)) out[kind] = parseItems(values.get(key), kind, errors);
  }
  return out;
}

// A tool call spells the server name with every other character replaced by `_`.
const mcpCallName = (name) => name.replace(/[^A-Za-z0-9_-]/g, '_');

/**
 * Key names and MCP servers the skill mentions but does not declare.
 * @param {string} content SKILL.md
 * @param {string | string[]} [scripts] text of the skill's scripts
 * @returns {{ env: string[], mcp: string[] }}
 */
export function undeclared(content, scripts = []) {
  const req = parseRequires(content);
  const text = [content ?? '', ...[scripts ?? []].flat()].join('\n');
  const env = new Set(req.env.map((i) => i.name));
  const mcp = new Set(req.mcp.map((i) => mcpCallName(i.name)));
  const find = (re) => [...new Set([...text.matchAll(re)].map((m) => m[1]))].sort();
  return {
    env: find(/(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]*_(?:API_KEY|TOKEN|SECRET|ACCESS_KEY))(?![A-Za-z0-9_])/g)
      .filter((n) => !env.has(n)),
    mcp: find(/(?<![A-Za-z0-9_])mcp__([A-Za-z0-9][A-Za-z0-9_-]*?)__/g).filter((n) => !mcp.has(n)),
  };
}

/** The declaration as display lines — one source, so the UI, the export and the installer agree. */
export function requiresText(req) {
  if (!req?.declared) return ['None declared'];
  const lines = Object.entries(KINDS).flatMap(([kind, { label }]) => (req[kind] ?? []).map((item) => {
    const flags = [item.paid && 'paid', item.optional && 'optional'].filter(Boolean);
    return `${label}: ${item.name}${flags.length ? ` (${flags.join(', ')})` : ''}`;
  }));
  if (req.errors?.length) lines.push('Some declarations could not be read');
  return lines;
}

function isHttpsUrl(value) {
  if (!/^https:\/\/[^\s"'<>]+$/.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Outside work the skill came from or adapts. The author ends at the first comma; the project may
 * contain commas and brackets, because the last bracket is the licence.
 * @returns {{ credits: { author: string, project: string, licence: string, url: string }[], errors: string[], declared: boolean }}
 */
export function parseCredits(content) {
  const { values, errors, declared } = readStrings(content, CREDITS_KEY, ['credits']);
  const credits = [];
  if (values.has('credits')) {
    values.get('credits').split(';').map((p) => p.trim()).forEach((part, i) => {
      const where = `credits: item ${i + 1}`;
      if (!part) { errors.push(`${where} is empty`); return; }
      const m = part.match(/^([^,]*),(.*)\(([^()]*)\)\s*,\s*(\S+)$/);
      if (!m) {
        errors.push(`${where} must read "<author>, <project> (<licence>), <https url>"`);
        return;
      }
      const [author, project, licence, url] = m.slice(1).map((s) => s.trim());
      const problems = [];
      if (!author) problems.push(`${where} has no author`);
      if (!project) problems.push(`${where} has no project`);
      if (!licence) problems.push(`${where} has no licence; write "no licence stated" if there is none`);
      if (!isHttpsUrl(url)) problems.push(`${where} needs an https URL`);
      if (problems.length) errors.push(...problems);
      else credits.push({ author, project, licence, url });
    });
  }
  return { credits, errors, declared };
}
