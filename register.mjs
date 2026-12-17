#!/usr/bin/env node
/**
 * Register cherry-bridge in Cherry's mcp_server table, so it appears in the
 * mountable MCP list and through the local API gateway's /v1/mcps proxy.
 *
 * This writes to Cherry's SQLite database directly. Back up the database first.
 *
 * Usage:
 *   node register.mjs            # insert if missing
 *   node register.mjs --dry-run  # print what would happen
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDbPath } from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = resolveDbPath();
const dryRun = process.argv.includes('--dry-run');
const NODE = process.env.CHERRY_NODE || process.execPath;
const SERVER = path.join(HERE, 'server.mjs');

const WANTED = [{
  name: 'cherry-bridge',
  description: 'Native session bridge: create and continue Cherry Studio agent sessions from external MCP clients through the local inspector. Tools: session_create / session_send / run_status / session_list / session_read / agent_list / kb_*.',
  command: NODE,
  args: [SERVER],
  env: null,
}];

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = ON');

const now = Date.now();
let inserted = 0;
let planned = 0;
for (const want of WANTED) {
  const existing = db.prepare('select id, name, type, command, args from mcp_server where name = ?').get(want.name);
  if (existing) {
    console.error(`skip (exists): ${want.name} -> ${existing.id}`);
    continue;
  }
  const id = randomUUID();
  if (dryRun) {
    planned += 1;
    console.error(`would insert: ${want.name} (${id})`);
    continue;
  }
  db.prepare(`insert into mcp_server (
    id, name, type, description, base_url, command, registry_url, args, env, headers,
    provider, provider_url, logo_url, tags, long_running, timeout, dxt_version, dxt_path,
    reference, search_key, config_sample, disabled_tools, disabled_auto_approve_tools, should_config,
    sort_order, is_active, install_source, is_trusted, trusted_at, installed_at, created_at, updated_at, skill_permissions
  ) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, want.name, 'stdio', want.description, null, want.command, null, JSON.stringify(want.args), want.env, null,
    null, null, null, null, null, null, null, null,
    null, null, null, null, null, null,
    100, 1, 'manual', 1, now, now, now, now, null
  );
  inserted += 1;
  console.error(`inserted: ${want.name} -> ${id}`);
}
console.error(dryRun ? `dry-run done (${planned} would insert)` : `done (${inserted} inserted)`);
db.close();
