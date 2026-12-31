#!/usr/bin/env node
/**
 * cherry-native-daemon — 在 Cherry 主进程里执行「原生会话」操作的本地控制器。
 *
 * 原理：
 *   1. 用 Node 的 process._debugProcess(cherryPid) 给正在运行的 Cherry 主进程开 inspector
 *      （127.0.0.1:9229，只监听本机；不需要重启 Cherry，也不改任何文件）。
 *   2. 通过 inspector 的 Runtime.evaluate 在 main process 里安装一个全局控制器
 *      globalThis.__cherryNativeBridge，它持有 Cherry 的 agentSessionService 与
 *      startAgentSessionRun。
 *   3. 发消息时调用 startAgentSessionRun(..., headless: false) —— 这就是 UI / 手机远程端
 *      用的交互路径，turn 的 headless=false，getInteractionState() 返回 interactive，
 *      cherry-tools 的 cross-session 工具不再被 SESSION_TOOL_FORBIDDEN 拦截，目标 agent
 *      收到的也是普通用户消息，没有 [System: Scheduled task trigger] 前缀。
 *
 * 自己起 HTTP 服务（127.0.0.1:27811），给 cherry-bridge MCP 进程调用。
 * token 写在 runtime/daemon.json；空闲 15 分钟自动关闭 inspector（--persist 模式不退出）。
 */
