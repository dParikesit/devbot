import { randomUUID } from 'node:crypto';
import { blockedReasons, boundedText, branchFor, issueUrl, prUrl } from '../common.ts';
import type { BlockReason, Cleanup, CleanupResult, Job, Report } from '../common.ts';
import type { GatewayConfig, Repository } from './config.ts';
import { GitHubError, IssueStatusError, ProjectStatusError } from './github.ts';
import type { GitHub, Pull } from './github.ts';
import type { CleanupIntent, Store, Task } from './store.ts';
import type { Intake } from './webhook.ts';

const maxAttempts = 8;
const retryDelay = (attempts: number) => Math.min(300_000, 2_000 * (2 ** Math.min(8, attempts - 1)));
const apiDelay = (error: unknown) => {
  const cause = error instanceof ProjectStatusError ? error.cause : error;
  return cause instanceof GitHubError ? cause.retryAfter : 0;
};
const apiProblem = (error: unknown) => error instanceof GitHubError ? `GitHub HTTP ${error.status}`
  : error instanceof ProjectStatusError ? `${error.message}${error.cause instanceof GitHubError ? `: GitHub HTTP ${error.cause.status}` : ''}`
  : error instanceof IssueStatusError ? error.code : 'request-failed';
const retryExplanation = (error: unknown) => {
  if (error instanceof QueueFull) return 'The Devbot queue is full. Try again when more turns have finished.';
  if (error instanceof GitHubError) {
    if (error.retryAfter || error.status === 429) return 'GitHub rate-limited the request. Check gateway logs if it continues.';
    if (error.status === 401 || error.status === 403) {
      return 'GitHub denied the request. Check the App installation, repository permissions, and applicable branch rules.';
    }
    if (error.status === 404) return 'GitHub could not find or allow access to a required resource. Check the App installation and branch or PR.';
    if (error.status === 409 || error.status === 422) return 'GitHub rejected the operation. Check the branch, PR state, and repository rules.';
  }
  return 'Devbot could not complete or verify the GitHub operation. Check GitHub access and the gateway logs.';
};
const marker = (id: string) => `<!-- devbot:${id} -->`;
const prMarker = (task: Task) => marker(`issue:${task.repoId}:${task.issue}`);
const keyFor = (repo: string, issue: number) => `${repo}:${issue}`;
const refreshInitialBase = (task: Task) => task.job.kind === 'start' && !task.dispatchRecorded
  && !task.session && !task.worktree && !task.pull && !task.head;
class StalePull extends Error {}
class MissingBase extends Error {}
class QueueFull extends Error {}

