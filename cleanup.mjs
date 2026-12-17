#!/usr/bin/env node
/**
 * 清理 cherry-bridge 在 Cherry 里留下的东西（默认只预览）：
 *   - 隐藏通道 job_schedule（metadata.bridge=true，名字 cherry-bridge · <agent>）
 *   - 锚点作业与桥作业（idempotency_key like 'cherry-bridge:%'）
 * 不删会话；agent_session.task_id 会因 job_schedule 删除而自动置空（FK on delete set null）。
 *
 * 用法：
 *   node cleanup.mjs            # 预览
 *   node cleanup.mjs --apply    # 真删（会先打印计数）
 */
import { DatabaseSync } from 'node:sqlite';
import { resolveDbPath } from './config.mjs';

const DB_PATH = resolveDbPath();
const apply = process.argv.includes('--apply');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout = 5000');
db.exec('PRAGMA foreign_keys = ON');

const schedules = db.prepare(`
  select id, name from job_schedule
  where type = 'agent.task' and name like 'cherry-bridge%'
`).all();
const jobs = db.prepare(`
  select id, status, queue from job where idempotency_key like 'cherry-bridge:%'
`).all();
const sessions = db.prepare(`
  select id, name from agent_session where task_id in (${schedules.map(() => '?').join(',') || 'null'})
`).all(...schedules.map((s) => s.id));

console.log(JSON.stringify({
  db: DB_PATH,
  schedules: schedules.length,
  jobs: jobs.reduce((acc, j) => ((acc[j.status] = (acc[j.status] ?? 0) + 1), acc), {}),
  sessions_bound: sessions.length,
  mode: apply ? 'apply' : 'dry-run',
}, null, 2));

if (!apply) {
  console.log('预览结束。确认后运行: node cleanup.mjs --apply');
  db.close();
  process.exit(0);
}

db.exec('BEGIN IMMEDIATE');
try {
  const delJobs = db.prepare(`delete from job where idempotency_key like 'cherry-bridge:%'`).run().changes;
  const delSchedules = db.prepare(`
    delete from job_schedule where type = 'agent.task' and name like 'cherry-bridge%'
  `).run().changes;
  db.exec('COMMIT');
  console.log('deleted', { delJobs, delSchedules });
} catch (e) {
  db.exec('ROLLBACK');
  throw e;
}
db.close();
