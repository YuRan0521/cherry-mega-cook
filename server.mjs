#!/usr/bin/env node
/**
 * cherry-mega-cook — expose Cherry Studio native agent sessions to external MCP clients.
 *
 * Primary path: a local daemon opens a Node inspector connection to the running
 * Cherry main process and calls startAgentSessionRun({ headless: false }) — the
 * same interactive path used by the UI. Messages are ordinary user messages
 * (no "[System: Scheduled task trigger]" prefix), and cross-session tools are
 * allowed because the turn is interactive.
 *
 * Fallback: if the inspector/daemon is unavailable, session creation can enqueue
 * an `agent.task` job in Cherry's own persistent queue. That path is delayed and
 * does carry the scheduled-task prefix; it exists only as a last resort.
 *
 * This server does not modify Cherry's files, app.asar, or schema.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { nativeCall, nativeHealthLite, daemonDisabled } from './native-client.mjs';
import { resolveDbPath, GATEWAY_URL, DSH_ENV } from './config.mjs';

const VERSION = '1.0.0';
const DB_PATH = resolveDbPath();

const ANCHOR_KEY = 'cherry-bridge:anchor:v1';
const ANCHOR_AT = 4102444800000; // 2100-01-01，永远不到期
const BRIDGE_QUEUE = 'cherry-bridge';
const JOB_PREFIX = 'cherry-bridge:';
const PROMOTE_INTERVAL_MS = 300000;
const PROMOTE_HINT = 'Cherry 的 delayed→pending 提升线程每 5 分钟跑一次；从插入到真正执行通常 ≤5 分钟。';
const QUEUE_COLD_HINT = '目标队列可能不在 Cherry 内存里。桥会在每次 Cherry 启动时用锚点作业重建 cherry-bridge 队列；首次部署后重启一次 Cherry，之后派活就稳定了。';

// ---------------------------------------------------------------- DB
function openDb(readOnly) {
  const db = new DatabaseSync(DB_PATH, { readOnly });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}
function ro(fn) {
  const db = openDb(true);
  try { return fn(db); } finally { db.close(); }
}
function rw(fn) {
  const db = openDb(false);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    return fn(db);
  } finally { db.close(); }
}
function readJson(text, fallback = null) {
  if (text == null) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}
function iso(ms) { return ms == null ? null : new Date(ms).toISOString(); }
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo)); }

// ---------------------------------------------------------------- gateway
function readGatewayKey() {
  if (process.env.CHERRY_GATEWAY_KEY) return process.env.CHERRY_GATEWAY_KEY.trim();
  try {
    for (const line of readFileSync(DSH_ENV, 'utf8').split(/\r?\n/)) {
      const m = /^\s*DEEPSEEK_API_KEY\s*=\s*(.*)\s*$/.exec(line);
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* ignore */ }
  try {
    return ro((db) => {
      const row = db.prepare("select value from preference where key = 'feature.api_gateway.api_key'").get();
      if (!row) return null;
      const parsed = readJson(row.value, null);
      return typeof parsed === 'string' ? parsed : String(row.value).replace(/^"|"$/g, '');
    });
  } catch { return null; }
}
async function gateway(pathname, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  const key = readGatewayKey();
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await fetch(GATEWAY_URL + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const detail = typeof data === 'string' ? data.slice(0, 400) : JSON.stringify(data).slice(0, 400);
    throw new Error(`gateway ${method} ${pathname} -> ${res.status}: ${detail}`);
  }
  return data;
}

