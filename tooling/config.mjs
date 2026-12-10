/**
 * config.mjs — the Node build pipeline's YAML reader: a deliberately minimal regex-based parser,
 * kept hand-rolled so this repo's tooling needs no YAML dependency (see
 * docs/specs/multi-repo-bootstrap-projection.md).
 *
 * Consumers: scripts/ai/{validate,generate-bootstrap}.mjs and .ai-shared/metaskills/lib/
 * {redact,context-signals}.mjs. It lived under .ai-shared/mcp/ until the signal log was removed —
 * a leftover from the deleted Node MCP server, not something the Python daemon ever used.
 * Nothing MCP-related depends on it.
 *
 * loadConfig() supports the CONTEXT_MCP_ROOT env var to override the workspace root. It currently
 * has no callers — parseSimpleYaml is the only export in use.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function parseSimpleYaml(text) {
  const lines = text.split('\n');
  let i = 0;

  function parseLine(line) {
    const match = line.match(/^(\s*)([\w-]+):\s*(.*)/);
    if (!match) return null;
    return { indent: match[1].length, key: match[2], value: match[3].trim() };
  }

  function parseBlock(baseIndent) {
    const obj = {};
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === '' || line.trim().startsWith('#')) { i++; continue; }
      const parsed = parseLine(line);
      if (!parsed) {
        // A list-item line (- ...) at indent < baseIndent means we've returned
        // to the containing list — stop this block.
        if (/^\s*-\s/.test(line) && line.match(/^(\s*)/)[1].length < baseIndent) break;
        i++; continue;
      }
      if (parsed.indent < baseIndent) break;
      if (parsed.indent > baseIndent) { i++; continue; }

      let nextLine = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() !== '' && !lines[j].trim().startsWith('#')) {
          nextLine = lines[j];
          break;
        }
      }

      if (parsed.value === '' && nextLine) {
        const nextTrimmed = nextLine.trim();
        if (nextTrimmed.startsWith('- ')) {
          i++;
          const list = [];
          while (i < lines.length) {
            const l = lines[i];
            if (l.trim() === '' || l.trim().startsWith('#')) { i++; continue; }
            const listMatch = l.match(/^(\s*)- (.*)/);
            if (!listMatch || listMatch[1].length < parsed.indent + 1) break;
            const itemContent = listMatch[2].trim();
            const dashIndent = listMatch[1].length;
            const mappingMatch = itemContent.match(/^([\w-]+):\s*(.*)/);
            if (mappingMatch) {
              // List item is a YAML mapping — parse it as an object.
              // First key comes from the `- key: value` line itself;
              // subsequent keys are indented below and read via parseBlock.
              const itemObj = {};
              let firstVal = mappingMatch[2].trim().replace(/^['"]|['"]$/g, '');
              if (firstVal === '[]') firstVal = [];
              else if (firstVal === '{}') firstVal = {};
              else if (firstVal === 'true') firstVal = true;
              else if (firstVal === 'false') firstVal = false;
              itemObj[mappingMatch[1]] = firstVal;
              i++;
              Object.assign(itemObj, parseBlock(dashIndent + 2));
              list.push(itemObj);
            } else {
              list.push(itemContent.replace(/\s+#.*$/, '').replace(/^['"]|['"]$/g, ''));
              i++;
            }
          }
          obj[parsed.key] = list;
        } else {
          i++;
          obj[parsed.key] = parseBlock(parsed.indent + 2);
        }
      } else {
        let val = parsed.value.replace(/^['"]|['"]$/g, '');
        // Strip inline comments
        val = val.replace(/\s+#.*$/, '');
        if (val === '[]') val = [];
        else if (val === '{}') val = {};
        else if (val === 'true') val = true;
        else if (val === 'false') val = false;
        else if (/^\d+$/.test(val)) val = parseInt(val, 10);
        obj[parsed.key] = val;
        i++;
      }
    }
    return obj;
  }

  return parseBlock(0);
}

export function loadConfig(workspaceRoot) {
  const root = workspaceRoot || process.env.CONTEXT_MCP_ROOT || process.cwd();
  const configFile = join(resolve(root), '.ai-shared', 'ai.config.yaml');

  if (!existsSync(configFile)) {
    return { loaded: false, config: {}, root: resolve(root) };
  }

  try {
    const text = readFileSync(configFile, 'utf8');
    const config = parseSimpleYaml(text);
    return { loaded: true, config, root: resolve(root) };
  } catch (err) {
    return { loaded: false, config: {}, root: resolve(root), error: err.message };
  }
}
