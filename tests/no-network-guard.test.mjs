import { test } from 'node:test';
import assert from 'node:assert/strict';

// The preload (tests/setup-isolated-state.mjs) must make the real Anthropic API unreachable.
test('no-network guard: credentials removed and base URL points at a closed port', () => {
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(process.env.ANTHROPIC_PROFILE, undefined);
  assert.equal(process.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9');
});