// ---------------------------------------------------------------- agents / sessions
function findAgent(idOrName) {
  return ro((db) => {
    let row = db.prepare('select id, name, type, configuration from agent where id = ? and deleted_at is null').get(idOrName);
    if (!row) row = db.prepare('select id, name, type, configuration from agent where name = ? and deleted_at is null order by updated_at desc limit 1').get(idOrName);
    return row ?? null;
  });
}
function listAgents() {
  return ro((db) => db.prepare(`
    select a.id, a.name, a.type, a.configuration,
           (select count(*) from agent_session s where s.agent_id = a.id and s.deleted_at is null) as sessions
    from agent a where a.deleted_at is null order by a.updated_at desc
  `).all().map((row) => {
    const conf = readJson(row.configuration, {}) || {};
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      sessions: row.sessions,
      local_runtime: conf.localRuntime ?? conf.local_runtime ?? null,
    };
  }));
}
function findChannelSession(channelId) {
  return ro((db) => db.prepare(
    'select id from agent_session where task_id = ? and deleted_at is null order by last_activity_at desc limit 1'
  ).get(channelId))?.id ?? null;
}
function lastAssistantText(sessionId) {
  return ro((db) => {
    const messages = db.prepare(`
      select id, role, status from agent_session_message
      where session_id = ? order by coalesce(pos, 0) desc, created_at desc limit 8
    `).all(sessionId);
    for (const m of messages) {
      if (m.role !== 'assistant' || m.status !== 'success') continue;
      const parts = db.prepare(
        'select seq, type, payload from agent_session_message_part where message_id = ? order by seq asc'
      ).all(m.id);
      const texts = [];
      for (const p of parts) {
        if (p.type !== 'text') continue;
        const payload = readJson(p.payload, null);
        if (payload && typeof payload.text === 'string' && payload.text.trim()) texts.push(payload.text);
      }
      if (texts.length) return { message_id: m.id, text: texts.join('\n\n').trim(), part_count: parts.length };
    }
    return null;
  });
}
function sessionList(limit, agentId) {
  return ro((db) => {
    const where = agentId ? 'and s.agent_id = ?' : '';
    const params = agentId ? [agentId, limit] : [limit];
    return db.prepare(`
      select s.id, s.name, s.type, s.agent_id, a.name as agent_name, s.last_activity_at, s.created_at,
             (select count(*) from agent_session_message m where m.session_id = s.id) as messages
      from agent_session s left join agent a on a.id = s.agent_id
      where s.deleted_at is null ${where}
      order by s.last_activity_at desc limit ?
    `).all(...params).map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      agent_id: r.agent_id,
      agent_name: r.agent_name,
      messages: r.messages,
      last_activity_at: iso(r.last_activity_at),
      created_at: iso(r.created_at),
    }));
  });
}
function sessionRead(sessionId, limit, includeTools) {
  const session = ro((db) => db.prepare('select id, name, agent_id, type, task_id, deleted_at from agent_session where id = ?').get(sessionId));
  if (!session || session.deleted_at) throw new Error(`会话不存在或已删除：${sessionId}`);
  const rows = ro((db) => db.prepare(`
    select id, role, status, pos, created_at, substr(data, 1, 4000) as data
    from agent_session_message where session_id = ?
    order by coalesce(pos, 0) desc, created_at desc limit ?
  `).all(sessionId, limit));
  rows.reverse();
  const messages = rows.map((m) => {
    const parts = ro((db) => db.prepare(
      'select seq, type, payload from agent_session_message_part where message_id = ? order by seq asc'
    ).all(m.id));
    const texts = [];
    const tools = [];
    for (const p of parts) {
      if (p.type === 'text') {
        const payload = readJson(p.payload, null);
        if (payload?.text) texts.push(payload.text);
      } else if (includeTools && (p.type === 'dynamic-tool' || p.type === 'tool' || p.type === 'data-error')) {
        const payload = readJson(p.payload, null);
        tools.push({ type: p.type, name: payload?.toolName ?? payload?.name ?? null, state: payload?.state ?? null });
      }
    }
    return {
      id: m.id,
      role: m.role,
      status: m.status,
      pos: m.pos,
      created_at: iso(m.created_at),
      text: texts.join('\n\n').trim(),
      ...(includeTools ? { tools } : {}),
    };
  });
  return {
    session: { id: session.id, name: session.name, agent_id: session.agent_id, type: session.type, channel_id: session.task_id },
    count: messages.length,
    messages,
  };
}