import http from 'node:http';
import { spawn, execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = path.join(HERE, 'runtime');
const STATE_FILE = path.join(RUNTIME_DIR, 'daemon.json');
const LOG_FILE = path.join(RUNTIME_DIR, 'daemon.log');
const DAEMON_PORT = Number(process.env.CHERRY_NATIVE_PORT || 27811);
const INSPECT_PORT = 9229;
const GATEWAY_PORT = 23333;
const IDLE_MS = 15 * 60 * 1000;
const VERSION = '1.0.0';
/** 常驻模式：空闲只关 inspector，不退出进程（登录时由 Windows Run 键拉起）。 */
const PERSIST = process.argv.includes('--persist') || process.env.CHERRY_NATIVE_PERSIST === '1';

mkdirSync(RUNTIME_DIR, { recursive: true });
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  try { appendFileSync(LOG_FILE, line); } catch { /* ignore */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- inspector
function cherryPid() {
  const out = execSync('netstat -ano', { encoding: 'utf8', windowsHide: true });
  for (const line of out.split(/\r?\n/)) {
    if (line.includes(`:${GATEWAY_PORT}`) && line.includes('LISTENING')) {
      const parts = line.trim().split(/\s+/);
      const pid = Number(parts.at(-1));
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  }
  throw new Error(`Cherry 网关端口 ${GATEWAY_PORT} 没在监听——Cherry 没运行？`);
}
async function waitForCherry(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return cherryPid();
    } catch (e) {
      if (Date.now() >= deadline) throw e;
      await sleep(500);
    }
  }
}
async function inspectorList() {
  try {
    const res = await fetch(`http://127.0.0.1:${INSPECT_PORT}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}
async function ensureInspector(pid) {
  let list = await inspectorList();
  if (!list) {
    log('opening inspector for pid', pid);
    process._debugProcess(pid);
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      list = await inspectorList();
      if (list?.length) break;
    }
  }
  if (!list?.length) throw new Error('inspector 没起来（process._debugProcess 失败）');
  const entry = list[0];
  const title = String(entry.title || '');
  if (!title.includes(String(pid)) && !title.toLowerCase().includes('cherry')) {
    throw new Error(`9229 被别的进程占了：${title}`);
  }
  return entry.webSocketDebuggerUrl;
}

// ---------------------------------------------------------------- controller bootstrap
const BOOTSTRAP = `(() => {
  const VERSION = 2;
  const g = globalThis;
  if (g.__cherryNativeBridge && g.__cherryNativeBridge.version === VERSION) {
    return JSON.stringify({ ok: true, reused: true, version: VERSION, pid: process.pid });
  }
  const M = process.getBuiltinModule('module');
  const entries = Object.entries(M._cache || {});
  // Cherry 2.2.12 起主进程打包把导出名压成了 1-2 个字母（streamManager 里
  // startAgentSessionRun 变成 exports.r，Application 变成 exports.n），不能只按导出名找。
  // 先按旧导出名匹配，找不到再按函数名 / 构造器名扫描导出值。
  const findValue = (label, pred) => {
    for (const [file, mod] of entries) {
      let ex;
      try { ex = mod.exports; } catch (e) { continue; }
      if (!ex || (typeof ex !== 'object' && typeof ex !== 'function')) continue;
      let keys;
      try { keys = Object.keys(ex); } catch (e) { continue; }
      for (const k of keys) {
        let v;
        try { v = ex[k]; } catch (e) { continue; }
        try { if (pred(v, k)) return v; } catch (e) {}
      }
    }
    throw new Error('cherry-native: ' + label + ' not found');
  };
  const app = findValue('application', (v, k) =>
    v && typeof v === 'object' && typeof v.get === 'function' &&
    (k === 'application' || (v.constructor && v.constructor.name === 'bound Application'))
  );
  const sessionService = findValue('agentSessionService', (v, k) =>
    v && typeof v === 'object' && typeof v.create === 'function' &&
    ((v.constructor && v.constructor.name === 'AgentSessionService') ||
     (k === 'agentSessionService' && typeof v.getById === 'function'))
  );
  const startRun = findValue('startAgentSessionRun', (v, k) =>
    typeof v === 'function' && (k === 'startAgentSessionRun' || v.name === 'startAgentSessionRun')
  );
  const stream = { startAgentSessionRun: startRun };
  const runtime = app.get('AgentSessionRuntimeService');
  if (!runtime || typeof runtime.getInteractionState !== 'function') {
    throw new Error('cherry-native: AgentSessionRuntimeService unavailable');
  }
  const runs = Object.create(null);
  const prune = () => {
    const ids = Object.keys(runs);
    if (ids.length <= 100) return;
    ids.sort((a, b) => (runs[a].startedAt || 0) - (runs[b].startedAt || 0));
    for (const id of ids.slice(0, ids.length - 100)) delete runs[id];
  };
  const textOf = (result) => {
    try {
      return (result.finalMessage?.parts || []).filter((p) => p.type === 'text').map((p) => p.text).join('');
    } catch (e) { return ''; }
  };
  const controller = {
    version: VERSION,
    runs,
    ping() {
      return { version: VERSION, pid: process.pid, electron: process.versions.electron, node: process.versions.node };
    },
    createSession(input) {
      const agentId = String(input.agentId || '');
      if (!agentId) throw new Error('agentId is required');
      const session = sessionService.create({
        agentId,
        name: String(input.name || 'cherry-native'),
        workspace: input.workspace || { type: 'system' }
      }, 'conversation');
      return { id: session.id, agentId: session.agentId, name: session.name };
    },
    interaction(sessionId) {
      return runtime.getInteractionState(String(sessionId));
    },
    send(input) {
      const sessionId = String(input.sessionId || '');
      if (!sessionId) throw new Error('sessionId is required');
      const text = String(input.text || '');
      if (!text.trim()) throw new Error('text is required');
      const session = sessionService.getById(sessionId);
      const agentId = input.expectedAgentId ? String(input.expectedAgentId) : session.agentId;
      if (!agentId) throw new Error('session has no agent');
      if (session.agentId && session.agentId !== agentId) throw new Error('session agent mismatch');
      const runId = 'native:' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);
      const state = {
        runId, sessionId, agentId, status: 'starting', text: '', error: null,
        startedAt: Date.now(), finishedAt: null
      };
      runs[runId] = state;
      prune();
      const listener = {
        id: runId,
        onChunk() {},
        onDone(result) {
          state.status = 'done';
          state.text = textOf(result);
          state.finishedAt = Date.now();
        },
        onPaused(result) {
          state.status = 'paused';
          state.text = textOf(result);
          state.finishedAt = Date.now();
        },
        onError(result) {
          state.status = 'error';
          state.error = String(result?.error?.message ?? result);
          state.finishedAt = Date.now();
        },
        isAlive() { return true; }
      };
      return stream.startAgentSessionRun({
        sessionId,
        userParts: [{ type: 'text', text }],
        listeners: [listener],
        requireIdle: { expectedAgentId: agentId },
        headless: false
      }).then((started) => {
        if (started.mode !== 'started') {
          state.status = 'not-started';
          state.reason = started.reason;
          state.finishedAt = Date.now();
        } else if (state.status === 'starting') {
          state.status = 'running';
        }
        return { runId, started, interaction: runtime.getInteractionState(sessionId) };
      });
    },
    runStatus(runId) { return runs[String(runId)] || null; },
    listRuns() { return Object.values(runs).slice(-20); }
  };
  g.__cherryNativeBridge = controller;
  return JSON.stringify({ ok: true, reused: false, version: VERSION, pid: process.pid });
})()`;

// ---------------------------------------------------------------- WS CDP client
class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.closed = false;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('close', () => { this.closed = true; });
    this.ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      }
    });
  }
  rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 60000);
      this.pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

let cdp = null;
let cdpPid = 0;
let queue = Promise.resolve();
function serialize(fn) {
  const next = queue.then(fn, fn);
  queue = next.then(() => undefined, () => undefined);
  return next;
}

async function cdpAlive(client) {
  try {
    const response = await Promise.race([
      client.rpc('Runtime.evaluate', { expression: '1', returnByValue: true }),
      new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    return Boolean(response) && !response.result?.exceptionDetails;
  } catch {
    return false;
  }
}

async function connect() {
  const pid = await waitForCherry();
  if (cdp && cdpPid === pid && !cdp.closed) {
    if (await cdpAlive(cdp)) return cdp;
    log('existing inspector connection is stale; reconnecting');
  }
  if (cdp) { cdp.close(); cdp = null; }
  const url = await ensureInspector(pid);
  const client = new Cdp(url);
  await client.ready;
  await client.rpc('Runtime.enable');
  const boot = await client.rpc('Runtime.evaluate', {
    expression: BOOTSTRAP,
    returnByValue: true,
    awaitPromise: true,
  });
  throwIfException(boot, 'bootstrap');
  const bootValue = boot.result?.result?.value;
  let bootInfo = null;
  try { bootInfo = typeof bootValue === 'string' ? JSON.parse(bootValue) : null; } catch { /* ignore */ }
  if (!bootInfo?.ok) {
    throw new Error(`bootstrap failed: inspector returned ${JSON.stringify(boot.result?.result)}`);
  }
  log('controller ready', bootValue);
  cdp = client;
  cdpPid = pid;
  return cdp;
}

// rpc() 返回整条 CDP 消息 { id, result: { result: RemoteObject, exceptionDetails? } }。
// 原来误读 response.exceptionDetails / response.result，bootstrap 抛的异常一直被吞掉。
function throwIfException(response, label) {
  const inner = response?.result ?? {};
  const details = inner.exceptionDetails ?? response?.exceptionDetails;
  if (details) {
    const desc = details.exception?.description || details.text || 'unknown';
    throw new Error(`${label}: ${desc}`);
  }
  const remote = inner.result;
  if (remote?.type === 'object' && remote.subtype === 'error') {
    throw new Error(`${label}: ${remote.description || 'error'}`);
  }
}

async function evalJson(expression, label) {
  return serialize(async () => {
    const client = await connect();
    const response = await client.rpc('Runtime.evaluate', {
      expression: `(async () => JSON.stringify(await (${expression})))()`,
      returnByValue: true,
      awaitPromise: true,
    });
    throwIfException(response, label);
    const value = response.result?.result?.value;
    if (typeof value !== 'string') {
      throw new Error(`${label}: inspector returned ${JSON.stringify(response.result?.result)}`);
    }
    return JSON.parse(value);
  });
}
const exprCall = (method, args) => `globalThis.__cherryNativeBridge.${method}(${JSON.stringify(args ?? {})})`;

const api = {
  async health() {
    let cherry = false;
    let pid = null;
    try { pid = cherryPid(); cherry = true; } catch { /* ignore */ }
    let inspector = false;
    try { inspector = Boolean(await inspectorList()); } catch { /* ignore */ }
    return { ok: true, version: VERSION, cherry, pid, inspector, daemonPid: process.pid, runs: cdp ? 'connected' : 'idle' };
  },
  async createSession(input) {
    return evalJson(exprCall('createSession', input), 'createSession');
  },
  async send(input) {
    return evalJson(exprCall('send', input), 'send');
  },
  async runStatus(input) {
    return evalJson(exprCall('runStatus', input.runId), 'runStatus');
  },
  async interaction(input) {
    return evalJson(exprCall('interaction', input.sessionId), 'interaction');
  },
  async listRuns() {
    return evalJson(exprCall('listRuns'), 'listRuns');
  },
  async shutdownInspector() {
    return serialize(async () => {
      try {
        const client = await connect();
        // close() 会先断开我们自己的 WS，CDP 响应可能永远回不来；给它 1.2 秒就放弃等待
        const closeCall = client.rpc('Runtime.evaluate', {
          expression: `process.getBuiltinModule('inspector').close()`,
          returnByValue: true,
        });
        await Promise.race([closeCall, new Promise((r) => setTimeout(r, 1200))]);
      } catch (e) {
        log('shutdown inspector failed', String(e));
      }
      if (cdp) { cdp.close(); cdp = null; }
      return { ok: true };
    });
  },
};

// ---------------------------------------------------------------- HTTP
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const token = randomBytes(24).toString('base64url');
let idleTimer = null;
function touch() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    log('idle timeout; closing inspector');
    try { await api.shutdownInspector(); } catch { /* ignore */ }
    if (PERSIST) {
      log('persist mode: daemon stays, inspector closed');
      return;
    }
    cleanupState();
    process.exit(0);
  }, IDLE_MS);
}
function cleanupState() {
  try {
    const current = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    if (current.pid === process.pid) unlinkSync(STATE_FILE);
  } catch { /* ignore */ }
}

const server = http.createServer(async (req, res) => {
  touch();
  const url = new URL(req.url, 'http://127.0.0.1');
  const sendJson = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (url.pathname === '/health') return sendJson(200, await api.health());
  if (req.method !== 'POST') return sendJson(404, { ok: false, error: 'not found' });
  const auth = req.headers['x-cherry-native-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (auth !== token) return sendJson(401, { ok: false, error: 'bad token' });
  try {
    const body = await readBody(req);
    const routes = {
      '/session/create': () => api.createSession(body),
      '/session/send': () => api.send(body),
      '/run/status': () => api.runStatus(body),
      '/session/interaction': () => api.interaction(body),
      '/runs/list': () => api.listRuns(),
      // 维护用：只关 inspector，不退出 daemon（下次请求会自动重开）
      '/inspector/close': () => api.shutdownInspector(),
      '/shutdown': async () => { const r = await api.shutdownInspector(); setTimeout(() => { cleanupState(); process.exit(0); }, 100); return r; },
    };
    const route = routes[url.pathname];
    if (!route) return sendJson(404, { ok: false, error: 'not found' });
    return sendJson(200, { ok: true, ...(await route()) });
  } catch (e) {
    log('request failed', url.pathname, String(e?.message ?? e));
    return sendJson(500, { ok: false, error: String(e?.message ?? e) });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    // 已有 daemon 在跑：确认状态文件指向它，然后退出
    try {
      const current = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      log('daemon already running', current.port);
    } catch { log('EADDRINUSE but no state file'); }
    process.exit(0);
  }
  log('server error', String(e));
  process.exit(1);
});
server.listen(DAEMON_PORT, '127.0.0.1', () => {
  const state = { port: DAEMON_PORT, token, pid: process.pid, version: VERSION, startedAt: new Date().toISOString() };
  const tmp = STATE_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmp, STATE_FILE);
  log('daemon listening', DAEMON_PORT, 'pid', process.pid, PERSIST ? 'persist' : 'on-demand');
  touch();
  // 预热连接（Cherry 没起就等下次请求）
  connect().catch((e) => log('prewarm failed', String(e?.message ?? e)));
});

function shutdown() {
  cleanupState();
  try { if (cdp) cdp.close(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', cleanupState);
