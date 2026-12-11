/**
 * llm-response.mjs — read a provider's chat-completion response.
 *
 * Every provider adapter returns the OpenAI chat-completion shape,
 * so author.mjs and the judge read the text the same way whichever one ran.
 */

export function extractMessageContent(response) {
  return response?.choices?.[0]?.message?.content ?? '';
}
