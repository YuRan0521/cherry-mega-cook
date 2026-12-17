/**
 * Shared configuration helpers.
 *
 * Cherry Studio is not a fixed-layout app: the data directory can be moved.
 * The bridge therefore accepts an explicit path first, then falls back to the
 * conventional per-OS location.
 */
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';

export function defaultCherryDataDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'CherryStudio', 'Data');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'CherryStudio', 'Data');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'CherryStudio', 'Data');
}

export function resolveDbPath({ mustExist = true } = {}) {
  const dbPath = process.env.CHERRY_DB
    || path.join(process.env.CHERRY_DATA_DIR || defaultCherryDataDir(), 'cherrystudio.sqlite');
  if (mustExist && !existsSync(dbPath)) {
    throw new Error(
      `Cherry database not found: ${dbPath}\n` +
      'Set CHERRY_DB to the full path of cherrystudio.sqlite, ' +
      'or CHERRY_DATA_DIR to the directory that contains it.'
    );
  }
  return dbPath;
}

export const GATEWAY_URL = (process.env.CHERRY_GATEWAY_URL || 'http://127.0.0.1:23333').replace(/\/+$/, '');

/** Optional .env file containing DEEPSEEK_API_KEY, used only by probe-gateway. */
export const DSH_ENV = process.env.CHERRY_DSH_ENV || '';
