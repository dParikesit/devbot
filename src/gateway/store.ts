import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { BlockReason, Change, Job } from '../common.ts';
import type { IssueStatus, ProjectStatus } from './github.ts';
import type { Intake } from './webhook.ts';

export type Publication = {
  expected: string; changes: Change[]; created: number; branchIntent?: true; writeIntent?: true;
  commit?: string; tree?: string; pullIntent?: true; pullAttemptAt?: number; linked?: true; attempts: number; due: number;
};
export type Task = {
  key: string; repo: string; repoId: number; installation: number; issue: number; title: string;
  stage: 'queued' | 'running' | 'question' | 'blocked' | 'publishing' | 'published';
  job: Job; reason?: BlockReason; pull: number | null; head: string | null; session: string | null; worktree: string | null;
  turnCount: number; created: number; updated: number; creator?: string; dispatchRecorded?: true; publication?: Publication; publishedTree?: string;
};
type NoticeTarget = { repo: string; repoId: number; installation: number; issue: number; route: string };
export type Outbox = { id: string; key: string; target?: NoticeTarget; content: string; created: number; attempts: number };
type StatusTarget = 'issue' | 'project' | 'development';
type StatusWrite = { key: string; generation: string; request: string; attempts: number } & (
  { target: 'issue'; status: IssueStatus } | { target: 'project'; status: ProjectStatus } | { target: 'development'; status: 'inReview' }
);
type MergeCheck = { key: string; head: string; attempts: number; verified: boolean };
export type CleanupIntent = {
  id: string; key: string; pull: number; head: string; merged: number; tree: string | null;
  claimed: number; done: number; due: number; result: string | null;
};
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
        if (version === 4) return;
        if (version !== 3) {
          if (version !== 2 && version !== 1 && (version !== 0 || this.db.prepare('SELECT 1 FROM tasks LIMIT 1').get()
            || this.db.prepare('SELECT 1 FROM inbox WHERE done=0 LIMIT 1').get()
            || this.db.prepare('SELECT 1 FROM outbox WHERE done=0 LIMIT 1').get())) {
            throw new StoreVersionError('gateway database version has unowned or unsupported state');
          }
          if (version !== 2) this.db.exec(`
            ALTER TABLE outbox ADD COLUMN target TEXT;
            CREATE TABLE merge_checks (task_key TEXT PRIMARY KEY, head TEXT NOT NULL, due INTEGER NOT NULL,
              attempts INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0);
            CREATE INDEX merge_checks_due ON merge_checks(done,due);
          `);
          this.db.exec(`
            CREATE TABLE status_writes (task_key TEXT NOT NULL, target TEXT NOT NULL, generation TEXT NOT NULL,
              status TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0,
              PRIMARY KEY(task_key,target));
            CREATE INDEX status_writes_due ON status_writes(target,done,due);
          `);
          if (version === 2) this.db.exec(`
            INSERT INTO status_writes SELECT task_key,'issue',generation,status,due,attempts,done FROM issue_status;
            INSERT INTO status_writes(task_key,target,generation,status,due)
              SELECT task_key,'project',generation,status,due FROM issue_status WHERE done=0;
            DROP TABLE issue_status;
          `);
        }
        this.db.exec(`
          ALTER TABLE status_writes ADD COLUMN request TEXT NOT NULL DEFAULT '';
          CREATE TABLE cleanup_intents (id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, pull INTEGER NOT NULL,
            head TEXT NOT NULL, merged INTEGER NOT NULL, tree TEXT, claimed INTEGER NOT NULL DEFAULT 0,
            done INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, result TEXT);
          CREATE INDEX cleanup_due ON cleanup_intents(done,due);
          PRAGMA user_version = 4;
        `);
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
  notifyIntake(target: NoticeTarget, id: string, content: string, now: number) {
    this.db.prepare('INSERT OR IGNORE INTO outbox(id,task_key,target,content,created,due) VALUES (?,?,?,?,?,?)')
      .run(id, `${target.repo}:${target.issue}`, JSON.stringify(target), content, now, now);
  }
  outgoing(now: number, routes: string): Outbox | undefined {
    const r = this.db.prepare(`SELECT outbox.id,task_key,target,content,created,attempts FROM outbox
      LEFT JOIN tasks ON tasks.key=outbox.task_key WHERE done=0 AND outbox.due<=?
      AND COALESCE(json_extract(outbox.target,'$.route'),json_extract(tasks.data,'$.job.route')) IN (SELECT value FROM json_each(?))
      ORDER BY outbox.due,outbox.rowid LIMIT 1`).get(now, routes);
    return r && { id: String(r.id), key: String(r.task_key), target: typeof r.target === 'string' ? JSON.parse(r.target) as NoticeTarget : undefined,
      content: String(r.content), created: Number(r.created), attempts: Number(r.attempts) };
  }
  settleOutgoing(id: string, attempts: number, due: number, done: boolean) {
    this.db.prepare(`UPDATE outbox SET attempts=?,due=?,done=?,content=CASE WHEN ? THEN '' ELSE content END,
      target=CASE WHEN ? THEN NULL ELSE target END WHERE id=?`).run(attempts, due, Number(done), Number(done), Number(done), id);
  }

  wantStatus(task: Task, status: IssueStatus, now: number) {
    for (const target of ['issue', 'project'] as const) this.queueStatus(task.key, target, `${task.job.id}:${status}`, status, now);
  }
  private queueStatus(key: string, target: StatusTarget, generation: string, status: ProjectStatus, now: number) {
    this.db.prepare(`INSERT INTO status_writes(task_key,target,generation,status,due) VALUES (?,?,?,?,?)
      ON CONFLICT(task_key,target) DO UPDATE SET generation=excluded.generation,
      status=excluded.status,due=excluded.due,attempts=0,done=0,request=''
      WHERE status_writes.generation<>excluded.generation AND status_writes.status<>'done'`).run(key, target, generation, status, now);
  }
  wantDevelopmentLink(task: Task, head: string, now: number) {
    this.queueStatus(task.key, 'development', head, 'inReview', now);
  }
  reapplyProject(key: string, request: string, now: number): ProjectStatus | undefined {
    // A completed native row from a pre-Projects database has no Project row.
    // Never infer an open Project status from it once a merge has been recorded.
    this.db.prepare(`INSERT OR IGNORE INTO status_writes(task_key,target,generation,status,due)
      SELECT task_key,'project',generation,status,? FROM status_writes
      WHERE task_key=? AND target='issue' AND NOT EXISTS (SELECT 1 FROM merge_checks WHERE task_key=?)`).run(now, key, key);
    return this.db.prepare(`UPDATE status_writes SET request=?,due=?,attempts=0,done=0
      WHERE task_key=? AND target='project' RETURNING status`).get(request, now, key)?.status as ProjectStatus | undefined;
  }
  statusWrite(target: StatusTarget, now: number, routes: string): StatusWrite | undefined {
    const r = this.db.prepare(`SELECT s.* FROM status_writes s JOIN tasks ON tasks.key=s.task_key
      WHERE s.target=? AND s.done=0 AND s.due<=?
      AND json_extract(tasks.data,'$.job.route') IN (SELECT value FROM json_each(?))
      AND (s.status='done' OR NOT EXISTS (SELECT 1 FROM merge_checks m WHERE m.task_key=s.task_key))
      ORDER BY s.due,s.rowid LIMIT 1`).get(target, now, routes);
    return r && { key: String(r.task_key), generation: String(r.generation), request: String(r.request),
      attempts: Number(r.attempts), ...(target === 'development' ? { target, status: 'inReview' }
        : target === 'issue' ? { target, status: r.status as IssueStatus } : { target, status: r.status as ProjectStatus }) };
  }
  currentStatus(item: StatusWrite): boolean {
    return !!this.db.prepare(`SELECT 1 FROM status_writes s WHERE task_key=? AND target=? AND generation=? AND request=? AND done=0
      AND (s.status='done' OR NOT EXISTS (SELECT 1 FROM merge_checks m WHERE m.task_key=s.task_key))`)
      .get(item.key, item.target, item.generation, item.request);
  }
  settleStatus(item: StatusWrite, attempts: number, due: number, done: boolean) {
    this.db.prepare('UPDATE status_writes SET attempts=?,due=?,done=? WHERE task_key=? AND target=? AND generation=? AND request=?')
      .run(attempts, due, Number(done), item.key, item.target, item.generation, item.request);
  }

  wantMerge(task: Task, head: string, now: number, verified = false) {
    this.db.prepare(`INSERT INTO merge_checks(task_key,head,due,verified) VALUES (?,?,?,?)
      ON CONFLICT(task_key) DO UPDATE SET head=excluded.head,due=excluded.due,attempts=0,verified=excluded.verified
      WHERE merge_checks.done=0 AND merge_checks.verified=0 AND (merge_checks.head<>excluded.head OR excluded.verified=1)`)
      .run(task.key, head, now, Number(verified));
  }
  mergeCheck(now: number, routes: string): MergeCheck | undefined {
    const r = this.db.prepare(`SELECT merge_checks.* FROM merge_checks JOIN tasks ON tasks.key=merge_checks.task_key
      WHERE merge_checks.done=0 AND merge_checks.due<=?
      AND json_extract(tasks.data,'$.job.route') IN (SELECT value FROM json_each(?))
      ORDER BY merge_checks.due,merge_checks.rowid LIMIT 1`).get(now, routes);
    return r && { key: String(r.task_key), head: String(r.head), attempts: Number(r.attempts), verified: r.verified === 1 };
  }
  verifyMerge(item: MergeCheck): boolean {
    return this.db.prepare('UPDATE merge_checks SET verified=1 WHERE task_key=? AND head=? AND done=0')
      .run(item.key, item.head).changes === 1;
  }
  mergeVerified(item: MergeCheck): boolean {
    return !!this.db.prepare('SELECT 1 FROM merge_checks WHERE task_key=? AND head=? AND verified=1 AND done=0').get(item.key, item.head);
  }
  discardMerge(item: MergeCheck) {
    this.db.prepare('DELETE FROM merge_checks WHERE task_key=? AND head=? AND verified=0 AND done=0').run(item.key, item.head);
  }
  settleMerge(item: MergeCheck, attempts: number, due: number, done: boolean) {
    this.db.prepare('UPDATE merge_checks SET attempts=?,due=?,done=? WHERE task_key=? AND head=? AND done=0')
      .run(attempts, due, Number(done), item.key, item.head);
  }
  completeMerge(item: MergeCheck, now: number) {
    this.atomic(() => {
      this.settleMerge(item, item.attempts, now, true);
      this.queueStatus(item.key, 'project', `merge:${item.head}`, 'done', now);
    });
  }

  wantCleanup(task: Task, pull: number, head: string, merged: boolean, now: number) {
    return this.db.prepare(`INSERT INTO cleanup_intents(id,key,pull,head,merged,due) VALUES (?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET id=excluded.id,pull=excluded.pull,head=excluded.head,merged=excluded.merged,
      tree=NULL,done=0,due=excluded.due,result=NULL
      WHERE cleanup_intents.claimed=0 AND (cleanup_intents.head<>excluded.head OR cleanup_intents.pull<>excluded.pull
        OR cleanup_intents.merged<excluded.merged)`)
      .run(randomUUID(), task.key, pull, head, Number(merged), now).changes === 1;
  }
  cleanup(id: string): CleanupIntent | undefined {
    return this.db.prepare('SELECT * FROM cleanup_intents WHERE id=?').get(id) as CleanupIntent | undefined;
  }
  nextCleanup(now: number, routes: string): CleanupIntent | undefined {
    return this.db.prepare(`SELECT c.* FROM cleanup_intents c JOIN tasks t ON t.key=c.key
      WHERE c.done=0 AND c.due<=? AND t.stage IN ('published','blocked') AND json_extract(t.data,'$.publication') IS NULL
      AND json_extract(t.data,'$.job.route') IN (SELECT value FROM json_each(?)) ORDER BY c.due,c.rowid LIMIT 1`)
      .get(now, routes) as CleanupIntent | undefined;
  }
  cleanupClaimed(key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM cleanup_intents WHERE key=? AND claimed=1').get(key);
  }
  pinCleanupTree(id: string, tree: string) {
    this.db.prepare('UPDATE cleanup_intents SET tree=? WHERE id=? AND done=0').run(tree, id);
  }
  claimCleanup(id: string) {
    return this.db.prepare('UPDATE cleanup_intents SET claimed=1 WHERE id=? AND done=0').run(id).changes === 1;
  }
  releaseCleanup(id: string, due: number) {
    this.db.prepare(`UPDATE cleanup_intents SET id=?,claimed=0,done=0,due=?,result='local-removal-rolled-back'
      WHERE id=?`).run(randomUUID(), due, id);
  }
  settleCleanup(id: string, result: string, due: number, done: boolean) {
    this.db.prepare('UPDATE cleanup_intents SET result=?,due=?,done=? WHERE id=? AND done=0')
      .run(result, due, Number(done), id);
  }
}
