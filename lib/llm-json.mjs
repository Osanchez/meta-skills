/**
 * llm-json.mjs — provider-neutral prompt and JSON helpers shared by every authoring provider.
 * Moved out of claude-code.mjs so nothing depends on that file's CLI code.
 */

/** Flatten OpenAI-style messages into one prompt. The CLI takes a single prompt string, and the
 *  system message is passed separately via --system-prompt so it keeps its role. */
export function buildPrompt(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system')
    .map((m) => (m.role === 'assistant' ? `Assistant:\n${m.content}` : m.content))
    .join('\n\n');
  return { system, prompt: rest };
}

/**
 * The CLI has no `response_format: json_object`. Asking for JSON is therefore a prompt instruction,
 * and the model may still wrap it in prose or a fence — so the caller's parse must be given the
 * best candidate rather than the raw stdout.
 */
export function extractJsonObject(text) {
  if (typeof text !== 'string') return '';
  // A reply that IS a JSON object is never searched for a fence. Skill files are markdown full of
  // fenced blocks, and a model that writes a raw newline inside a JSON string (it happens) puts a
  // real "```\n" inside the reply: the unanchored search grabbed the test file's `## Positive`
  // section as "the JSON" and every auto-fix of that draft failed with `Unexpected token '#'`.
  const trimmed = text.trim();
  const fenced = trimmed.startsWith('{') ? null : trimmed.match(/```(?:json)?\s*\n([\s\S]*?)\n```/);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return candidate.trim();
  return candidate.slice(start, end + 1);
}

