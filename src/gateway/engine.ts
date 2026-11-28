import { randomUUID } from 'node:crypto';
import { blockedReasons, boundedText, branchFor, issueUrl, prUrl } from '../common.ts';
import type { BlockReason, Job, Report } from '../common.ts';
import type { GatewayConfig, Repository } from './config.ts';
import type { GitHub, Pull } from './github.ts';
import type { Store, Task } from './store.ts';
import type { Intake } from './webhook.ts';

const maxAttempts = 8;
const retryDelay = (attempts: number) => Math.min(300_000, 2_000 * (2 ** Math.min(8, attempts - 1)));
const marker = (id: string) => `<!-- devbot:${id} -->`;
const prMarker = (task: Task) => marker(`issue:${task.repoId}:${task.issue}`);
const keyFor = (repo: string, issue: number) => `${repo}:${issue}`;
const refreshInitialBase = (task: Task) => task.job.kind === 'start' && !task.dispatchRecorded
  && !task.session && !task.worktree && !task.pull && !task.head;
class StalePull extends Error {}
class MissingBase extends Error {}

export class Engine {
  private ticking = false;
  private readonly offering = new Map<string, Promise<Job | null>>();
  private readonly routes: string;
  private readonly routesByInstance: ReadonlyMap<string, string>;
  constructor(
    readonly store: Store,
    readonly config: GatewayConfig,
    private readonly gh: GitHub,
    private readonly now = Date.now,
    private readonly note: (message: string) => void = (message) => console.error(message),
  ) {
    this.routes = JSON.stringify(config.repositories.map((r) => r.route));
    this.routesByInstance = new Map([...config.instances].map(([id]) =>
      [id, JSON.stringify(config.repositories.filter((r) => r.instance === id).map((r) => r.route))]));
  }

  paused(): boolean { return this.store.paused(this.routes); }