// ---------------------------------------------------------------- job queue
const JOB_INSERT = `insert into job (
  id, type, status, priority, queue, idempotency_key, schedule_id, scheduled_at, started_at, finished_at,
  attempt, max_attempts, input, output, error, parent_id, cancel_requested, cancel_requested_at,
  metadata, timeout_ms, created_at, updated_at, recovery
) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

function insertJob({ agentId, prompt, timeoutMinutes, scheduleId, reuseRevision, queue }) {
  const id = randomUUID();
  const now = Date.now();
  const input = {
    agentId,
    prompt,
    timeoutMinutes,
    workspace: { type: 'system' },
    reuseRevision: reuseRevision ?? 0,
  };
  const timeoutMs = Math.max(60, timeoutMinutes * 60) * 1000 + 120000;
  rw((db) => db.prepare(JOB_INSERT).run(
    id, 'agent.task', 'delayed', 0, queue, JOB_PREFIX + id, scheduleId ?? null,
    now, null, null, 0, 1, JSON.stringify(input), null, null, null, 0, null,
    '{}', timeoutMs, now, now, null
  ));
  return id;
}
function ensureAnchor(agentId) {
  const existing = ro((db) => db.prepare(
    "select id from job where idempotency_key = ? and status in ('pending','delayed','running') limit 1"
  ).get(ANCHOR_KEY));
  if (existing) return { id: existing.id, created: false };
  const id = randomUUID();
  const now = Date.now();
  const input = {
    agentId: agentId || '',
    prompt: '__cherry_bridge_anchor__',
    timeoutMinutes: 1,
    workspace: { type: 'system' },
    reuseRevision: 0,
  };
  rw((db) => db.prepare(JOB_INSERT).run(
    id, 'agent.task', 'delayed', -1000, BRIDGE_QUEUE, ANCHOR_KEY, null,
    ANCHOR_AT, null, null, 0, 1, JSON.stringify(input), null, null, null, 0, null,
    '{"anchor":true}', 60000, now, now, null
  ));
  return { id, created: true };
}
function ensureChannel(agent) {
  const name = `cherry-bridge · ${agent.name}`;
  const row = ro((db) => db.prepare("select id, metadata from job_schedule where type = 'agent.task' and name = ?").get(name));
  if (row) {
    const metadata = readJson(row.metadata, {}) || {};
    const reuse = metadata.reuse && typeof metadata.reuse === 'object' ? metadata.reuse : null;
    if (reuse?.enabled === true && Number.isInteger(reuse.revision)) {
      return { id: row.id, revision: reuse.revision, created: false };
    }
    const revision = (Number.isInteger(reuse?.revision) ? reuse.revision : 0) + 1;
    rw((db) => db.prepare('update job_schedule set metadata = ?, updated_at = ? where id = ?').run(
      JSON.stringify({ ...metadata, reuse: { enabled: true, revision } }), Date.now(), row.id
    ));
    return { id: row.id, revision, created: false };
  }
  const id = randomUUID();
  const now = Date.now();
  const template = {
    agentId: agent.id,
    prompt: '',
    timeoutMinutes: 10,
    workspace: { type: 'system' },
    reuseRevision: 1,
  };
  const metadata = { reuse: { enabled: true, revision: 1 }, bridge: true, bridgeVersion: 1 };
  rw((db) => db.prepare(`insert into job_schedule (
    id, type, name, trigger, job_input_template, enabled, next_run, last_run, catch_up_policy, metadata, created_at, updated_at
  ) values (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, 'agent.task', name, JSON.stringify({ kind: 'interval', ms: 31536000000 }),
    JSON.stringify(template), 0, null, null, JSON.stringify({ kind: 'skip-missed' }),
    JSON.stringify(metadata), now, now
  ));
  return { id, revision: 1, created: true };
}
function ensureChannelById(scheduleId) {
  const row = ro((db) => db.prepare("select id, metadata from job_schedule where id = ? and type = 'agent.task'").get(scheduleId));
  if (!row) throw new Error('桥会话的通道已被删除（job_schedule 不存在），请重新 session_create。');
  const metadata = readJson(row.metadata, {}) || {};
  const reuse = metadata.reuse && typeof metadata.reuse === 'object' ? metadata.reuse : null;
  if (reuse?.enabled === true && Number.isInteger(reuse.revision)) return { id: row.id, revision: reuse.revision };
  const revision = (Number.isInteger(reuse?.revision) ? reuse.revision : 0) + 1;
  rw((db) => db.prepare('update job_schedule set metadata = ?, updated_at = ? where id = ?').run(
    JSON.stringify({ ...metadata, reuse: { enabled: true, revision } }), Date.now(), row.id
  ));
  return { id: row.id, revision };
}
function pickQueue(agentId) {
  const cutoff = Date.now() - 45 * 60 * 1000;
  const rows = ro((db) => db.prepare(`
    select queue, max(started_at) as last from job
    where started_at is not null and started_at >= ?
    group by queue order by last desc limit 20
  `).all(cutoff));
  const names = rows.map((r) => r.queue);
  for (const pref of [BRIDGE_QUEUE, 'agent.workspace-archive', 'trash.purge']) {
    if (names.includes(pref)) return { queue: pref, live: true, recent_queues: names };
  }
  if (names.length) return { queue: names[0], live: true, recent_queues: names };
  // 没有近期活动队列时：只要锚点还在，cherry-bridge 队列会在每次 Cherry 启动时被复活。
  const anchor = ro((db) => db.prepare(
    "select id from job where idempotency_key = ? and status in ('pending','delayed','running') limit 1"
  ).get(ANCHOR_KEY));
  if (anchor) return { queue: BRIDGE_QUEUE, live: false, recent_queues: names, via: 'anchor' };
  return { queue: `agent:${agentId}`, live: false, recent_queues: names };
}
function getJob(jobId) {
  return ro((db) => {
    const row = db.prepare(`
      select id, type, status, queue, schedule_id, scheduled_at, started_at, finished_at,
             attempt, max_attempts, input, output, error, cancel_requested, metadata, created_at, updated_at
      from job where id = ?
    `).get(jobId);
    if (!row) return null;
    const metadata = readJson(row.metadata, {}) || {};
    return {
      id: row.id,
      type: row.type,
      status: row.status,
      queue: row.queue,
      schedule_id: row.schedule_id,
      scheduled_at: iso(row.scheduled_at),
      started_at: row.started_at ? iso(row.started_at) : null,
      finished_at: row.finished_at ? iso(row.finished_at) : null,
      attempt: row.attempt,
      max_attempts: row.max_attempts,
      input: readJson(row.input, null),
      output: readJson(row.output, null),
      error: readJson(row.error, null),
      session_id: typeof metadata.sessionId === 'string' ? metadata.sessionId : null,
      cancel_requested: Boolean(row.cancel_requested),
      metadata,
    };
  });
}
function recentBridgeJobs(limit = 10) {
  return ro((db) => db.prepare(`
    select id, status, queue, schedule_id, scheduled_at, started_at, finished_at
    from job where idempotency_key like 'cherry-bridge:%'
    order by created_at desc limit ?
  `).all(limit).map((r) => ({
    id: r.id,
    status: r.status,
    queue: r.queue,
    schedule_id: r.schedule_id,
    scheduled_at: iso(r.scheduled_at),
    started_at: r.started_at ? iso(r.started_at) : null,
    finished_at: r.finished_at ? iso(r.finished_at) : null,
  })));
}
function describeJob(snap) {
  if (!snap) return { ok: false, error: 'job not found' };
  const result = {
    ok: true,
    job_id: snap.id,
    status: snap.status,
    stage: snap.status,
    queue: snap.queue,
    channel_id: snap.schedule_id,
    session_id: snap.session_id,
    scheduled_at: snap.scheduled_at,
    started_at: snap.started_at,
    finished_at: snap.finished_at,
  };
  if (snap.status === 'delayed') {
    result.stage = 'queued_for_promotion';
    result.note = PROMOTE_HINT;
  } else if (snap.status === 'pending') {
    result.stage = 'waiting_queue';
    result.note = QUEUE_COLD_HINT;
  } else if (snap.status === 'running') {
    result.stage = 'running';
  } else if (snap.status === 'completed') {
    const out = snap.output || {};
    result.kind = out.kind ?? null;
    result.preview = out.result ?? null;
    if (!result.session_id && snap.schedule_id) result.session_id = findChannelSession(snap.schedule_id);
    if (result.session_id) {
      const last = lastAssistantText(result.session_id);
      if (last) {
        result.result = last.text;
        result.result_message_id = last.message_id;
      }
    }
    if (result.result == null) result.result = out.result ?? null;
  } else if (snap.status === 'failed') {
    result.stage = 'failed';
    result.error = snap.error;
  } else if (snap.status === 'cancelled') {
    result.stage = 'cancelled';
  }
  return result;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForJob(jobId, waitSeconds) {
  const deadline = Date.now() + clamp(waitSeconds, 0, 300) * 1000;
  let snap = getJob(jobId);
  while (snap && !['completed', 'failed', 'cancelled'].includes(snap.status) && Date.now() < deadline) {
    await sleep(2000);
    snap = getJob(jobId);
  }
  return snap;
}

// ---------------------------------------------------------------- native controller (inspector)
async function waitForRun(runId, waitSeconds, sessionId) {
  const deadline = Date.now() + clamp(waitSeconds, 0, 300) * 1000;
  let state = await nativeCall('/run/status', { runId });
  while (state && !['done', 'paused', 'error', 'not-started'].includes(state.status) && Date.now() < deadline) {
    await sleep(1500);
    state = await nativeCall('/run/status', { runId });
  }
  if (state && ['done', 'paused'].includes(state.status) && !state.text && sessionId) {
    const text = lastAssistantText(sessionId);
    if (text) state.text = text.text;
  }
  return state;
}
async function delegateNative({ agent_id, prompt, timeout_minutes, wait_seconds, name }) {
  const agent = findAgent(agent_id);
  if (!agent) throw new Error(`找不到 agent：${agent_id}。先用 agent_list 查看可用 agent。`);
  const session = await nativeCall('/session/create', {
    agentId: agent.id,
    name: name || `cherry-native · ${agent.name}`,
  });
  let run = null;
  if (prompt && prompt.trim()) {
    run = await nativeCall('/session/send', {
      sessionId: session.id,
      text: prompt,
      expectedAgentId: agent.id,
    });
    if ((wait_seconds ?? 0) > 0) run = await waitForRun(run.runId, wait_seconds, session.id);
  }
  return {
    ok: true,
    backend: 'native',
    agent: { id: agent.id, name: agent.name, type: agent.type },
    session_id: session.id,
    run_id: run?.runId ?? null,
    status: run ? run.status : 'created',
    interaction: run?.interaction ?? null,
    result: run?.text || null,
    error: run?.error || null,
    ...(run ? { started_at: iso(run.startedAt), finished_at: run.finishedAt ? iso(run.finishedAt) : null } : {}),
  };
}
async function sendNative({ session_id, prompt, wait_seconds }) {
  if (!prompt || !prompt.trim()) throw new Error('prompt 不能为空。');
  const session = ro((db) => db.prepare('select id, agent_id, deleted_at from agent_session where id = ?').get(session_id));
  if (!session || session.deleted_at) throw new Error(`会话不存在或已删除：${session_id}`);
  let run = await nativeCall('/session/send', {
    sessionId: session_id,
    text: prompt,
    expectedAgentId: session.agent_id ?? undefined,
  });
  if ((wait_seconds ?? 0) > 0) run = await waitForRun(run.runId, wait_seconds, session_id);
  return {
    ok: true,
    backend: 'native',
    session_id,
    run_id: run.runId,
    status: run.status,
    interaction: run.interaction ?? null,
    result: run.text || null,
    error: run.error || null,
    ...(run.startedAt ? { started_at: iso(run.startedAt) } : {}),
    ...(run.finishedAt ? { finished_at: iso(run.finishedAt) } : {}),
  };
}

// ---------------------------------------------------------------- tool impls
async function delegateJobQueue({ agent_id, prompt, timeout_minutes, wait_seconds }) {
  const agent = findAgent(agent_id);
  if (!agent) throw new Error(`找不到 agent：${agent_id}。先用 agent_list 查看可用 agent。`);
  if (!prompt || !prompt.trim()) throw new Error('prompt 不能为空。Cherry 没有对外“建空会话”的接口，首条消息即建会话。');
  const timeoutMinutes = clamp(timeout_minutes ?? 10, 1, 60);
  const anchor = ensureAnchor(agent.id);
  const channel = ensureChannel(agent);
  const picked = pickQueue(agent.id);
  const jobId = insertJob({
    agentId: agent.id,
    prompt,
    timeoutMinutes,
    scheduleId: channel.id,
    reuseRevision: channel.revision,
    queue: picked.queue,
  });
  const snap = wait_seconds > 0 ? await waitForJob(jobId, wait_seconds) : getJob(jobId);
  const out = describeJob(snap);
  out.agent = { id: agent.id, name: agent.name, type: agent.type };
  out.channel_id = channel.id;
  out.channel_created = channel.created;
  out.queue_live = picked.live;
  out.recent_queues = picked.recent_queues;
  out.anchor = anchor;
  if (!picked.live) out.note = [out.note, QUEUE_COLD_HINT].filter(Boolean).join(' ');
  return out;
}
async function sendJobQueue({ session_id, prompt, timeout_minutes, wait_seconds }) {
  if (!prompt || !prompt.trim()) throw new Error('prompt 不能为空。');
  const session = ro((db) => db.prepare(
    'select id, agent_id, task_id, name, deleted_at from agent_session where id = ?'
  ).get(session_id));
  if (!session || session.deleted_at) throw new Error(`会话不存在或已删除：${session_id}`);
  if (!session.task_id) {
    throw new Error('这个会话不是 cherry-bridge 建的，外部无法向它追加消息（Cherry 没有对外暴露 session_send）。请先 session_create 建一个桥会话。');
  }
  const channel = ensureChannelById(session.task_id);
  const agent = findAgent(session.agent_id);
  if (!agent) throw new Error(`会话所属 agent 不存在：${session.agent_id}`);
  const timeoutMinutes = clamp(timeout_minutes ?? 10, 1, 60);
  ensureAnchor(agent.id);
  const picked = pickQueue(agent.id);
  const jobId = insertJob({
    agentId: agent.id,
    prompt,
    timeoutMinutes,
    scheduleId: channel.id,
    reuseRevision: channel.revision,
    queue: picked.queue,
  });
  const snap = wait_seconds > 0 ? await waitForJob(jobId, wait_seconds) : getJob(jobId);
  const out = describeJob(snap);
  out.expected_session_id = session.id;
  out.channel_id = channel.id;
  out.queue_live = picked.live;
  if (!picked.live) out.note = [out.note, QUEUE_COLD_HINT].filter(Boolean).join(' ');
  return out;
}
async function bridgeStatus() {
  const out = {
    ok: true,
    version: VERSION,
    db_path: DB_PATH,
    gateway_url: GATEWAY_URL,
    dispatch: {
      mechanism: 'native: inspector -> startAgentSessionRun(headless=false)；fallback: Cherry JobManager delayed job',
      promotion_interval_ms: PROMOTE_INTERVAL_MS,
      note: PROMOTE_HINT,
    },
    native_disabled: daemonDisabled(),
  };
  try {
    out.native = await nativeHealthLite();
  } catch (e) {
    out.native = { running: false, error: String(e?.message ?? e) };
  }
  try {
    out.db = ro((db) => ({
      agents: db.prepare('select count(*) c from agent where deleted_at is null').get().c,
      sessions: db.prepare('select count(*) c from agent_session where deleted_at is null').get().c,
      jobs_active: db.prepare("select count(*) c from job where status in ('pending','delayed','running')").get().c,
    }));
    out.channels = ro((db) => db.prepare(
      "select id, name, enabled, metadata from job_schedule where type = 'agent.task' and name like 'cherry-bridge%'"
    ).all().map((r) => ({ id: r.id, name: r.name, enabled: Boolean(r.enabled), metadata: readJson(r.metadata, {}) })));
    out.anchor = ro((db) => db.prepare(
      "select id, status from job where idempotency_key = ? and status in ('pending','delayed','running')"
    ).get(ANCHOR_KEY)) ?? null;
    out.recent_jobs = recentBridgeJobs(10);
  } catch (e) {
    out.ok = false;
    out.db_error = String(e?.message ?? e);
  }
  try {
    const health = await gateway('/health');
    out.gateway = { ok: health?.status === 'ok', health };
  } catch (e) {
    out.gateway = { ok: false, error: String(e?.message ?? e) };
  }
  try {
    const listed = await gateway('/v1/mcps/');
    const servers = Array.isArray(listed?.servers) ? listed.servers : Array.isArray(listed?.items) ? listed.items : Array.isArray(listed) ? listed : [];
    out.gateway.mcp_servers = servers.map((s) => ({ id: s.id, name: s.name, type: s.type, isActive: s.isActive ?? s.is_active }));
  } catch (e) {
    out.gateway = { ...(out.gateway ?? {}), mcp_list_error: String(e?.message ?? e) };
  }
  try {
    out.queue = pickQueue('');
  } catch (e) {
    out.queue = { error: String(e?.message ?? e) };
  }
  return out;
}
async function kbList() {
  const data = await gateway('/v1/knowledge-bases/');
  return { ok: true, ...data };
}
async function kbSearch({ query, knowledge_base_ids, document_count }) {
  const body = { query, document_count: clamp(document_count ?? 5, 1, 20) };
  if (knowledge_base_ids?.length) body.knowledge_base_ids = knowledge_base_ids;
  const data = await gateway('/v1/knowledge-bases/search', { method: 'POST', body });
  return { ok: true, ...data, note: '网关只返回 chunkId 与分数，不返回正文。' };
}

// ---------------------------------------------------------------- MCP
const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
const fail = (e) => ({
  isError: true,
  content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(e?.message ?? e) }, null, 2) }],
});
function tool(fn) {
  return async (args) => {
    try { return json(await fn(args)); } catch (e) { return fail(e); }
  };
}

