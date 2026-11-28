import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { blockedReasons, directory, nonce, positiveId, questionText, sessionId } from '../common.ts';
import type { BlockReason, Change, Job } from '../common.ts';
import { digest, revision } from '../control.ts';
import type { IssueStatus, ProjectStatus } from './github.ts';
import type { Intake } from './webhook.ts';
import type { ApprovalIssueIdentity } from '../approval-github.ts';

export type Publication = {
  expected: string; changes: Change[]; created: number; branchIntent?: true; writeIntent?: true; plainCommitMessage?: true;
  commit?: string; tree?: string; pullIntent?: true; pullAttemptAt?: number; linked?: true; attempts: number; due: number;
};
export type MergeRecovery = {
  turn: string; tree?: string; write?: { expected: string; message: string; changes: Change[] };
};
export type Task = {
  key: string; repo: string; repoId: number; installation: number; issue: number; title: string;
  issueIdentity?: ApprovalIssueIdentity;
  approvalIssueClosed?: true;
  stage: 'queued' | 'running' | 'question' | 'blocked' | 'publishing' | 'published';
  job: Job; reason?: BlockReason; pull: number | null; head: string | null; session: string | null; worktree: string | null;
  turnCount: number; created: number; updated: number; creator?: string; dispatchRecorded?: true; publication?: Publication; publishedTree?: string;
  review?: { pull: number; head: string; open: boolean; generation: string; updatedAt?: number; closedAt?: number };
  reopenVeto?: { pull: number; at: number | null };
  abandonedPublication?: { pull: number | null; head?: string; proof: MergeRecovery };
};
type NoticeTarget = { repo: string; repoId: number; installation: number; issue: number; route: string };
export type Outbox = { id: string; key: string; target?: NoticeTarget; content: string; created: number; attempts: number };
type StatusTarget = 'issue' | 'project' | 'development';
type StatusWrite = { key: string; generation: string; request: string; attempts: number } & (
  { target: 'issue'; status: IssueStatus } | { target: 'project'; status: ProjectStatus } | { target: 'development'; status: 'inReview' }
);
export type MergeCheck = { key: string; pull: number; head: string; priorHead: string | null; attempts: number; verified: boolean;
  closeHistory: string | null; closeSent: boolean; mergedAt: number | null; recovery: MergeRecovery | null };
export type CleanupIntent = {
  id: string; key: string; pull: number; head: string; merged: number; tree: string | null;
  claimed: number; done: number; due: number; result: string | null;
};
export type TurnReservation = {
  id: string; task_key: string; repo_id: number; issue: number; route: string; instance: string | null;
  negotiated: number; complete: number; receipt: string | null;
};
export class StoreVersionError extends Error {}

// These four reasons were also used by v6 gateway code outside report handling.
// A publication-failure notice proves completion but does not identify a payload.
const legacyWorkerBlocks = new Set(Object.keys(blockedReasons).filter((reason) =>
  !['base-branch-missing', 'base-refresh-failed', 'stale-pull', 'publish-failed'].includes(reason)));
const legacyPublicationNotices = ['published', 'review-ready', 'publication-delay', 'publication-retry-requested', 'publish-failed'];
function legacyQuestionReceipt(id: string, notice: unknown): string | null {
  if (typeof notice !== 'string') return null;
  const match = /^Devbot needs clarification:\n\n([^\n]+)\n\nReply with `@[a-z0-9-]+ answer ([a-f0-9-]{36}) your answer`\.$/.exec(notice);
  if (!match || match[2] !== id || !questionText.safeParse(match[1]).success) return null;
  return digest({ id, kind: 'question', question: match[1] });
}