  private repoFor(item: { repo: string; repoId: number; installation: number } & ({ route: string } | { job: Job })): Repository | undefined {
    const route = 'route' in item ? item.route : item.job.route;
    return this.config.repositories.find((r) => r.name === item.repo && r.id === item.repoId
      && r.installation === item.installation && r.route === route);
  }
  private save(task: Task) {
    task.updated = this.now();
    this.store.put(task);
  }
  private post(task: Task, suffix: string, content: string) {
    this.store.notify(task, `${task.job.id}:${suffix}`, content, this.now());
  }
  private block(task: Task, reason: BlockReason) {
    task.stage = 'blocked';
    task.reason = reason;
    delete task.publication;
    this.save(task);
    const mention = this.config.botLogin.slice(0, -5);
    const relabel = (reason === 'dispatch-unconfirmed' || reason === 'base-refresh-failed') && !task.session && !task.dispatchRecorded;
    this.post(task, reason, `Devbot paused. ${blockedReasons[reason]}${reason === 'publish-failed'
      ? ` Reply with \`@${mention} retry\` to retry publishing the same validated change.` : relabel
        ? ' No session was dispatched for this issue. Reapply the trigger label to try again.' : ''}`);
  }
  private ownedPull(repo: Repository, task: Task, pull: Pull | null): pull is Pull {
    return !!pull && pull.open && !pull.merged
      && pull.headRepo === repo.name && pull.baseRepo === repo.name
      && pull.branch === task.job.branch && pull.base === task.job.base
      && pull.author === this.config.botLogin && pull.body.split(/\r?\n/).includes(prMarker(task));
  }
  private clearJobText(task: Task) { task.job.text = '(handled)'; }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tickIntake();
      await this.tickPublish();
      await this.tickOutbox();
    } finally { this.ticking = false; }
  }

  private async tickIntake() {
    const item = this.store.incoming(this.now(), this.routes);
    if (!item) return;
    const { event } = item;
    try {
      const apply = await this.planIntake(event);
      this.store.atomic(() => {
        apply?.();
        this.store.settleIncoming(event.key, item.attempts, this.now(), true);
      });
    } catch {
      const attempts = item.attempts + 1;
      if (attempts === maxAttempts) this.note('intake exhausted retries');
      this.store.settleIncoming(event.key, attempts, this.now() + retryDelay(attempts), attempts >= maxAttempts);
    }
  }

  private async planIntake(event: Intake): Promise<(() => void) | undefined> {
    const repo = this.repoFor(event);
    if (!repo || (repo.actors && !repo.actors.includes(event.actor))) return;
    if (event.kind === 'start') {
      const key = keyFor(repo.name, event.number);
      const prior = this.store.get(key);
      if (prior && (!this.repoFor(prior) || prior.stage !== 'blocked' || prior.session || prior.dispatchRecorded
        || !['base-branch-missing', 'base-refresh-failed', 'worktree-unavailable', 'dispatch-unconfirmed'].includes(prior.reason ?? ''))) return;
      if (!(await this.gh.permission(repo, event.actor)).maintain) return;
      const issue = await this.gh.issue(repo, event.number);
      if (!issue?.open || !issue.labels.includes(repo.label)) return;
      if (this.store.pending(this.routes) >= 50) throw new Error('queue-full');
      const base = repo.baseBranch ?? await this.gh.defaultBranch(repo);
      const rootSha = await this.gh.ref(repo, base);
      const text = boundedText(`Title: ${event.title}\n\n${event.text}`) || '(no issue text)';
      const job: Job = {
        id: randomUUID(), route: repo.route, repo: repo.name, issue: event.number, branch: branchFor(event.number), base,
        // A missing ref is stored only for a blocked, unstarted task; never dispatched.
        rootSha: rootSha ?? '0'.repeat(40), expected: rootSha ?? '0'.repeat(40),
        pull: null, session: null, worktree: null, kind: 'start', clean: true, text: rootSha ? text : '(handled)',
      };
      const task: Task = {
        key, repo: repo.name, repoId: repo.id, installation: repo.installation, issue: event.number, title: event.title,
        stage: 'queued', job, pull: null, head: null, session: null, worktree: null,
        turnCount: rootSha ? 1 : 0, created: prior?.created ?? this.now(), updated: this.now(),
      };
      return () => {
        if (!rootSha) {
          task.stage = 'blocked';
          task.reason = 'base-branch-missing';
          this.save(task);
          if (!prior) this.post(task, 'base-branch-missing',
            `Devbot could not start: GitHub base branch \`${base}\` was not found. Fix the branch or Devbot configuration, then reapply the trigger label.`);
          return;
        }
        this.save(task);
        this.post(task, 'queued', 'Devbot queued this issue for OpenChamber. It will report here when the session starts.');
      };
    }

    const task = event.thread === 'issue' ? this.store.get(keyFor(repo.name, event.number)) : this.store.byPull(repo.name, event.number);
    if (!task || !this.repoFor(task)) return;
    if (event.mode === 'answer' && (task.stage !== 'question' || task.job.id !== event.turn)) return;
    if (event.mode === 'revise' && (!['published', 'blocked'].includes(task.stage) || !!task.publication
      || !task.session || !task.worktree || task.turnCount >= 30)) return;
    if (event.mode === 'retry' && (task.stage !== 'blocked' || task.reason !== 'publish-failed' || !task.publication)) return;
    if (!(await this.gh.permission(repo, event.actor)).write) return;
    if (event.mode === 'retry') return () => {
      task.stage = 'publishing';
      task.publication!.attempts = 0;
      task.publication!.due = this.now();
      delete task.reason;
      this.save(task);
    };
    if (this.store.pending(this.routes) >= 50) throw new Error('queue-full');
    if (task.pull) {
      const p = await this.gh.pull(repo, task.pull);
      if (!this.ownedPull(repo, task, p) || p.head !== task.head || await this.gh.ref(repo, task.job.branch) !== task.head) {
        return () => this.block(task, 'stale-pull');
      }
    }
    if (!task.session || !task.worktree || task.turnCount >= 30) return;
    return () => {
      const clean = task.stage === 'published';
      task.job = {
        ...task.job, id: randomUUID(), kind: event.mode === 'answer' ? 'answer' : 'revise', text: event.text,
        session: task.session, worktree: task.worktree, pull: task.pull,
        expected: task.head ?? task.job.rootSha, clean,
      };
      task.turnCount++;
      task.stage = 'queued';
      delete task.dispatchRecorded;
      delete task.reason;
      this.save(task);
    };
  }

  async next(instance: string): Promise<Job | null> {
    const routes = this.routesByInstance.get(instance);
    if (!routes) return null;
    const inFlight = this.offering.get(instance);
    if (inFlight) return inFlight;
    const offer = this.offer(routes);
    this.offering.set(instance, offer);
    try { return await offer; } finally { this.offering.delete(instance); }
  }

  private async offer(routes: string): Promise<Job | null> {
    const forWorker = (task: Task): Job => ({
      ...task.job, dispatchRecorded: !!task.dispatchRecorded,
      ...(task.session && task.worktree ? { knownSession: task.session, knownWorktree: task.worktree } : {}),
    });
    const running = this.store.first('running', routes);
    if (running) return this.repoFor(running) ? forWorker(running) : null;
    const task = this.store.first('queued', routes);
    const repo = task && this.repoFor(task);
    if (!task || !repo) return null;

    const refresh = refreshInitialBase(task);
    let root: string | null = null;
    if (refresh) {
      const { base, rootSha } = task.job;
      try {
        const tip = await this.gh.ref(repo, base);
        if (tip && (tip === rootSha || await this.gh.isAncestor(repo, rootSha, tip))) root = tip;
      } catch { /* Missing, divergent, or unavailable: never offer the intake pin as fallback. */ }
    }

    return this.store.atomic(() => {
      const running = this.store.first('running', routes);
      if (running) return this.repoFor(running) ? forWorker(running) : null;
      const queued = this.store.first('queued', routes);
      // The network read was outside the transaction; recheck the same owned queued turn under the lock.
      if (!queued || this.repoFor(queued) !== repo || queued.job.id !== task.job.id
        || queued.job.base !== task.job.base || queued.job.rootSha !== task.job.rootSha
        || queued.job.expected !== task.job.expected || refreshInitialBase(queued) !== refresh) return null;
      if (refresh) {
        if (!root) {
          this.clearJobText(queued);
          this.block(queued, 'base-refresh-failed');
          return null;
        }
        queued.job.rootSha = queued.job.expected = root;
      }
      queued.stage = 'running';
      this.save(queued);
      return forWorker(queued);
    });
  }

  report(instance: string, report: Report): 'accepted' | 'stale' | 'invalid' {
    const routes = this.routesByInstance.get(instance);
    if (!routes) return 'stale';
    return this.store.atomic(() => {
      const task = this.store.first('running', routes);
      if (!task || task.job.id !== report.id || !this.repoFor(task)) return 'stale';
      if (report.kind === 'dispatch') {
        // An acknowledged intent is single-use even if the local journal is lost or a second worker is started.
        if (task.dispatchRecorded) return 'stale';
        task.dispatchRecorded = true;
        this.save(task);
        return 'accepted';
      }
      if (report.kind === 'bound') {
        if (!task.dispatchRecorded) return 'invalid';
        if (task.session && (task.session !== report.session || task.worktree !== report.worktree)) return 'invalid';
        task.session = report.session;
        task.worktree = report.worktree;
        this.save(task);
        this.post(task, 'started', task.job.kind === 'start'
          ? 'Devbot started a dedicated OpenChamber session and worktree.'
          : 'Devbot resumed the same OpenChamber session.');
        return 'accepted';
      }
      if (report.kind !== 'blocked' && (!task.dispatchRecorded || !task.session || !task.worktree)) return 'invalid';
      if (report.kind === 'ready' && report.expected !== task.job.expected) return 'invalid';
      this.clearJobText(task);
      if (report.kind === 'question') {
        task.stage = 'question';
        this.save(task);
        const mention = this.config.botLogin.slice(0, -5);
        this.post(task, 'question', `Devbot needs clarification:\n\n${report.question}\n\nReply with \`@${mention} answer ${task.job.id} your answer\`.`);
      } else if (report.kind === 'blocked') this.block(task, report.reason);
      else {
        task.stage = 'publishing';
        task.publication = {
          expected: report.expected, changes: report.changes, created: this.now(), attempts: 0, due: this.now(),
        };
        this.save(task);
        this.post(task, 'validated', 'Independent validation passed. Devbot is preparing the pull request.');
      }
      return 'accepted';
    });
  }

  private async tickPublish() {
    const task = this.store.first('publishing', this.routes, this.now());
    if (!task) return;
    const repo = this.repoFor(task);
    if (!repo) return;
    try {
      await this.publish(repo, task);
    } catch (error) {
      this.store.atomic(() => {
        if (error instanceof StalePull) return this.block(task, 'stale-pull');
        if (error instanceof MissingBase) return this.block(task, 'base-branch-missing');
        const p = task.publication!;
        p.attempts++;
        p.due = this.now() + retryDelay(p.attempts);
        if (p.attempts >= maxAttempts) {
          task.stage = 'blocked';
          task.reason = 'publish-failed';
          this.post(task, 'publish-failed', `Devbot paused. ${blockedReasons['publish-failed']} Reply with \`@${this.config.botLogin.slice(0, -5)} retry\`.`);
        }
        this.save(task);
      });
    }
  }

  private async publish(repo: Repository, task: Task) {
    const p = task.publication!;
    const { branch, base, id, pull: existing } = task.job;
    const message = `Devbot issue #${task.issue} (${id})`;
    if (!await this.gh.ref(repo, base)) throw new MissingBase();
    let head = await this.gh.ref(repo, branch);
    if (existing) {
      const pr = await this.gh.pull(repo, existing);
      if (task.pull !== existing || !this.ownedPull(repo, task, pr) || !head
        || (pr.head !== p.expected && pr.head !== head)) throw new StalePull();
    } else if (!p.pullIntent) {
      // Do not adopt or overwrite an unrelated/closed PR, even one using this head name.
      if ((await this.gh.pulls(repo, branch)).length > 0) throw new StalePull();
      if (!p.branchIntent) {
        if (head) throw new StalePull();
        p.branchIntent = true;
        this.save(task);
      }
      if (!head && !p.writeIntent) {
        await this.gh.createRef(repo, branch, p.expected);
        head = await this.gh.ref(repo, branch);
        if (!head) throw new Error('ref-not-yet-visible');
      }
    }

    if (!head) throw new StalePull();
    if (p.commit) {
      if (head !== p.commit) throw new StalePull();
    } else {
      if (head === p.expected) {
        p.writeIntent = true;
        this.save(task);
        await this.gh.createCommit(repo, branch, p.expected, message, p.changes);
        head = await this.gh.ref(repo, branch);
        if (!head || head === p.expected) throw new Error('commit-not-yet-visible');
      }
      if (!p.writeIntent || !await this.gh.commitMatches(repo, head, p.expected, message, p.changes)) throw new StalePull();
      p.commit = head;
      this.save(task);
    }

    if (!task.pull) {
      let candidates = await this.gh.pulls(repo, branch);
      if (candidates.length === 0) {
        if (p.pullAttemptAt !== undefined && this.now() - p.pullAttemptAt < 20_000) throw new Error('awaiting-pull-visibility');
        p.pullIntent = true;
        p.pullAttemptAt = this.now();
        this.save(task);
        await this.gh.createPull(repo, branch, base, `Devbot: ${task.title || `issue #${task.issue}`}`.replace(/[\r\n]/g, ' ').slice(0, 230),
          `Devbot work for ${issueUrl(repo.name, task.issue)}.\n\nValidated by the configured LAN check. Review before merging.\n\n${prMarker(task)}`);
        candidates = await this.gh.pulls(repo, branch);
        if (candidates.length === 0) throw new Error('pull-not-yet-visible');
      }
      if (candidates.length !== 1 || !p.pullIntent || !this.ownedPull(repo, task, candidates[0])
        || candidates[0].head !== p.commit) throw new StalePull();
      task.pull = candidates[0].number;
      this.save(task);
    }
    const confirmed = await this.gh.pull(repo, task.pull);
    if (!confirmed && !existing && !p.linked && p.pullAttemptAt !== undefined
      && this.now() - p.pullAttemptAt < 20_000) throw new Error('awaiting-pull-visibility');
    if (!this.ownedPull(repo, task, confirmed)) throw new StalePull();
    if (confirmed.head !== p.commit) {
      if (existing && confirmed.head === p.expected) throw new Error('pull-head-not-yet-visible');
      throw new StalePull();
    }
    if (!p.linked) {
      await this.gh.comment(repo, task.issue, marker(`${id}:published`),
        existing ? `Devbot updated the existing pull request: ${prUrl(repo.name, task.pull)}`
          : `Devbot opened a pull request: ${prUrl(repo.name, task.pull)}`, p.created);
      p.linked = true;
      this.save(task);
    }
    if (!existing) {
      const issue = await this.gh.issue(repo, task.issue);
      if (!issue) throw new Error('issue-unavailable');
      if (issue.open) {
        // Close only after a fresh lookup of that exact open PR and head, never on a create response alone.
        const current = await this.gh.pull(repo, task.pull);
        if (!this.ownedPull(repo, task, current) || current.head !== p.commit
          || await this.gh.ref(repo, branch) !== p.commit) throw new StalePull();
        await this.gh.closeIssue(repo, task.issue);
      }
    }
    task.head = p.commit;
    task.stage = 'published';
    delete task.publication;
    this.save(task);
  }

  private async tickOutbox() {
    const post = this.store.outgoing(this.now(), this.routes);
    if (!post) return;
    const task = this.store.get(post.key);
    const repo = task && this.repoFor(task);
    try {
      if (repo) await this.gh.comment(repo, task.issue, marker(post.id), post.content, post.created);
      this.store.settleOutgoing(post.id, post.attempts, this.now(), true);
    } catch {
      const attempts = post.attempts + 1;
      if (attempts === maxAttempts) this.note('issue notification exhausted retries');
      this.store.settleOutgoing(post.id, attempts, this.now() + retryDelay(attempts), attempts >= maxAttempts);
    }
  }
}