const server = new McpServer({ name: 'cherry-bridge', version: VERSION });

server.registerTool('bridge_status', {
  description: '检查桥本身、Cherry 网关、数据库、派活队列与已注册 MCP。只读。',
  inputSchema: {},
}, tool(() => bridgeStatus()));

server.registerTool('agent_list', {
  description: '列出 Cherry 里的 agent（id / 名称 / 类型 / 会话数）。',
  inputSchema: {},
}, tool(() => ({ ok: true, agents: listAgents() })));

server.registerTool('session_create', {
  description: '在指定 agent 下建会话，可发首条消息。走 Cherry 原生交互通道（消息不带定时任务前缀，cross-session 工具可用）。返回 session_id / run_id；给 wait_seconds 可等结果。',
  inputSchema: {
    agent_id: z.string().min(1).describe('agent 的 id 或名称'),
    prompt: z.string().max(60000).optional().describe('首条消息；不传则只建空会话'),
    name: z.string().max(200).optional().describe('会话名，默认 cherry-native · <agent>'),
    timeout_minutes: z.number().int().min(1).max(60).optional().describe('任务超时（分钟），默认 10（作业队列兜底时使用）'),
    wait_seconds: z.number().int().min(0).max(300).optional().describe('等待结果最多多少秒，默认 0（立即返回）'),
  },
}, tool(async (args) => {
  try {
    return await delegateNative(args);
  } catch (e) {
    if (!args.prompt || !args.prompt.trim()) throw e;
    const out = await delegateJobQueue(args);
    out.backend = 'job_queue';
    out.native_error = String(e?.message ?? e);
    out.note = `原生通道不可用，已退回 Cherry 定时作业队列（会带定时任务前缀）。${out.note ? ' ' + out.note : ''}`;
    return out;
  }
}));

