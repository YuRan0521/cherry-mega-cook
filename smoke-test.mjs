#!/usr/bin/env node
/** 最小 MCP stdio 客户端：握手、列工具、调一个工具。用法: node smoke-test.mjs [tool] [jsonArgs] */
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const tool = process.argv[2] ?? 'bridge_status';
const args = JSON.parse(process.argv[3] ?? '{}');
const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const rl = readline.createInterface({ input: child.stdout });
let nextId = 1;
const pending = new Map();
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});
function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 120000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
try {
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'cherry-bridge-smoke', version: '1' },
  });
  console.error('initialize ok:', JSON.stringify(init.serverInfo ?? init));
  const list = await rpc('tools/list', {});
  console.error('tools:', list.tools.map((t) => t.name).join(', '));
  const result = await rpc('tools/call', { name: tool, arguments: args });
  console.log(JSON.stringify(result, null, 2));
} finally {
  child.kill();
}
