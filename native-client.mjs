#!/usr/bin/env node
/** cherry-native-daemon 的客户端：按需拉起 daemon，调用它的 HTTP API。 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(HERE, 'runtime', 'daemon.json');
const DAEMON = path.join(HERE, 'native-daemon.mjs');
const DEFAULT_PORT = Number(process.env.CHERRY_NATIVE_PORT || 27811);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return null; }
}
async function healthOf(state, timeoutMs = 1500) {
  if (!state?.port || !state?.token) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${state.port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}
export function daemonDisabled() {
  return String(process.env.CHERRY_NATIVE_BRIDGE || '').toLowerCase() === 'off';
}
export async function ensureDaemon({ waitMs = 15000 } = {}) {
  if (daemonDisabled()) throw new Error('native bridge disabled by CHERRY_NATIVE_BRIDGE=off');
  const existing = readState();
  const live = await healthOf(existing);
  if (live?.ok) return existing;
  if (!existsSync(DAEMON)) throw new Error(`daemon 脚本不存在：${DAEMON}`);
  const child = spawn(process.execPath, [DAEMON], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: HERE,
    env: { ...process.env },
  });
  child.unref();
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(250);
    const state = readState();
    if (!state || state.port !== DEFAULT_PORT) continue;
    const h = await healthOf(state, 800);
    if (h?.ok) return state;
  }
  const state = readState();
  if (state) {
    const h = await healthOf(state, 800);
    if (h?.ok) return state;
  }
  throw new Error('native daemon 没起来；看 cherry-bridge/runtime/daemon.log');
}
export async function nativeCall(route, body = {}, { timeoutMs = 90000 } = {}) {
  let state = await ensureDaemon();
  const doCall = async () => {
    const res = await fetch(`http://127.0.0.1:${state.port}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cherry-native-token': state.token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok === false) {
      throw new Error(`${route} -> ${res.status}: ${data?.error ?? JSON.stringify(data)}`);
    }
    return data;
  };
  try {
    return await doCall();
  } catch (e) {
    // daemon 可能刚退出：重新 ensure 一次
    state = await ensureDaemon();
    return await doCall();
  }
}
export async function nativeHealth() {
  const state = await ensureDaemon();
  const res = await fetch(`http://127.0.0.1:${state.port}/health`, { signal: AbortSignal.timeout(3000) });
  return await res.json();
}
/** 只读：不拉起 daemon，只看看有没有现成的。 */
export async function nativeHealthLite() {
  const state = readState();
  if (!state) return { running: false };
  const h = await healthOf(state, 1200);
  return h ? { running: true, ...h } : { running: false, stale: true };
}