server.registerTool('agent_delegate', {
  description: '同 session_create：把任务派给某个 agent，返回 session_id / run_id。原生交互通道。',
  inputSchema: {
    agent_id: z.string().min(1).describe('agent 的 id 或名称'),
    prompt: z.string().min(1).max(60000).describe('要派发的任务内容'),
    timeout_minutes: z.number().int().min(1).max(60).optional(),
    wait_seconds: z.number().int().min(0).max(300).optional(),
  },
}, tool(async (args) => {
  try {
    return await delegateNative(args);
  } catch (e) {
    const out = await delegateJobQueue(args);
    out.backend = 'job_queue';
    out.native_error = String(e?.message ?? e);
    out.note = `原生通道不可用，已退回 Cherry 定时作业队列（会带定时任务前缀）。${out.note ? ' ' + out.note : ''}`;
    return out;
  }
}));

server.registerTool('session_send', {
  description: '向任意 Cherry 会话发消息（原生交互通道；UI 里建的会话也可以续）。返回 run_id；给 wait_seconds 可等结果。',
  inputSchema: {
    session_id: z.string().min(1).describe('会话 id'),
    prompt: z.string().min(1).max(60000).describe('追加的消息内容'),
    wait_seconds: z.number().int().min(0).max(300).optional(),
  },
}, tool((args) => sendNative(args)));