// While an exact signed unmerged close is waiting on REST, an earlier review
// intent is provisional. A bound newer turn's status is independent of it.
const statusMayWrite = `(
  s.target='development' OR s.status='done' OR (
    NOT EXISTS (SELECT 1 FROM merge_checks m WHERE m.task_key=s.task_key AND (m.verified=1 OR m.done=0))
    AND (s.status<>'inReview' OR NOT EXISTS (
      SELECT 1 FROM inbox i WHERE i.done=0 AND json_extract(i.data,'$.kind')='pull-closed'
      AND json_extract(i.data,'$.merged')=0 AND json_extract(i.data,'$.number')=tasks.pull
      AND json_extract(i.data,'$.route')=json_extract(tasks.data,'$.job.route')
      AND json_extract(i.data,'$.base')=json_extract(tasks.data,'$.job.base')
      AND json_extract(i.data,'$.branch')=json_extract(tasks.data,'$.job.branch')
      AND json_extract(i.data,'$.head')=json_extract(tasks.data,'$.head')
      AND COALESCE(json_extract(i.data,'$.updatedAt') >= json_extract(tasks.data,'$.review.updatedAt'),1)
    ))
  )
)`;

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
        if (version === 8) return;
        if (version !== 7) {
          if (version !== 6) this.upgradeClosure(version);
          this.upgradeTurns();
        }
        this.upgradeApprovals();
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private upgradeApprovals() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approval_policies (
        repo_id INTEGER PRIMARY KEY, revision TEXT NOT NULL, epoch TEXT, generation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS permission_approvals (
        ref TEXT PRIMARY KEY, turn TEXT NOT NULL, repo_id INTEGER NOT NULL, generation TEXT NOT NULL,
        offer TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('open','staged','claimed','closed')),
        comment TEXT, check_id TEXT, decision TEXT CHECK(decision IN ('allow','deny')), outcome TEXT
      );
      CREATE INDEX IF NOT EXISTS permission_approval_turn ON permission_approvals(turn);
      CREATE INDEX IF NOT EXISTS permission_approval_policy ON permission_approvals(repo_id,generation);
      CREATE INDEX IF NOT EXISTS permission_approval_expiry ON permission_approvals(expires) WHERE state<>'closed';
      PRAGMA user_version = 8;
    `);
  }
  private upgradeClosure(version: unknown) {
    if (version !== 5) {
      if (version !== 4) this.upgradeCleanup(version);
      this.db.exec(`
        DROP INDEX merge_checks_due;
        ALTER TABLE merge_checks RENAME TO old_merge_checks;
        CREATE TABLE merge_checks (task_key TEXT NOT NULL, pull INTEGER NOT NULL, head TEXT NOT NULL, due INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0,
          prior_head TEXT, close_history TEXT, PRIMARY KEY(task_key,pull,head));
        CREATE INDEX merge_checks_due ON merge_checks(done,due);
        INSERT INTO merge_checks(task_key,pull,head,due,attempts,verified,done,prior_head)
          SELECT task_key,tasks.pull,head,old_merge_checks.due,attempts,verified,done,json_extract(tasks.data,'$.head')
          FROM old_merge_checks JOIN tasks ON tasks.key=task_key WHERE tasks.pull IS NOT NULL;
        DROP TABLE old_merge_checks;
        UPDATE outbox SET content='Devbot verified the published changes. Use Development to find the pull request.'
          WHERE done=0 AND id GLOB '*:published' AND content LIKE '%https://github.com/%';
      `);
    }
    this.db.exec(`
      ALTER TABLE merge_checks ADD COLUMN recovery TEXT;
      ALTER TABLE merge_checks ADD COLUMN merged_at INTEGER;
      ALTER TABLE merge_checks ADD COLUMN close_sent INTEGER NOT NULL DEFAULT 0;
    `);
  }
  private upgradeTurns() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS turn_reservations (
        id TEXT PRIMARY KEY, task_key TEXT NOT NULL, repo_id INTEGER NOT NULL, issue INTEGER NOT NULL,
        route TEXT NOT NULL, instance TEXT, offered INTEGER NOT NULL, negotiated INTEGER NOT NULL DEFAULT 0,
        complete INTEGER NOT NULL DEFAULT 0, receipt TEXT
      );
      CREATE INDEX IF NOT EXISTS live_turn_repo ON turn_reservations(repo_id,issue) WHERE complete=0;
      CREATE INDEX IF NOT EXISTS live_turn_worker ON turn_reservations(instance,offered) WHERE complete=0;
    `);
    const insert = this.db.prepare(`INSERT OR IGNORE INTO turn_reservations
      (id,task_key,repo_id,issue,route,offered,complete,receipt) VALUES (?,?,?,?,?,?,?,?)`);
    const rows = this.db.prepare(`SELECT t.data, n.content AS notice FROM tasks t
      LEFT JOIN outbox n ON n.task_key=t.key AND n.id = json_extract(t.data,'$.job.id') || ':' ||
        CASE WHEN t.stage='question' THEN 'question' ELSE json_extract(t.data,'$.reason') END
      WHERE t.stage<>'queued' AND json_type(t.data,'$.job.id')='text' AND json_type(t.data,'$.job.route')='text'
      AND json_type(t.data,'$.repoId')='integer' AND json_type(t.data,'$.issue')='integer'`);
    for (const row of rows.iterate()) {
      const task = this.task(row)!;
      const id = task.job.id;
      let receipt: string | null = null;
      if (task.publication && (task.stage === 'publishing' || task.reason === 'publish-failed')) {
        const { expected, changes } = task.publication;
        receipt = digest({ id, kind: 'ready', expected, changes });
      } else if (task.stage === 'question') {
        receipt = legacyQuestionReceipt(id, row.notice);
      } else if (task.stage === 'blocked') {
        const reason = task.reason;
        if (reason && legacyWorkerBlocks.has(reason) && typeof row.notice === 'string') receipt = digest({ id, kind: 'blocked', reason });
        else if (reason !== 'publish-failed' && task.abandonedPublication?.proof.turn !== id) continue;
      }
      insert.run(id, task.key, task.repoId, task.issue, task.job.route, task.updated, Number(task.stage !== 'running'), receipt);
    }
    this.backfillSupersededTurns();
    this.db.exec('PRAGMA user_version = 7');
  }

  private backfillSupersededTurns() {
    // A v6 successor replaced the job in place. Answers and revisions kept
    // its route and binding; relabelling was allowed only on the same route.
    // The durable outbox key survives delivery even when its message is erased.
    const rows = this.db.prepare(`WITH notices AS (
      SELECT substr(id,1,36) AS turn, substr(id,38) AS suffix, task_key, content, created FROM outbox
      WHERE target IS NULL AND substr(id,37,1)=':' AND substr(id,38) IN (SELECT value FROM json_each(?))
    )
    SELECT n.*, json_extract(t.data,'$.repoId') AS repo_id, json_extract(t.data,'$.issue') AS issue,
      json_extract(t.data,'$.job.route') AS route, json_extract(t.data,'$.session') AS session,
      json_extract(t.data,'$.worktree') AS worktree,
      EXISTS (SELECT 1 FROM outbox b WHERE b.id=n.turn || ':started' AND b.task_key=t.key AND b.target IS NULL)
        AND json_extract(t.data,'$.job.session')=json_extract(t.data,'$.session')
        AND json_extract(t.data,'$.job.worktree')=json_extract(t.data,'$.worktree') AS bound
    FROM notices n JOIN tasks t ON t.key=n.task_key
    WHERE n.turn<>json_extract(t.data,'$.job.id') AND t.key=json_extract(t.data,'$.key')
      AND t.repo=json_extract(t.data,'$.repo') AND t.repo=json_extract(t.data,'$.job.repo')
      AND t.key=t.repo || ':' || json_extract(t.data,'$.issue')
      AND json_extract(t.data,'$.issue')=json_extract(t.data,'$.job.issue')
      AND json_type(t.data,'$.installation')='integer' AND json_extract(t.data,'$.installation')>0`);
    const insert = this.db.prepare(`INSERT OR IGNORE INTO turn_reservations
      (id,task_key,repo_id,issue,route,offered,complete,receipt) VALUES (?,?,?,?,?,?,1,?)`);
    const suffixes = JSON.stringify(['question', ...legacyPublicationNotices, ...legacyWorkerBlocks]);
    for (const row of rows.iterate(suffixes)) {
      const id = String(row.turn), suffix = String(row.suffix);
      const repo = positiveId.safeParse(row.repo_id), issue = positiveId.safeParse(row.issue), route = revision.safeParse(row.route);
      if (!nonce.safeParse(id).success || !repo.success || !issue.success || !route.success) continue;
      const blocked = legacyWorkerBlocks.has(suffix);
      if (!blocked && (row.bound !== 1 || !sessionId.safeParse(row.session).success || !directory.safeParse(row.worktree).success)) continue;
      const receipt = blocked ? digest({ id, kind: 'blocked', reason: suffix })
        : suffix === 'question' ? legacyQuestionReceipt(id, row.content) : null;
      insert.run(id, String(row.task_key), repo.data, issue.data, route.data, Number(row.created), receipt);
    }
  }

  private upgradeCleanup(version: unknown) {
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
    `);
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
      if (event) {
        this.db.prepare('INSERT INTO inbox(id,data,due) VALUES (?,?,?)').run(event.key, JSON.stringify(event), now);
        if (event.kind === 'pull-reopened') this.recordReopenSignal(event);
        if (event.kind === 'approval-issue-closed') {
          // A signed closure fences older references even if GitHub REST is lagging
          // or the original issue reopens before the next claim poll.
          const task = this.get(`${event.repo}:${event.number}`);
          if (task && task.repoId === event.repoId && task.installation === event.installation && task.job.route === event.route
            && task.issueIdentity?.id === event.issueIdentity.id && task.issueIdentity.node_id === event.issueIdentity.node_id
            && (task.stage === 'queued' || task.stage === 'running') && task.created < event.closedAt + 1_000) {
            task.approvalIssueClosed = true;
            this.put(task);
            this.db.prepare("UPDATE permission_approvals SET state='closed',comment=NULL WHERE turn=? AND state<>'closed'").run(task.job.id);
          }
        }
      }
      // Uninteresting signed deliveries have no side effects and need no retained inbox or delivery entry.
      if (event) this.db.prepare('INSERT INTO deliveries VALUES (?,?)').run(delivery, now);
      return 'accepted';
    });
  }
  recordReopenSignal(event: Extract<Intake, { kind: 'pull-reopened' }>) {
    const task = this.byPull(event.repo, event.number);
    if (!task || task.repoId !== event.repoId || task.installation !== event.installation || task.job.route !== event.route
      || task.job.branch !== event.branch || task.job.base !== event.base
      || (task.head !== event.head && task.publication?.commit !== event.head) || this.hasVerifiedMerge(task.key)) return;
    const review = task.review?.pull === event.number ? task.review : undefined;
    const observedAt = review?.closedAt ?? review?.updatedAt;
    if (event.updatedAt !== undefined && observedAt !== undefined
      && (event.updatedAt < observedAt || (event.updatedAt === observedAt && review?.open))) return;
    // The exact signed binding can veto an older close. It cannot establish
    // current OPEN state or queue review without the usual REST verification.
    this.vetoPullClose(task, event.updatedAt);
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
      AND json_extract(data,'$.job.route') IN (SELECT value FROM json_each(?))
      AND (stage<>'publishing' OR NOT EXISTS (SELECT 1 FROM merge_checks m WHERE m.task_key=tasks.key
        AND m.done=0 AND (m.verified=1 OR json_extract(m.recovery,'$.turn')=json_extract(tasks.data,'$.job.id'))))
      ORDER BY due,updated,key LIMIT 1`).get(stage, now, routes));
  }
  pinTurnOwners(repositories: string) {
    // Old rows carry the route fingerprint but have no explicit instance. A
    // changed mapping is not evidence of the prior owner.
    this.db.prepare(`UPDATE turn_reservations AS r
      SET instance = (SELECT json_extract(value,'$.instance') FROM json_each(?)
        WHERE json_extract(value,'$.route')=r.route AND json_extract(value,'$.id')=r.repo_id)
      WHERE r.instance IS NULL`).run(repositories);
  }
  turnReservation(id: string): TurnReservation | undefined {
    return this.db.prepare('SELECT * FROM turn_reservations WHERE id=?').get(id) as TurnReservation | undefined;
  }
  workerReservations(instance: string, negotiatedOnly = false): number {
    // An unpinned legacy reservation could belong to this worker. Count it
    // against finite caps instead of guessing from the current repo mapping.
    return Number(this.db.prepare(`SELECT count(*) AS n FROM turn_reservations
      WHERE complete=0 AND (instance=? OR instance IS NULL) AND (?=0 OR negotiated=1)`)
      .get(instance, Number(negotiatedOnly))?.n);
  }
  undisclosedTurn(instance: string, routes: string, owned: string): Task | undefined {
    return this.task(this.db.prepare(`SELECT t.data FROM turn_reservations r JOIN tasks t ON t.key=r.task_key
      WHERE r.instance=? AND r.complete=0 AND t.stage='running'
      AND r.id=json_extract(t.data,'$.job.id') AND r.route=json_extract(t.data,'$.job.route')
      AND r.repo_id=json_extract(t.data,'$.repoId') AND r.issue=json_extract(t.data,'$.issue')
      AND r.route IN (SELECT value FROM json_each(?)) AND r.id NOT IN (SELECT value FROM json_each(?))
      ORDER BY r.offered,r.rowid LIMIT 1`).get(instance, routes, owned));
  }
  queuedTurn(limits: string, now: number): Task | undefined {
    return this.task(this.db.prepare(`SELECT t.data FROM tasks t JOIN json_each(?) AS limits
      ON json_extract(limits.value,'$.route')=json_extract(t.data,'$.job.route')
      AND json_extract(limits.value,'$.id')=json_extract(t.data,'$.repoId')
      WHERE t.stage='queued' AND t.due<=?
      AND (SELECT count(*) FROM turn_reservations r WHERE r.complete=0
        AND r.repo_id=json_extract(t.data,'$.repoId')) < json_extract(limits.value,'$.maxConcurrentTurns')
      AND NOT EXISTS (SELECT 1 FROM turn_reservations r WHERE r.complete=0
        AND r.repo_id=json_extract(t.data,'$.repoId') AND r.issue=json_extract(t.data,'$.issue'))
      AND NOT EXISTS (SELECT 1 FROM cleanup_intents c JOIN tasks ct ON ct.key=c.key WHERE c.claimed=1
        AND json_extract(ct.data,'$.repoId')=json_extract(t.data,'$.repoId')
        AND json_extract(ct.data,'$.issue')=json_extract(t.data,'$.issue'))
      ORDER BY t.due,t.updated,t.key LIMIT 1`).get(limits, now));
  }
  issueHasReservation(task: Task): boolean {
    return !!this.db.prepare('SELECT 1 FROM turn_reservations WHERE repo_id=? AND issue=? AND complete=0 LIMIT 1')
      .get(task.repoId, task.issue);
  }
  reserveTurn(task: Task, instance: string, negotiated: boolean) {
    this.db.prepare(`INSERT INTO turn_reservations (id,task_key,repo_id,issue,route,instance,offered,negotiated)
      VALUES (?,?,?,?,?,?,?,?)`).run(task.job.id, task.key, task.repoId, task.issue, task.job.route, instance, task.updated, Number(negotiated));
  }
  negotiateTurn(id: string) {
    this.db.prepare('UPDATE turn_reservations SET negotiated=1 WHERE id=? AND complete=0 AND negotiated=0').run(id);
  }
  completeTurn(id: string, receipt: string) {
    this.db.prepare('UPDATE turn_reservations SET complete=1,receipt=? WHERE id=? AND complete=0').run(receipt, id);
    this.db.prepare("UPDATE permission_approvals SET state='closed',comment=NULL WHERE turn=? AND state<>'closed'").run(id);
  }
  pending(routes: string): number {
    return Number(this.db.prepare(`WITH mapped AS (
        SELECT json_extract(data,'$.job.id') AS id FROM tasks WHERE stage IN ('queued','running','publishing')
        AND json_extract(data,'$.job.route') IN (SELECT value FROM json_each(?))
      ) SELECT (SELECT count(*) FROM mapped) +
        (SELECT count(*) FROM turn_reservations r WHERE r.complete=0 AND NOT EXISTS (SELECT 1 FROM mapped WHERE id=r.id)) AS n`)
      .get(routes)?.n);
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
  currentNotice(post: Outbox): boolean {
    return !!this.db.prepare('SELECT 1 FROM outbox WHERE id=? AND done=0 AND attempts=?').get(post.id, post.attempts);
  }
  settleOutgoing(post: Outbox, attempts: number, due: number, done: boolean) {
    this.db.prepare(`UPDATE outbox SET attempts=?,due=?,done=?,content=CASE WHEN ? THEN '' ELSE content END,
      target=CASE WHEN ? THEN NULL ELSE target END WHERE id=? AND done=0 AND attempts=?`)
      .run(attempts, due, Number(done), Number(done), Number(done), post.id, post.attempts);
  }
  cancelNotice(id: string) {
    this.db.prepare("UPDATE outbox SET done=1,content='' WHERE id=? AND done=0").run(id);
  }
  legacyPullNotices(key: string) {
    return this.db.prepare("SELECT id,created FROM outbox WHERE task_key=? AND id GLOB '*:published' ORDER BY created")
      .all(key).map((row) => ({ id: String(row.id), created: Number(row.created) }));
  }

  wantStatus(task: Task, status: IssueStatus, now: number, generation = `${task.job.id}:${status}`) {
    for (const target of ['issue', 'project'] as const) this.queueStatus(task.key, target, generation, status, now);
  }
  vetoPullClose(task: Task, at: number | undefined) {
    if (task.pull === null) return;
    const prior = task.reopenVeto?.pull === task.pull ? task.reopenVeto.at : undefined;
    const until = prior === null || at === undefined ? null : Math.max(at, prior ?? at);
    if (prior === until) return;
    task.reopenVeto = { pull: task.pull, at: until };
    this.put(task);
    this.db.prepare(`DELETE FROM status_writes WHERE task_key=? AND target IN ('issue','project')
      AND status='todo' AND generation=?`).run(task.key, task.review?.generation ?? '');
  }
  pendingReopen(task: Task, pull: number, head: string, closedAt: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM inbox WHERE done=0 AND json_extract(data,'$.kind')='pull-reopened'
      AND json_extract(data,'$.route')=? AND json_extract(data,'$.number')=?
      AND json_extract(data,'$.base')=? AND json_extract(data,'$.branch')=?
      AND json_extract(data,'$.head') IN (?,?,?)
      AND COALESCE(json_extract(data,'$.updatedAt')>=?,1) LIMIT 1`)
      .get(task.job.route, pull, task.job.base, task.job.branch, head, task.head, task.publication?.commit ?? null, closedAt);
  }
  private queueStatus(key: string, target: StatusTarget, generation: string, status: ProjectStatus, now: number) {
    this.db.prepare(`INSERT INTO status_writes(task_key,target,generation,status,due) VALUES (?,?,?,?,?)
      ON CONFLICT(task_key,target) DO UPDATE SET generation=excluded.generation,
      status=excluded.status,due=excluded.due,attempts=0,done=0,request=''
      WHERE status_writes.generation<>excluded.generation AND status_writes.status<>'done'`).run(key, target, generation, status, now);
  }
  wantDevelopmentLink(task: Task, now: number) {
    this.queueStatus(task.key, 'development', randomUUID(), 'inReview', now);
  }
  reapplyProject(key: string, request: string, now: number): ProjectStatus | undefined {
    // A completed native row from a pre-Projects database has no Project row.
    // Never infer an open Project status from it once a merge has been recorded.
    this.db.prepare(`INSERT OR IGNORE INTO status_writes(task_key,target,generation,status,due)
      SELECT task_key,'project',generation,status,? FROM status_writes
      WHERE task_key=? AND target='issue' AND NOT EXISTS (
        SELECT 1 FROM merge_checks WHERE task_key=? AND (verified=1 OR done=0))`).run(now, key, key);
    return this.db.prepare(`UPDATE status_writes SET request=?,due=?,attempts=0,done=0
      WHERE task_key=? AND target='project' AND (status='done' OR NOT EXISTS (
        SELECT 1 FROM merge_checks m WHERE m.task_key=status_writes.task_key AND (m.verified=1 OR m.done=0)))
      RETURNING status`).get(request, now, key)?.status as ProjectStatus | undefined;
  }
  statusWrite(target: StatusTarget, now: number, routes: string): StatusWrite | undefined {
    const r = this.db.prepare(`SELECT s.* FROM status_writes s JOIN tasks ON tasks.key=s.task_key
      WHERE s.target=? AND s.done=0 AND s.due<=?
      AND json_extract(tasks.data,'$.job.route') IN (SELECT value FROM json_each(?))
      AND ${statusMayWrite}
      ORDER BY s.due,s.rowid LIMIT 1`).get(target, now, routes);
    return r && { key: String(r.task_key), generation: String(r.generation), request: String(r.request),
      attempts: Number(r.attempts), ...(target === 'development' ? { target, status: 'inReview' }
        : target === 'issue' ? { target, status: r.status as IssueStatus } : { target, status: r.status as ProjectStatus }) };
  }
  currentStatus(item: StatusWrite): boolean {
    return !!this.db.prepare(`SELECT 1 FROM status_writes s JOIN tasks ON tasks.key=s.task_key
      WHERE s.task_key=? AND s.target=? AND s.generation=? AND s.request=? AND s.done=0 AND ${statusMayWrite}`)
      .get(item.key, item.target, item.generation, item.request);
  }
  settleStatus(item: StatusWrite, attempts: number, due: number, done: boolean) {
    this.db.prepare('UPDATE status_writes SET attempts=?,due=?,done=? WHERE task_key=? AND target=? AND generation=? AND request=?')
      .run(attempts, due, Number(done), item.key, item.target, item.generation, item.request);
  }

  wantMerge(task: Task, pull: number, head: string, now: number, verified = false, recovery?: MergeRecovery) {
    if (this.hasVerifiedMerge(task.key)) return;
    this.db.prepare(`INSERT INTO merge_checks(task_key,pull,head,due,verified,prior_head,recovery) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(task_key,pull,head) DO UPDATE SET due=excluded.due,verified=1,done=0,attempts=0
      WHERE excluded.verified=1`).run(task.key, pull, head, now, Number(verified), task.head, recovery ? JSON.stringify(recovery) : null);
  }
  mergeCheck(now: number, routes: string): MergeCheck | undefined {
    const r = this.db.prepare(`SELECT merge_checks.* FROM merge_checks JOIN tasks ON tasks.key=merge_checks.task_key
      WHERE merge_checks.done=0 AND merge_checks.due<=?
      AND json_extract(tasks.data,'$.job.route') IN (SELECT value FROM json_each(?))
      AND (merge_checks.verified=1 OR NOT EXISTS (
        SELECT 1 FROM merge_checks v WHERE v.task_key=merge_checks.task_key AND v.verified=1))
      ORDER BY merge_checks.due,merge_checks.rowid LIMIT 1`).get(now, routes);
    return r && this.merge(r);
  }
  private merge(r: Record<string, unknown>): MergeCheck {
    return { key: String(r.task_key), pull: Number(r.pull), head: String(r.head), attempts: Number(r.attempts),
      verified: r.verified === 1, priorHead: r.prior_head as string | null, closeHistory: r.close_history as string | null,
      closeSent: r.close_sent === 1, mergedAt: r.merged_at as number | null,
      recovery: r.recovery ? JSON.parse(String(r.recovery)) as MergeRecovery : null };
  }
  completedMerge(key: string, generation: string): MergeCheck | undefined {
    const row = this.db.prepare("SELECT * FROM merge_checks WHERE task_key=? AND verified=1 AND done=1 AND 'merge:'||head=?")
      .get(key, generation);
    return row && this.merge(row);
  }
  verifyMerge(item: MergeCheck, mergedAt: number | undefined): boolean {
    const verified = this.db.prepare(`UPDATE merge_checks SET verified=1,attempts=CASE WHEN verified=0 THEN 0 ELSE attempts END,
      merged_at=COALESCE(merged_at,?)
      WHERE task_key=? AND pull=? AND head=? AND done=0
      AND (verified=1 OR NOT EXISTS (SELECT 1 FROM merge_checks v WHERE v.task_key=merge_checks.task_key AND v.verified=1))`)
      .run(mergedAt ?? null, item.key, item.pull, item.head).changes === 1;
    if (verified) this.db.prepare('UPDATE merge_checks SET done=1,recovery=NULL WHERE task_key=? AND verified=0 AND done=0').run(item.key);
    return verified;
  }
  mergeVerified(item: MergeCheck): boolean {
    return !!this.db.prepare('SELECT 1 FROM merge_checks WHERE task_key=? AND pull=? AND head=? AND verified=1 AND done=0')
      .get(item.key, item.pull, item.head);
  }
  hasVerifiedMerge(key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM merge_checks WHERE task_key=? AND verified=1').get(key);
  }
  pendingMergeRecovery(task: Task): boolean {
    return !!this.db.prepare(`SELECT 1 FROM merge_checks WHERE task_key=? AND done=0 AND verified=0
      AND json_extract(recovery,'$.turn')=?`).get(task.key, task.job.id);
  }
  recordCloseAttempt(item: MergeCheck, history: string): boolean {
    return this.db.prepare(`UPDATE merge_checks SET close_history=?,close_sent=1 WHERE task_key=? AND pull=? AND head=?
      AND verified=1 AND done=0 AND (close_history IS NULL OR close_history=?)`)
      .run(history, item.key, item.pull, item.head, history).changes === 1;
  }
  settleMerge(item: MergeCheck, attempts: number, due: number, done: boolean) {
    this.db.prepare(`UPDATE merge_checks SET attempts=?,due=?,done=?,recovery=CASE WHEN ? THEN NULL ELSE recovery END
      WHERE task_key=? AND pull=? AND head=? AND done=0`).run(attempts, due, Number(done), Number(done), item.key, item.pull, item.head);
  }
  completeMerge(item: MergeCheck, now: number) {
    this.atomic(() => {
      if (!this.mergeVerified(item)) return;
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
      AND (c.claimed=1 OR NOT EXISTS (SELECT 1 FROM merge_checks m WHERE m.task_key=t.key AND m.done=0 AND m.verified=0
        AND json_extract(m.recovery,'$.turn')=json_extract(t.data,'$.job.id')))
      AND NOT EXISTS (SELECT 1 FROM turn_reservations r WHERE r.complete=0
        AND r.repo_id=json_extract(t.data,'$.repoId') AND r.issue=json_extract(t.data,'$.issue'))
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
