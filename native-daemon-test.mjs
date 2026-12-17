#!/usr/bin/env node
/**
 * Self-test: start the daemon → create a session → send a message → poll the result.
 *
 * Usage:
 *   node native-daemon-test.mjs <agent-id> [prompt]
 *
 * Find an agent id with:
 *   node smoke-test.mjs agent_list
 */
import { nativeHealth, nativeCall } from './native-client.mjs';

const agentId = process.argv[2] || process.env.CHERRY_AGENT_ID;
if (!agentId) {
  console.error('usage: node native-daemon-test.mjs <agent-id> [prompt]');
  console.error('find an agent id with: node smoke-test.mjs agent_list');
  process.exit(1);
}
const text = process.argv[3] || 'Introduce yourself in one sentence.';

const health = await nativeHealth();
console.log('health', JSON.stringify(health));

const session = await nativeCall('/session/create', {
  agentId,
  name: 'native-daemon test',
});
console.log('session', JSON.stringify(session));

const send = await nativeCall('/session/send', {
  sessionId: session.id,
  text,
});
console.log('send', JSON.stringify(send));

let state = null;
for (let i = 0; i < 120; i++) {
  state = await nativeCall('/run/status', { runId: send.runId });
  if (['done', 'paused', 'error', 'not-started'].includes(state.status)) break;
  await new Promise((r) => setTimeout(r, 2000));
}
console.log('final', JSON.stringify(state));
