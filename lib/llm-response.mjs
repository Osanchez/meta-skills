/**
 * llm-response.mjs — read a provider's chat-completion response.
 *
 * Both authoring providers (claude-code.mjs, kiro-cli.mjs) return the OpenAI chat-completion shape,
 * so author.mjs and the judge read the text the same way whichever one ran.
 */

export function extractMessageContent(response) {
  return response?.choices?.[0]?.message?.content ?? '';
}
