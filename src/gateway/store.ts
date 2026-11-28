import { DatabaseSync } from 'node:sqlite';
import type { BlockReason, Change, Job } from '../common.ts';
import type { Intake } from './webhook.ts';

export type Publication = {
  expected: string; changes: Change[]; created: number; branchIntent?: true; writeIntent?: true;
  commit?: string; pullIntent?: true; pullAttemptAt?: number; linked?: true; attempts: number; due: number;
};
export type Task = {
  key: string; repo: string; repoId: number; installation: number; issue: number; title: string;
  stage: 'queued' | 'running' | 'question' | 'blocked' | 'publishing' | 'published';
  job: Job; reason?: BlockReason; pull: number | null; head: string | null; session: string | null; worktree: string | null;
  turnCount: number; created: number; updated: number; dispatchRecorded?: true; publication?: Publication;
};
export type Outbox = { id: string; key: string; content: string; created: number; attempts: number };
export class StoreVersionError extends Error {}

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, data TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS inbox_due ON inbox(done,due);
      CREATE TABLE IF NOT EXISTS tasks (key TEXT PRIMARY KEY, repo TEXT NOT NULL, pull INTEGER, stage TEXT NOT NULL, due INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS task_pull ON tasks(repo,pull) WHERE pull IS NOT NULL;
      CREATE INDEX IF NOT EXISTS task_stage ON tasks(stage,due,updated);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, task_key TEXT NOT NULL, content TEXT NOT NULL, created INTEGER NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(done,due);
    `);
    try {
      this.atomic(() => {
        const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
        if (version === 1) return;
        if (version !== 0 || this.db.prepare('SELECT 1 FROM tasks LIMIT 1').get()
          || this.db.prepare('SELECT 1 FROM inbox WHERE done=0 LIMIT 1').get()
          || this.db.prepare('SELECT 1 FROM outbox WHERE done=0 LIMIT 1').get()) {
          throw new StoreVersionError('gateway database version has unowned or unsupported state');
        }
        this.db.exec('PRAGMA user_version = 1');
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close() { this.db.close(); }
  atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  accept(delivery: string, event: Intake | null, now: number): 'accepted' | 'duplicate' | 'full' {
    return this.atomic(() => {
      const duplicate = this.db.prepare('SELECT 1 FROM deliveries WHERE id=?').get(delivery);
      if (duplicate) return 'duplicate';
      if (event && this.db.prepare('SELECT 1 FROM inbox WHERE id=?').get(event.key)) return 'duplicate';
      if (event && Number(this.db.prepare('SELECT count(*) AS n FROM inbox WHERE done=0').get()?.n) >= 1_000) return 'full';
      if (event) this.db.prepare('INSERT INTO inbox(id,data,due) VALUES (?,?,?)').run(event.key, JSON.stringify(event), now);
      // Uninteresting signed deliveries have no side effects and need no retained inbox or delivery entry.
      if (event) this.db.prepare('INSERT INTO deliveries VALUES (?,?)').run(delivery, now);
      return 'accepted';
    });
  }
  incoming(now: number, routes: string) {
    const row = this.db.prepare(`SELECT data,attempts FROM inbox WHERE done=0 AND due<=?
      AND json_extract(data,'$.route') IN (SELECT value FROM json_each(?)) ORDER BY due,rowid LIMIT 1`).get(now, routes);
    return row && { event: JSON.parse(String(row.data)) as Intake, attempts: Number(row.attempts) };
  }
  settleIncoming(id: string, attempts: number, due: number, done: boolean) {
    // Erase issue/comment payload once handled; keep the semantic ID for deduplication.
    this.db.prepare("UPDATE inbox SET attempts=?,due=?,done=?,data=CASE WHEN ? THEN '{}' ELSE data END WHERE id=?")
      .run(attempts, due, Number(done), Number(done), id);
  }
  get(key: string): Task | undefined {
    return this.task(this.db.prepare('SELECT data FROM tasks WHERE key=?').get(key));
  }
  byPull(repo: string, pull: number): Task | undefined {
    return this.task(this.db.prepare('SELECT data FROM tasks WHERE repo=? AND pull=?').get(repo, pull));
  }
  first(stage: Task['stage'], routes: string, now = Number.MAX_SAFE_INTEGER): Task | undefined {
    return this.task(this.db.prepare(`SELECT data FROM tasks WHERE stage=? AND due<=?
      AND json_extract(data,'$.job.route') IN (SELECT value FROM json_each(?)) ORDER BY due,updated,key LIMIT 1`).get(stage, now, routes));
  }
  pending(routes: string): number {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM tasks WHERE stage IN ('queued','running','publishing')
      AND json_extract(data,'$.job.route') IN (SELECT value FROM json_each(?))`).get(routes)?.n);
  }
  paused(routes: string): boolean {
    return !!(this.db.prepare(`SELECT 1 FROM tasks WHERE COALESCE(json_extract(data,'$.job.route'),'')
      NOT IN (SELECT value FROM json_each(?)) LIMIT 1`).get(routes)
      || this.db.prepare(`SELECT 1 FROM inbox WHERE done=0 AND COALESCE(json_extract(data,'$.route'),'')
      NOT IN (SELECT value FROM json_each(?)) LIMIT 1`).get(routes));
  }
  private task(row: Record<string, unknown> | undefined): Task | undefined {
    return row && JSON.parse(String(row.data)) as Task;
  }
  put(task: Task) {
    this.db.prepare(`INSERT INTO tasks(key,repo,pull,stage,due,updated,data) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET pull=excluded.pull,stage=excluded.stage,due=excluded.due,updated=excluded.updated,data=excluded.data`)
      .run(task.key, task.repo, task.pull, task.stage, task.stage === 'publishing' ? task.publication!.due : task.updated,
        task.updated, JSON.stringify(task));
  }
  notify(task: Task, id: string, content: string, now: number) {
    this.db.prepare('INSERT OR IGNORE INTO outbox(id,task_key,content,created,due) VALUES (?,?,?,?,?)')
      .run(id, task.key, content, now, now);
  }
  outgoing(now: number, routes: string): Outbox | undefined {
    const r = this.db.prepare(`SELECT outbox.id,task_key,content,created,attempts FROM outbox
      JOIN tasks ON tasks.key=outbox.task_key WHERE done=0 AND outbox.due<=?
      AND json_extract(tasks.data,'$.job.route') IN (SELECT value FROM json_each(?))
      ORDER BY outbox.due,outbox.rowid LIMIT 1`).get(now, routes);
    return r && { id: String(r.id), key: String(r.task_key), content: String(r.content), created: Number(r.created), attempts: Number(r.attempts) };
  }
  settleOutgoing(id: string, attempts: number, due: number, done: boolean) {
    this.db.prepare("UPDATE outbox SET attempts=?,due=?,done=?,content=CASE WHEN ? THEN '' ELSE content END WHERE id=?")
      .run(attempts, due, Number(done), Number(done), id);
  }
}