server.registerTool('run_status', {
  description: '查询原生发送的状态与结果；给 wait_seconds 可轮询等待。',
  inputSchema: {
    run_id: z.string().min(1).describe('session_create/session_send 返回的 run_id'),
    wait_seconds: z.number().int().min(0).max(300).optional(),
  },
}, tool(async ({ run_id, wait_seconds }) => {
  const state = await waitForRun(run_id, wait_seconds ?? 0);
  if (!state) throw new Error(`run 不存在：${run_id}`);
  return state;
}));

server.registerTool('job_status', {
  description: '查询桥作业的状态与结果；给 wait_seconds 可轮询等待。',
  inputSchema: {
    job_id: z.string().min(1).describe('session_create 返回的 job_id'),
    wait_seconds: z.number().int().min(0).max(300).optional(),
  },
}, tool(async ({ job_id, wait_seconds }) => {
  const snap = wait_seconds > 0 ? await waitForJob(job_id, wait_seconds) : getJob(job_id);
  if (!snap) throw new Error(`job 不存在：${job_id}`);
  return describeJob(snap);
}));

server.registerTool('session_list', {
  description: '列出最近的 Cherry agent 会话（默认 20 条）。',
  inputSchema: {
    limit: z.number().int().min(1).max(100).optional(),
    agent_id: z.string().optional().describe('只看某个 agent 的会话'),
  },
}, tool(({ limit, agent_id }) => ({ ok: true, sessions: sessionList(clamp(limit ?? 20, 1, 100), agent_id) })));

server.registerTool('session_read', {
  description: '读取会话消息（从尾部取，最多 100 条）。',
  inputSchema: {
    session_id: z.string().min(1),
    limit: z.number().int().min(1).max(100).optional(),
    include_tools: z.boolean().optional().describe('是否附带工具调用摘要'),
  },
}, tool(({ session_id, limit, include_tools }) => sessionRead(session_id, clamp(limit ?? 20, 1, 100), Boolean(include_tools))));

server.registerTool('kb_list', {
  description: '列出 Cherry 知识库（走本地 API 网关）。',
  inputSchema: {},
}, tool(() => kbList()));

server.registerTool('kb_search', {
  description: '检索 Cherry 知识库（走本地 API 网关；只返回 chunkId 与分数）。',
  inputSchema: {
    query: z.string().min(1).max(1000),
    knowledge_base_ids: z.array(z.string()).optional(),
    document_count: z.number().int().min(1).max(20).optional(),
  },
}, tool((args) => kbSearch(args)));

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[cherry-bridge] v${VERSION} ready; db=${DB_PATH}`);
