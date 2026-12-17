#!/usr/bin/env node
/** 通过 Cherry API 网关的 MCP 代理做 Streamable HTTP 握手。用法: node probe-gateway.mjs <server_id> [tool] [jsonArgs] */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFileSync } from 'node:fs';
import { GATEWAY_URL, DSH_ENV } from './config.mjs';

const serverId = process.argv[2];
if (!serverId) throw new Error('usage: node probe-gateway.mjs <server_id> [tool] [jsonArgs]');
const tool = process.argv[3];
const args = JSON.parse(process.argv[4] ?? '{}');

function key() {
  if (process.env.CHERRY_GATEWAY_KEY) return process.env.CHERRY_GATEWAY_KEY.trim();
  if (DSH_ENV) {
    try {
      for (const line of readFileSync(DSH_ENV, 'utf8').split(/\r?\n/)) {
        const m = /^\s*DEEPSEEK_API_KEY\s*=\s*(.*)\s*$/.exec(line);
        if (m) return m[1].trim().replace(/^["']|["']$/g, '');
      }
    } catch { /* fall through */ }
  }
  throw new Error('no gateway key: set CHERRY_GATEWAY_KEY or CHERRY_DSH_ENV');
}

const transport = new StreamableHTTPClientTransport(
  new URL(`${GATEWAY_URL}/v1/mcps/${serverId}/mcp`),
  { requestInit: { headers: { Authorization: `Bearer ${key()}` } } },
);
const client = new Client({ name: 'cherry-gateway-probe', version: '1.0.0' });
await client.connect(transport);
const list = await client.listTools();
console.error(`connected; ${list.tools.length} tools: ${list.tools.map((t) => t.name).join(', ')}`);
if (tool) {
  const result = await client.callTool({ name: tool, arguments: args });
  console.log(JSON.stringify(result, null, 2));
}
await client.close();