export class Engine {
  private ticking = false;
  private updatingIssue = false;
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
    const relabel = (reason === 'dispatch-unconfirmed' || reason === 'base-refresh-failed' || reason === 'worktree-unavailable')
      && !task.session && !task.dispatchRecorded;
    this.post(task, reason, `Devbot paused. ${blockedReasons[reason]}${relabel
      ? ' No session was dispatched for this issue. Reapply the trigger label to try again.' : ''}`);
  }
  private pullBinding(repo: Repository, task: Task, pull: Pull | null): pull is Pull {
    return !!pull && (task.pull === null || task.pull === pull.number)
      && pull.headRepo === repo.name && pull.baseRepo === repo.name
      && pull.headRepoId === repo.id && pull.baseRepoId === repo.id
      && pull.branch === task.job.branch && pull.base === task.job.base
      && pull.author === this.config.botLogin && pull.body.split(/\r?\n/).includes(prMarker(task));
  }
  private ownedPull(repo: Repository, task: Task, pull: Pull | null): pull is Pull {
    return this.pullBinding(repo, task, pull) && pull.open && !pull.merged;
  }
  private mergedPull(repo: Repository, task: Task, pull: Pull | null): pull is Pull {
    return this.pullBinding(repo, task, pull) && !pull.open && pull.merged;
  }
  private boundHead(task: Task, head: string) {
    return task.head === head || task.publication?.commit === head;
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
    let authorizedIssue: number | undefined;
    try {
      const apply = await this.planIntake(event, (issue) => { authorizedIssue = issue; });
      this.store.atomic(() => {
        apply?.();
        this.store.settleIncoming(event.key, item.attempts, this.now(), true);
      });
    } catch (error) {
      const attempts = item.attempts + 1;
      const exhausted = attempts >= maxAttempts;
      this.store.atomic(() => {
        if (exhausted && authorizedIssue !== undefined) {
          this.store.notifyIntake({ repo: event.repo, repoId: event.repoId, installation: event.installation,
            issue: authorizedIssue, route: event.route }, `intake-failed:${event.key}`,
          `Devbot stopped retrying this request. ${retryExplanation(error)} ${event.kind === 'start'
            ? 'Reapply the trigger label after fixing the problem.' : 'Post the command again after fixing the problem.'}`, this.now());
        }
        this.store.settleIncoming(event.key, attempts, this.now() + Math.max(retryDelay(attempts), apiDelay(error)), exhausted);
      });
      if (exhausted) this.note(`intake exhausted retries: ${apiProblem(error)}`);
    }
  }

  private async planIntake(event: Intake, authorizeNotice: (issue: number) => void): Promise<(() => void) | undefined> {
    const repo = this.repoFor(event);
    if (!repo) return;
    if (event.kind === 'merge' || event.kind === 'pull-closed') {
      const merged = event.kind === 'merge' || event.merged;
      const task = this.store.byPull(repo.name, event.number)
        ?? this.store.get(keyFor(repo.name, Number(event.branch.slice('devbot/issue-'.length))));
      if (!task || this.repoFor(task) !== repo || task.job.branch !== event.branch || task.job.base !== event.base
        || !this.boundHead(task, event.head)) return;
      // The PR can close before its number is recorded, including after an ambiguous create.
      const recoverPublication = task.publication?.commit === event.head
        && ((!task.pull && task.publication.pullIntent) || (task.pull === event.number && task.stage === 'blocked'));
      if (!recoverPublication) {
        if (task.pull !== event.number) return;
        return () => {
          if (merged) this.store.wantMerge(task, event.head, this.now());
          else this.queueCleanup(task, event.number, event.head, false);
        };
      }
      const pull = await this.gh.pull(repo, event.number);
      if (!pull) throw new Error('pull-unavailable');
      if (!this.pullBinding(repo, task, pull) || pull.number !== event.number || pull.head !== event.head
        || (pull.open ? pull.merged : pull.merged !== merged)) return;
      if (!task.pull) {
        const candidates = await this.gh.pulls(repo, event.branch);
        if (!candidates.length) throw new Error('awaiting-pull-visibility');
        if (candidates.length !== 1 || candidates[0].number !== pull.number) return;
      }
      return () => {
        // Intake already owns the transaction.
        task.pull = pull.number;
        this.recordPublication(repo, task, pull);
        if (pull.open) {
          // The close signal can beat both the create response and REST
          // visibility. Preserve it without treating the open PR as closed.
          if (merged) this.store.wantMerge(task, event.head, this.now());
          else this.queueCleanup(task, pull.number, event.head, false);
        }
      };
    }
    if (repo.actors && !repo.actors.includes(event.actor)) return;
    if (event.kind === 'start') {
      const key = keyFor(repo.name, event.number);
      const prior = this.store.get(key);
      if (prior && (!this.repoFor(prior) || prior.stage !== 'blocked' || prior.session || prior.dispatchRecorded
        || !['base-branch-missing', 'base-refresh-failed', 'worktree-unavailable', 'dispatch-unconfirmed'].includes(prior.reason ?? ''))) return;
      if (!(await this.gh.permission(repo, event.actor)).maintain) return;
      authorizeNotice(event.number);
      const issue = await this.gh.issue(repo, event.number);
      if (!issue?.open || !issue.labels.includes(repo.label)) return;
      if (this.store.pending(this.routes) >= 50) throw new QueueFull();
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
        creator: job.id, turnCount: rootSha ? 1 : 0, created: prior?.created ?? this.now(), updated: this.now(),
      };
      return () => {
        if (!rootSha) {
          task.stage = 'blocked';
          task.reason = 'base-branch-missing';
          this.save(task);
          if (!prior || prior.reason !== 'base-branch-missing') this.post(task, 'base-branch-missing',
            `Devbot could not start. ${blockedReasons['base-branch-missing']} Check the branch and TOML, then reapply the trigger label.`);
          return;
        }
        this.save(task);
        this.store.wantStatus(task, 'todo', this.now());
        this.post(task, 'queued', 'Devbot queued this issue for OpenChamber. It will report here when the session starts.');
      };
    }

    const task = event.thread === 'issue' ? this.store.get(keyFor(repo.name, event.number)) : this.store.byPull(repo.name, event.number);
    if (!task || !this.repoFor(task)) return;
    if (event.mode === 'sync-project') {
      if (event.thread !== 'issue' || !(await this.gh.permission(repo, event.actor)).write) return;
      authorizeNotice(task.issue);
      return () => {
        const status = this.store.reapplyProject(task.key, event.key, this.now());
        this.store.notify(task, `project-sync:${event.key}`, status
          ? 'Devbot queued the latest saved Project status for this issue. Check the Project or gateway logs for the result.'
          : 'Devbot has no saved Project status to reapply to this issue.', this.now());
      };
    }
    if (event.mode === 'answer' && (task.stage !== 'question' || task.job.id !== event.turn)) return;
    if (event.mode === 'revise' && (!['published', 'blocked'].includes(task.stage) || !!task.publication
      || !task.session || !task.worktree || task.turnCount >= 30)) return;
    if (event.mode === 'retry' && (task.stage !== 'blocked' || task.reason !== 'publish-failed' || !task.publication)) return;
    if (!(await this.gh.permission(repo, event.actor)).write) return;
    authorizeNotice(task.issue);
    const cleanupPreventsRevision = () => {
      if (!this.store.cleanupClaimed(task.key)) return false;
      this.store.notify(task, `cleanup-revision:${event.key}`,
        'Devbot cannot resume this turn because local cleanup was authorized for its closed PR. Check the gateway logs and LAN checkout.', this.now());
      return true;
    };
    if (this.store.cleanupClaimed(task.key)) return () => { cleanupPreventsRevision(); };
    if (event.mode === 'retry') return () => {
      task.stage = 'publishing';
      task.publication!.attempts = 0;
      task.publication!.due = this.now();
      delete task.reason;
      this.save(task);
      this.post(task, 'publication-retry-requested', 'Devbot is retrying publication of the same captured changes.');
    };
    if (this.store.pending(this.routes) >= 50) throw new QueueFull();
    if (task.pull) {
      const p = await this.gh.pull(repo, task.pull);
      if (this.pullBinding(repo, task, p) && !p.open && p.head === task.head) {
        return () => {
          this.recordPullClose(task, p);
          this.block(task, 'stale-pull');
        };
      }
      if (!this.ownedPull(repo, task, p) || p.head !== task.head || await this.gh.ref(repo, task.job.branch) !== task.head) {
        return () => this.block(task, 'stale-pull');
      }
    }
    if (!task.session || !task.worktree || task.turnCount >= 30) return;
    return () => {
      if (cleanupPreventsRevision()) return;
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
      this.store.wantStatus(task, 'todo', this.now());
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
      const repo = task && this.repoFor(task);
      if (!task || task.job.id !== report.id || !repo) return 'stale';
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
        this.store.wantStatus(task, 'inProgress', this.now());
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
        p.due = this.now() + Math.max(retryDelay(p.attempts), apiDelay(error));
        if (p.attempts >= maxAttempts) {
          task.stage = 'blocked';
          task.reason = 'publish-failed';
          this.post(task, 'publish-failed', `Devbot stopped retrying. ${blockedReasons['publish-failed']} ${retryExplanation(error)} After fixing it, reply with \`@${this.config.botLogin.slice(0, -5)} retry\` to retry the same changes.`);
        } else if (p.attempts === 3) {
          this.post(task, 'publish-delay', `Devbot is still retrying publication. ${retryExplanation(error)}`);
        }
        this.save(task);
      });
    }
  }

  private async publish(repo: Repository, task: Task) {
    const p = task.publication!;
    const { branch, base, id, pull: existing } = task.job;
    const message = `Devbot issue #${task.issue} (${id})`;
    const awaitingCreate = !existing && p.pullAttemptAt !== undefined && this.now() - p.pullAttemptAt < 20_000;
    const recoverClose = async (pull: Pull | null) => {
      if (!this.pullBinding(repo, task, pull) || pull.open) return false;
      const recovered = !p.commit && p.writeIntent && pull.head !== p.expected
        ? await this.gh.verifyCommit(repo, pull.head, p.expected, message, p.changes) : null;
      if (pull.head === p.commit || recovered) {
        p.commit = pull.head;
        if (recovered?.tree) p.tree = recovered.tree;
        this.store.atomic(() => this.recordPublication(repo, task, pull));
      } else if (pull.head === task.head) {
        this.store.atomic(() => {
          this.recordPullClose(task, pull);
          this.block(task, 'stale-pull');
        });
      } else throw new StalePull();
      return true;
    };
    const findPull = (candidates: Pull[]) => {
      const candidate = candidates[0];
      if (candidates.length !== 1 || !p.pullIntent || !this.pullBinding(repo, task, candidate)
        || candidate.head !== p.commit) throw new StalePull();
      task.pull = candidate.number;
      this.save(task);
    };
    // Recover a successful create whose response was lost, even if the PR closed immediately.
    if (!task.pull && p.pullIntent && p.commit) {
      const candidates = await this.gh.pulls(repo, branch);
      if (candidates.length) findPull(candidates);
    }
    const prior = task.pull ? await this.gh.pull(repo, task.pull) : null;
    if (await recoverClose(prior)) return;
    if (task.pull && !prior && awaitingCreate) throw new Error('awaiting-pull-visibility');
    if (!await this.gh.ref(repo, base)) throw new MissingBase();
    let head = await this.gh.ref(repo, branch);
    if (existing) {
      if (task.pull !== existing || !this.ownedPull(repo, task, prior) || !head
        || (prior.head !== p.expected && prior.head !== head)) throw new StalePull();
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

    if (!head && awaitingCreate) throw new Error('awaiting-pull-visibility');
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
      const verified = p.writeIntent && await this.gh.verifyCommit(repo, head, p.expected, message, p.changes);
      if (!verified) throw new StalePull();
      p.commit = head;
      if (verified.tree) p.tree = verified.tree;
      this.save(task);
    }

    if (!task.pull) {
      let candidates = await this.gh.pulls(repo, branch);
      if (candidates.length === 0) {
        if (p.pullAttemptAt !== undefined && this.now() - p.pullAttemptAt < 20_000) throw new Error('awaiting-pull-visibility');
        p.pullIntent = true;
        p.pullAttemptAt = this.now();
        this.save(task);
        // Neither the issue's title/body nor model output may inject default-branch closing keywords into a generated PR.
        await this.gh.createPull(repo, branch, base, `Devbot: work for issue #${task.issue}`,
          `Devbot work for ${issueUrl(repo.name, task.issue)}.\n\nReview and test the changes before merging.\n\n${prMarker(task)}`);
        candidates = await this.gh.pulls(repo, branch);
        if (candidates.length === 0) throw new Error('pull-not-yet-visible');
      }
      findPull(candidates);
    }
    const confirmed = await this.gh.pull(repo, task.pull!);
    if (await recoverClose(confirmed)) return;
    if (!confirmed && !existing && !p.linked && p.pullAttemptAt !== undefined
      && this.now() - p.pullAttemptAt < 20_000) throw new Error('awaiting-pull-visibility');
    if (!this.ownedPull(repo, task, confirmed)) throw new StalePull();
    if (confirmed.head !== p.commit) {
      if (existing && confirmed.head === p.expected) throw new Error('pull-head-not-yet-visible');
      throw new StalePull();
    }
    this.store.atomic(() => this.recordPublication(repo, task, confirmed));
  }

  private recordPullClose(task: Task, pull: Pull) {
    if (pull.merged) this.store.wantMerge(task, pull.head, this.now(), true);
    this.queueCleanup(task, pull.number, pull.head, pull.merged);
  }
  private recordPublication(repo: Repository, task: Task, pull: Pull) {
    const p = task.publication!;
    task.head = pull.head;
    if (p.tree) task.publishedTree = p.tree;
    else delete task.publishedTree;
    task.stage = 'published';
    delete task.publication;
    this.save(task);
    if (!p.linked) this.store.notify(task, `${task.job.id}:published`,
      `${task.job.pull ? 'Devbot updated the existing pull request' : 'Devbot opened a pull request'}: ${prUrl(repo.name, pull.number)}`, p.created);
    if (!pull.open) this.recordPullClose(task, pull);
    else {
      this.store.wantDevelopmentLink(task, pull.head, this.now());
      this.store.wantStatus(task, 'inReview', this.now());
    }
  }

  async tickIssueEffects(): Promise<void> {
    // Status for an open issue can reopen it. Never overlap a status write with a Devbot close.
    if (this.updatingIssue) return;
    this.updatingIssue = true;
    try {
      const merge = this.store.mergeCheck(this.now(), this.routes);
      if (merge) await this.tickMerge(merge);
      else await this.tickStatus('issue');
      await this.tickStatus('project');
      await this.tickStatus('development');
    } finally { this.updatingIssue = false; }
  }

  private async tickStatus(target: 'issue' | 'project' | 'development') {
    const item = this.store.statusWrite(target, this.now(), this.routes);
    if (!item) return;
    const task = this.store.get(item.key);
    const repo = task && this.repoFor(task);
    if (!task || !repo) return;
    const current = () => this.store.currentStatus(item);
    try {
      // One lane serializes mutations. The adapter checks current again just before sending a mutation.
      const result = item.target === 'issue'
        ? await this.gh.setIssueStatus(repo, task.issue, item.status, current)
        : item.target === 'project' ? await this.gh.setProjectStatus(repo, task.issue, item.status, current)
        : await this.linkPublishedPull(repo, task, item.generation, current);
      if (current() && result !== 'superseded') {
        if (result === 'preview-unavailable') this.note(`issue status ${task.key}: preview unavailable (not applied)`);
        if (result === 'no-visible-items') this.note(`project status ${task.key} ${item.status}: no visible Project items (no update)`);
        if (result === 'issue-state-mismatch') this.note(`project status ${task.key} ${item.status}: issue state does not match (no update)`);
        this.store.settleStatus(item, item.attempts, this.now(), true);
      }
    } catch (error) {
      if (current()) {
        const attempts = item.attempts + 1;
        const exhausted = attempts >= maxAttempts;
        this.note(`${target} status ${task.key} ${item.status}: ${apiProblem(error)}${exhausted ? ' (retries exhausted)' : ''}`);
        this.store.atomic(() => {
          this.store.settleStatus(item, attempts, this.now() + Math.max(retryDelay(attempts), apiDelay(error)), exhausted);
          if (exhausted && target === 'issue') this.post(task, 'status-update-failed',
            `Devbot could not update GitHub Issue Status. This does not stop publication. ${retryExplanation(error)}`);
          if (exhausted && target === 'development') this.store.notify(task, `development:${task.key}:${item.generation}`,
            `Devbot could not confirm the Development link to PR #${task.pull}. Check the Development sidebar and link it manually if missing. ${retryExplanation(error)}`, this.now());
        });
      }
    }
  }

  private async linkPublishedPull(repo: Repository, task: Task, head: string, current: () => boolean) {
    if (!task.pull || head !== task.head) throw new StalePull();
    const pull = await this.gh.pull(repo, task.pull);
    if (!this.pullBinding(repo, task, pull) || pull.head !== head) throw new StalePull();
    if (!pull.open || pull.merged || !current()) return;
    await this.gh.ensureDevelopmentLink(repo, task.issue, pull, current);
  }

  private async tickMerge(item: NonNullable<ReturnType<Store['mergeCheck']>>) {
    const task = this.store.get(item.key);
    const repo = task && this.repoFor(task);
    try {
      if (!task || !repo || !task.pull || !this.boundHead(task, item.head)) {
        this.store.discardMerge(item);
        if (item.verified) this.store.settleMerge(item, item.attempts, this.now(), true);
        return;
      }
      const pull = await this.gh.pull(repo, task.pull);
      if (!pull) throw new Error('pull-unavailable');
      if (!this.pullBinding(repo, task, pull) || pull.head !== item.head || (!pull.open && !pull.merged)) {
        this.store.discardMerge(item);
        if (item.verified) {
          this.note(`merge close ${item.key}: saved PR no longer matches verification`);
          this.store.settleMerge(item, item.attempts, this.now(), true);
        }
        return;
      }
      if (!this.mergedPull(repo, task, pull)) throw new Error('merge-not-visible');
      const live = this.store.get(task.key);
      if (!live || live.pull !== task.pull || this.repoFor(live) !== repo || !this.boundHead(live, pull.head)) return;
      const verified = this.store.atomic(() => {
        if (!this.store.verifyMerge(item)) return false;
        this.queueCleanup(live, pull.number, pull.head, true);
        return true;
      });
      if (!verified) return;
      const issue = await this.gh.issue(repo, live.issue);
      if (!issue) throw new Error('issue-unavailable');
      if (issue.open) await this.gh.closeIssue(repo, live.issue);
      this.store.completeMerge(item, this.now());
    } catch (error) {
      const attempts = Math.min(item.attempts + 1, maxAttempts);
      const retry = attempts < maxAttempts ? retryDelay(attempts) : 3_600_000;
      this.note(`merge close ${item.key}: ${apiProblem(error)} (will retry)`);
      this.store.atomic(() => {
        this.store.settleMerge(item, attempts, this.now() + Math.max(retry, apiDelay(error)), false);
        if (attempts === 3 && task && this.store.mergeVerified(item)) this.store.notify(task, `merge:${task.repoId}:${task.pull}:${item.head}`,
          `Devbot verified the PR merged but has not been able to close this issue. It will retry. ${retryExplanation(error)}`, this.now());
      });
    }
  }

  private queueCleanup(task: Task, pull: number, head: string, merged: boolean) {
    if (this.store.wantCleanup(task, pull, head, merged, this.now())) {
      this.note(`local cleanup ${task.key} PR #${pull}: queued for verification (turn ${task.stage})`);
    }
  }
  private cleanupTarget(item: CleanupIntent, instance: string) {
    const task = this.store.get(item.key);
    const repo = task && this.repoFor(task);
    if (task && repo?.instance === instance) return { task, repo };
  }
  private cleanupReady(task: Task, item: CleanupIntent) {
    return !!task.creator && ['published', 'blocked'].includes(task.stage) && !task.publication
      && task.pull === item.pull && task.head === item.head && !!task.worktree && !!task.session;
  }
  private cleanupDeferred(item: CleanupIntent, reason: string, done = false) {
    this.store.settleCleanup(item.id, reason, this.now() + 60_000, done);
    if (item.result !== reason) {
      this.note(`local cleanup ${item.key} PR #${item.pull} (${item.id}): ${reason}${done ? ' (stopped)' : ' (will retry)'}`);
    }
  }
  async nextCleanup(instance: string): Promise<Cleanup | null> {
    const routes = this.routesByInstance.get(instance);
    const item = routes && !this.store.first('running', routes) && this.store.nextCleanup(this.now(), routes);
    if (!item) return null;
    const target = this.cleanupTarget(item, instance);
    if (!target) return null;
    const { task, repo } = target;
    if (!task.creator || !this.cleanupReady(task, item)) {
      this.cleanupDeferred(item, 'saved publication no longer matches', true);
      return null;
    }
    try {
      // A claimed worker must still receive the offer to roll back a parked
      // checkout on reopen. Every mutation requires a fresh claim below.
      if (!item.claimed && !this.cleanupClosed(repo, task, item, await this.gh.pull(repo, item.pull))) return null;
      const tree = item.tree ?? task.publishedTree ?? await this.gh.commitTree(repo, item.head);
      if (!tree) {
        this.cleanupDeferred(item, 'published tree unavailable');
        return null;
      }
      this.store.pinCleanupTree(item.id, tree);
      return { id: item.id, creator: task.creator, repo: task.repo, issue: task.issue, route: task.job.route, pull: item.pull,
        rootSha: task.job.rootSha, session: task.session!, worktree: task.worktree!, head: item.head, tree };
    } catch (error) {
      this.cleanupDeferred(item, `published tree unavailable: ${apiProblem(error)}`);
      return null;
    }
  }
  private cleanupClosed(repo: Repository, task: Task, item: CleanupIntent, pull: Pull | null): boolean {
    if (!pull || pull.open || (item.merged && !pull.merged)) {
      this.cleanupDeferred(item, 'PR closure cannot be confirmed');
      return false;
    }
    if (!this.pullBinding(repo, task, pull) || pull.head !== item.head) {
      this.cleanupDeferred(item, 'closed PR does not match the saved publication', !item.claimed);
      return false;
    }
    return true;
  }
  async claimCleanup(instance: string, id: string, tree: string): Promise<'accepted' | 'stale'> {
    const routes = this.routesByInstance.get(instance);
    if (!routes || this.store.first('running', routes)) return 'stale';
    const item = this.store.cleanup(id);
    const target = item && this.cleanupTarget(item, instance);
    if (!item || !target || item.done || item.tree !== tree || !this.cleanupReady(target.task, item)) return 'stale';
    const { repo } = target;
    try {
      const pull = await this.gh.pull(repo, item.pull);
      return this.store.atomic(() => {
        const latest = this.store.cleanup(id);
        const live = latest && this.cleanupTarget(latest, instance);
        if (!latest || !live || latest.done || !this.cleanupReady(live.task, latest) || this.store.first('running', routes)) return 'stale';
        if (!this.cleanupClosed(repo, live.task, latest, pull)) return 'stale';
        if (pull?.merged) this.store.wantMerge(live.task, pull.head, this.now(), true);
        return this.store.claimCleanup(id) ? 'accepted' : 'stale';
      });
    } catch (error) {
      this.cleanupDeferred(item, `PR verification failed: ${apiProblem(error)}`);
      return 'stale';
    }
  }
  reportCleanup(instance: string, id: string, result: CleanupResult): 'accepted' | 'stale' {
    return this.store.atomic(() => {
      const item = this.store.cleanup(id);
      const target = item && this.cleanupTarget(item, instance);
      if (!item || !target) return 'stale';
      if (result === 'local-removal-rolled-back' && !item.done) {
        // A durable local rollback may follow a failed reauthorization. Invalidate
        // the old offer so a delayed rollback report cannot release a later claim.
        this.store.releaseCleanup(id, this.now() + 60_000);
        this.note(`local cleanup ${item.key} PR #${item.pull}: original worktree restored; revision fence released`);
      } else if (item.done || (result === 'local-archived' && !item.claimed)) return 'stale';
      else if (result === 'local-archived') {
        this.store.settleCleanup(id, result, this.now(), true);
        this.note(`local cleanup ${item.key} PR #${item.pull} (${id}): local-archived (branch retired; recovery archive retained)`);
      } else {
        const terminal = result === 'local-binding-unavailable' || result === 'local-provenance-unavailable'
          || result === 'local-snapshot-unverified';
        this.cleanupDeferred(item, result, terminal);
        if (terminal) this.store.notify(target.task, `cleanup:${id}`,
          'Devbot stopped local cleanup because the worktree or branch could not be verified as the published snapshot. Inspect the LAN checkout and gateway logs.', this.now());
      }
      return 'accepted';
    });
  }

  private async tickOutbox() {
    const post = this.store.outgoing(this.now(), this.routes);
    if (!post) return;
    const task = this.store.get(post.key);
    const target = post.target ?? task;
    const repo = target && this.repoFor(target);
    try {
      if (repo && target) await this.gh.comment(repo, target.issue, marker(post.id), post.content, post.created);
      this.store.settleOutgoing(post.id, post.attempts, this.now(), true);
    } catch (error) {
      const attempts = post.attempts + 1;
      if (attempts === maxAttempts) this.note(`issue notification ${post.key} exhausted retries: ${apiProblem(error)}`);
      this.store.settleOutgoing(post.id, attempts, this.now() + Math.max(retryDelay(attempts), apiDelay(error)), attempts >= maxAttempts);
    }
  }
}
