import { randomUUID } from 'node:crypto';
import { blockedReasons, boundedText, branchFor, prUrl } from '../common.ts';
import type { BlockReason, Cleanup, CleanupResult, Job, Report } from '../common.ts';
import { digest } from '../control.ts';
import { maxTurnInventory } from '../turn-protocol.ts';
import type { TurnOffers } from '../turn-protocol.ts';
import { GatewayApprovals } from './approvals.ts';
import type { GatewayConfig, Repository } from './config.ts';
import { GitHubError, IssueStatusError, ProjectStatusError } from './github.ts';
import type { GitHub, IssueClosure, Pull } from './github.ts';
import type { CleanupIntent, MergeCheck, MergeRecovery, Store, Task, TurnReservation } from './store.ts';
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
const activeTurn = (task: Task) => ['queued', 'running', 'question', 'publishing'].includes(task.stage);
const developmentFallback = (task: Task) => `development-fallback:${task.repoId}:${task.issue}:${task.pull}`;
const refreshInitialBase = (task: Task) => task.job.kind === 'start' && !task.dispatchRecorded
  && !task.session && !task.worktree && !task.pull && !task.head;
const workerJob = (task: Task): NonNullable<TurnOffers['job']> => ({
  ...task.job, dispatchRecorded: !!task.dispatchRecorded,
  ...(task.session && task.worktree ? { knownSession: task.session, knownWorktree: task.worktree } : {}),
});
type Offer = { job: TurnOffers['job']; queued?: Task };
type ReportStatus = 'accepted' | 'paused' | 'stale' | 'invalid';
class StalePull extends Error {}
class MissingBase extends Error {}
class QueueFull extends Error {}

export class Engine {
  private ticking = false;
  private updatingIssue = false;
  private readonly offering = new Map<string, Promise<Job | null>>();
  private readonly checkingBase = new Map<string, Promise<string | null>>();
  private readonly offeringCleanup = new Map<string, Promise<Cleanup | null>>();
  private readonly routes: string;
  private readonly routesByInstance: ReadonlyMap<string, string>;
  private readonly limitsByInstance: ReadonlyMap<string, string>;
  readonly approvals: GatewayApprovals;
  constructor(
    readonly store: Store,
    readonly config: GatewayConfig,
    private readonly gh: GitHub,
    private readonly now = Date.now,
    private readonly note: (message: string) => void = (message) => console.error(message),
  ) {
    const repositories = config.repositories;
    this.routes = JSON.stringify(repositories.map((r) => r.route));
    this.routesByInstance = new Map([...config.instances].map(([id]) =>
      [id, JSON.stringify(repositories.filter((r) => r.instance === id).map((r) => r.route))]));
    const limits = repositories.map(({ id, instance, route, maxConcurrentTurns }) => ({ id, instance, route, maxConcurrentTurns }));
    this.limitsByInstance = new Map([...config.instances].map(([id]) =>
      [id, JSON.stringify(limits.filter((r) => r.instance === id))]));
    this.store.pinTurnOwners(JSON.stringify(limits));
    this.approvals = new GatewayApprovals(this.store, config, gh, now);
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
    task.abandonedPublication = this.publicationEvidence(task) ?? task.abandonedPublication;
    delete task.publication;
    this.save(task);
    if (!task.reopenVeto && task.review?.open === false && task.review.pull === task.pull && task.review.head === task.head) {
      this.store.wantStatus(task, 'todo', this.now(), task.review.generation);
    }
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
  private publicationMessage(task: Task) {
    const legacy = task.publication?.writeIntent && !task.publication.plainCommitMessage;
    return `Devbot issue ${legacy ? '#' : ''}${task.issue} (${task.job.id})`;
  }
  private publicationEvidence(task: Task): Task['abandonedPublication'] {
    const p = task.publication;
    if (!p || (!task.pull && !p.pullIntent)) return;
    const proof: MergeRecovery = { turn: task.job.id, tree: p.tree };
    if (p.commit) return { pull: task.pull, head: p.commit, proof };
    if (task.pull && p.writeIntent) return { pull: task.pull, proof: {
      ...proof, write: { expected: p.expected, message: this.publicationMessage(task), changes: p.changes },
    } };
  }
  private clearJobText(task: Task) { task.job.text = '(handled)'; }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.approvals.expire();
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
      // Cover signed reopen deliveries still pending from before receipt
      // stored the veto atomically.
      if (event.kind === 'pull-reopened') this.store.atomic(() => this.store.recordReopenSignal(event));
      let retry = false;
      const apply = await this.planIntake(event, (issue) => { authorizedIssue = issue; }, () => { retry = true; });
      this.store.atomic(() => {
        apply?.();
        const attempts = item.attempts + Number(retry);
        this.store.settleIncoming(event.key, attempts, this.now() + (retry ? retryDelay(attempts) : 0),
          !retry || attempts >= maxAttempts);
      });
      if (retry && item.attempts + 1 >= maxAttempts) this.note(`intake exhausted retries: ${event.kind} did not reconcile`);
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

  private async planIntake(event: Intake, authorizeNotice: (issue: number) => void, retry: () => void): Promise<(() => void) | undefined> {
    const repo = this.repoFor(event);
    if (!repo) return;
    if (event.kind === 'approval') return await this.approvals.stage(event.comment);
    if (event.kind === 'approval-issue-closed') return; // Already fenced when the signed delivery was accepted.
    if (event.kind === 'merge' || event.kind === 'pull-closed' || event.kind === 'pull-reopened') {
      const merged = event.kind === 'merge' || (event.kind === 'pull-closed' && event.merged);
      const reopened = event.kind === 'pull-reopened';
      const task = this.store.byPull(repo.name, event.number)
        ?? this.store.get(keyFor(repo.name, Number(event.branch.slice('devbot/issue-'.length))));
      if (!task || this.repoFor(task) !== repo || task.job.branch !== event.branch || task.job.base !== event.base) return;
      if (merged) {
        if (task.pull && task.pull !== event.number) return;
        const evidence = this.publicationEvidence(task) ?? task.abandonedPublication;
        const proof = evidence?.proof.turn === task.job.id && (!evidence.pull || evidence.pull === event.number)
          && (evidence.head === event.head || (evidence.proof.write && event.head !== evidence.proof.write.expected))
          ? evidence.proof : undefined;
        if (!proof && (task.pull !== event.number || !this.boundHead(task, event.head))) return;
        // Commit the signal and its write evidence before any unreliable network read.
        return () => this.store.wantMerge(task, event.number, event.head, this.now(), false, proof);
      }
      if (!this.boundHead(task, event.head)) return;
      // The PR can close before its number is recorded, including after an ambiguous create.
      const recoverPublication = task.publication?.commit === event.head
        && ((!task.pull && task.publication.pullIntent) || (task.pull === event.number && task.stage === 'blocked'));
      if (!recoverPublication && task.pull !== event.number) return;
      const pull = await this.gh.pull(repo, event.number);
      if (!pull) throw new Error('pull-unavailable');
      if (!this.pullBinding(repo, task, pull) || pull.number !== event.number || (pull.open && pull.merged)) return;
      const prior = task.review?.pull === pull.number ? task.review : undefined;
      const observedAt = reopened && prior?.open === false ? prior.closedAt ?? prior.updatedAt : prior?.updatedAt;
      if (event.updatedAt !== undefined && observedAt !== undefined && event.updatedAt < observedAt) return;
      if (pull.head !== event.head) { retry(); return; }
      const fresh = this.currentPullObservation(task, pull)
        && (event.updatedAt === undefined || (pull.updatedAt !== undefined && pull.updatedAt >= event.updatedAt));
      // A signed reopen can fence an unmerged close even while REST is lagging.
      // It only restores review when the OPEN observation itself is newer.
      const veto = reopened && !pull.merged && (!fresh || !pull.open);
      if (!fresh || veto) {
        retry();
        if (!veto) return;
      }
      if (recoverPublication && !task.pull) {
        const candidates = await this.gh.pulls(repo, event.branch);
        if (!candidates.length) throw new Error('awaiting-pull-visibility');
        if (candidates.length !== 1 || candidates[0].number !== pull.number) return;
      }
      // A close may beat REST visibility. Keep verifying it independently of cleanup,
      // which may not be eligible (e.g. adopted or in use by a revision).
      if (!pull.merged && pull.open !== reopened) retry();
      return () => {
        const live = this.store.get(task.key);
        if (!live || !this.samePullRead(task, live) || !this.boundHead(live, event.head)) {
          retry();
          return;
        }
        if (veto) {
          if (live.pull === pull.number) this.store.vetoPullClose(live, event.updatedAt ?? (pull.open ? pull.updatedAt : undefined));
        } else if (recoverPublication) {
          live.pull = pull.number;
          this.recordPublication(live, pull);
        } else if (pull.merged || pull.open === reopened) this.recordPullState(live, pull);
        if (!reopened && pull.open) this.queueCleanup(live, pull.number, pull.head, false);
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
      if (this.store.pending(this.routes) >= maxTurnInventory) throw new QueueFull();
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
      if (event.issueIdentity && issue.identity?.id === event.issueIdentity.id && issue.identity.node_id === event.issueIdentity.node_id) {
        task.issueIdentity = issue.identity;
      }
      return () => {
        const current = this.store.get(key);
        if (current?.job.id !== prior?.job.id || current?.stage !== prior?.stage || this.store.issueHasReservation(task)) return;
        if (!rootSha) {
          task.stage = 'blocked';
          task.reason = 'base-branch-missing';
          this.save(task);
          if (!prior || prior.reason !== 'base-branch-missing') this.post(task, 'base-branch-missing',
            `Devbot could not start. ${blockedReasons['base-branch-missing']} Check the branch and TOML, then reapply the trigger label.`);
          return;
        }
        if (this.store.pending(this.routes) >= maxTurnInventory) throw new QueueFull();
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
    if (this.store.hasVerifiedMerge(task.key)) return;
    if (event.mode === 'revise' && (!['published', 'blocked'].includes(task.stage) || !!task.publication
      || !task.session || !task.worktree || task.turnCount >= 30)) return;
    if (event.mode === 'retry' && (task.stage !== 'blocked' || task.reason !== 'publish-failed' || !task.publication)) return;
    if (!(await this.gh.permission(repo, event.actor)).write) return;
    authorizeNotice(task.issue);
    const sameTurn = () => {
      const live = this.store.get(task.key);
      if (!live || this.store.hasVerifiedMerge(task.key)) return;
      if (!this.samePullRead(task, live)) { retry(); return; }
      return live;
    };
    const cleanupPreventsRevision = () => {
      if (!this.store.cleanupClaimed(task.key)) return false;
      this.store.notify(task, `cleanup-revision:${event.key}`,
        'Devbot cannot resume this turn because local cleanup was authorized for its closed PR. Check the gateway logs and LAN checkout.', this.now());
      return true;
    };
    if (this.store.cleanupClaimed(task.key)) return () => { cleanupPreventsRevision(); };
    if (event.mode === 'retry') return () => {
      if (!sameTurn() || cleanupPreventsRevision()) return;
      task.stage = 'publishing';
      task.publication!.attempts = 0;
      task.publication!.due = this.now();
      delete task.reason;
      this.save(task);
      this.post(task, 'publication-retry-requested', 'Devbot is retrying publication of the same captured changes.');
    };
    if (this.store.pending(this.routes) >= maxTurnInventory) throw new QueueFull();
    let verifiedOpen: Pull | undefined;
    if (task.pull) {
      const p = await this.gh.pull(repo, task.pull);
      if (this.pullBinding(repo, task, p) && !this.currentPullObservation(task, p)) { retry(); return; }
      if (this.pullBinding(repo, task, p) && !p.open && p.head === task.head) {
        return () => {
          const live = sameTurn();
          if (!live) return;
          this.recordPullState(live, p);
          this.block(live, 'stale-pull');
        };
      }
      if (!this.ownedPull(repo, task, p) || p.head !== task.head || await this.gh.ref(repo, task.job.branch) !== task.head) {
        return () => {
          const live = sameTurn();
          if (live) this.block(live, 'stale-pull');
        };
      }
      verifiedOpen = p;
    }
    if (!task.session || !task.worktree || task.turnCount >= 30) return;
    return () => {
      if (!sameTurn() || cleanupPreventsRevision() || this.store.issueHasReservation(task)) return;
      if (this.store.pending(this.routes) >= maxTurnInventory) throw new QueueFull();
      if (verifiedOpen) this.recordPullState(task, verifiedOpen);
      const clean = task.stage === 'published';
      task.job = {
        ...task.job, id: randomUUID(), kind: event.mode === 'answer' ? 'answer' : 'revise', text: event.text,
        session: task.session, worktree: task.worktree, pull: task.pull,
        expected: task.head ?? task.job.rootSha, clean,
      };
      delete task.abandonedPublication;
      task.turnCount++;
      task.stage = 'queued';
      delete task.dispatchRecorded;
      delete task.reason;
      this.save(task);
      this.store.wantStatus(task, 'todo', this.now());
    };
  }

  async next(instance: string): Promise<Job | null> {
    const inFlight = this.offering.get(instance);
    if (inFlight) return inFlight;
    const offer = this.offer(instance);
    this.offering.set(instance, offer);
    try { return await offer; } finally { this.offering.delete(instance); }
  }

  legacyWorkerBlocked(instance: string): boolean {
    const routes = this.routesByInstance.get(instance);
    return !!routes && (this.store.workerReservations(instance, true) > 0
      || (this.store.workerReservations(instance) > 0 && !this.store.undisclosedTurn(instance, routes, '[]')));
  }

  async pollTurns(instance: string, owned: string[]): Promise<TurnOffers> {
    this.store.atomic(() => {
      for (const id of owned) {
        const reservation = this.store.turnReservation(id);
        if (reservation?.instance === instance && !reservation.negotiated && this.runningReservation(reservation)) {
          this.store.negotiateTurn(id);
        }
      }
    });
    const offer = await this.offer(instance, owned);
    const cleanup = await this.nextCleanup(instance, true);
    const reservation = offer && this.store.turnReservation(offer.id);
    const task = reservation && this.runningReservation(reservation);
    return { turns: owned.map((id) => this.turnState(instance, id)), job: task ? workerJob(task) : null, cleanup };
  }

  private runningReservation(reservation: TurnReservation): Task | undefined {
    if (reservation.complete) return;
    const task = this.store.get(reservation.task_key);
    if (task?.stage === 'running' && task.job.id === reservation.id && task.job.route === reservation.route
      && task.repoId === reservation.repo_id && task.issue === reservation.issue
      && this.repoFor(task)?.instance === reservation.instance) return task;
  }

  private turnState(instance: string, id: string): TurnOffers['turns'][number] {
    const reservation = this.store.turnReservation(id);
    if (!reservation || reservation.instance !== instance) return { id, status: 'stale' };
    if (reservation.complete) return { id, status: 'complete' };
    const task = this.runningReservation(reservation);
    return task ? { id, status: 'running', dispatchRecorded: !!task.dispatchRecorded } : { id, status: 'paused' };
  }

  // Run under the same write lock as any promotion of a legacy reservation or
  // admission of a new turn. Poll inventories cannot share an offer response.
  private selectOffer(instance: string, owned?: string[]): Offer {
    const routes = this.routesByInstance.get(instance);
    const limits = this.limitsByInstance.get(instance);
    if (!routes || !limits || (owned ? owned.length >= maxTurnInventory : this.store.workerReservations(instance, true) > 0)) {
      return { job: null };
    }
    const running = this.store.undisclosedTurn(instance, routes, JSON.stringify(owned ?? []));
    if (running && this.repoFor(running)?.instance === instance) {
      if (owned) this.store.negotiateTurn(running.job.id);
      return { job: workerJob(running) };
    }
    const max = owned ? this.config.instances.get(instance)?.maxConcurrentTurns : 1;
    if (max !== undefined && this.store.workerReservations(instance) >= max) return { job: null };
    return { job: null, queued: this.store.queuedTurn(limits, this.now()) };
  }

  private async offer(instance: string, owned?: string[]): Promise<TurnOffers['job']> {
    const { job, queued: task } = this.store.atomic(() => this.selectOffer(instance, owned));
    const repo = task && this.repoFor(task);
    if (!task || !repo || repo.instance !== instance) return job;

    const refresh = refreshInitialBase(task);
    const root = refresh ? await this.verifiedBase(repo, task.job) : null;
    return this.store.atomic(() => {
      const { job: replay, queued } = this.selectOffer(instance, owned);
      // Verification ran outside SQLite. Recheck the oldest eligible job and
      // its exact pin, including both caps, before reserving it.
      if (!queued || this.repoFor(queued) !== repo || queued.key !== task.key || queued.job.id !== task.job.id
        || queued.job.base !== task.job.base || queued.job.rootSha !== task.job.rootSha
        || queued.job.expected !== task.job.expected || refreshInitialBase(queued) !== refresh) return replay;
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
      this.store.reserveTurn(queued, instance, owned !== undefined);
      return workerJob(queued);
    });
  }

  private async verifiedBase(repo: Repository, { id, base, rootSha }: Job): Promise<string | null> {
    const key = `${id}:${base}:${rootSha}`;
    const checking = this.checkingBase.get(key);
    if (checking) return checking;
    const read = (async () => {
      try {
        const tip = await this.gh.ref(repo, base);
        if (tip && (tip === rootSha || await this.gh.isAncestor(repo, rootSha, tip))) return tip;
      } catch { /* Missing, divergent, or unavailable: never offer the intake pin as fallback. */ }
      return null;
    })();
    this.checkingBase.set(key, read);
    try { return await read; } finally { this.checkingBase.delete(key); }
  }

  report(instance: string, report: Report): 'accepted' | 'stale' | 'invalid' {
    const status = this.recordTurnReport(instance, report, false);
    return status === 'paused' ? 'stale' : status;
  }

  reportTurn(instance: string, report: Report): ReportStatus {
    return this.recordTurnReport(instance, report, true);
  }

  private recordTurnReport(instance: string, report: Report, negotiated: boolean): ReportStatus {
    return this.store.atomic(() => {
      const reservation = this.store.turnReservation(report.id);
      if (!reservation || reservation.instance !== instance) return 'stale';
      if (reservation.complete) {
        if (!negotiated || !reservation.receipt || report.kind === 'dispatch' || report.kind === 'bound') return 'stale';
        return digest(report) === reservation.receipt ? 'accepted' : 'stale';
      }
      const task = this.runningReservation(reservation);
      if (!task) return 'paused';
      if (Boolean(reservation.negotiated) !== negotiated || (!negotiated && this.store.workerReservations(instance, true))) return 'stale';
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
      this.store.completeTurn(report.id, digest(report));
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
        if (!this.refreshPublicationEvidence(task)) return;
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

  private refreshPublicationEvidence(task: Task): Task | undefined {
    const live = this.store.get(task.key);
    if (!live || live.job.id !== task.job.id || live.stage !== 'publishing') return;
    task.review = live.review;
    task.reopenVeto = live.reopenVeto;
    return live;
  }
  private async publish(repo: Repository, task: Task) {
    const p = task.publication!;
    const { branch, base, pull: existing } = task.job;
    // Keep the exact message for writes recorded by gateways before this change.
    const message = this.publicationMessage(task);
    const awaitingCreate = !existing && p.pullAttemptAt !== undefined && this.now() - p.pullAttemptAt < 20_000;
    const requireFresh = (pull?: Pull) => {
      const live = this.refreshPublicationEvidence(task);
      if (!live || (pull && !this.currentPullObservation(live, pull))) throw new Error('awaiting-current-pull-state');
    };
    const saveProgress = () => {
      requireFresh();
      this.save(task);
    };
    const recoverClose = async (pull: Pull | null) => {
      if (!this.pullBinding(repo, task, pull) || pull.open) return false;
      requireFresh(pull);
      const recovered = !p.commit && p.writeIntent && pull.head !== p.expected
        ? await this.gh.verifyCommit(repo, pull.head, p.expected, message, p.changes) : null;
      if (pull.head === p.commit || recovered) {
        p.commit = pull.head;
        if (recovered?.tree) p.tree = recovered.tree;
        this.store.atomic(() => {
          requireFresh(pull);
          this.recordPublication(task, pull);
        });
      } else if (pull.head === task.head) {
        this.store.atomic(() => {
          requireFresh(pull);
          this.recordPullState(task, pull);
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
      saveProgress();
    };
    // Recover a successful create whose response was lost, even if the PR closed immediately.
    if (!task.pull && p.pullIntent && p.commit) {
      const candidates = await this.gh.pulls(repo, branch);
      if (candidates.length) findPull(candidates);
    }
    const prior = task.pull ? await this.gh.pull(repo, task.pull) : null;
    if (await recoverClose(prior)) return;
    if (existing && this.ownedPull(repo, task, prior)) requireFresh(prior);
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
        saveProgress();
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
        if (!p.writeIntent) p.plainCommitMessage = true;
        p.writeIntent = true;
        saveProgress();
        await this.gh.createCommit(repo, branch, p.expected, message, p.changes);
        head = await this.gh.ref(repo, branch);
        if (!head || head === p.expected) throw new Error('commit-not-yet-visible');
      }
      const verified = p.writeIntent && await this.gh.verifyCommit(repo, head, p.expected, message, p.changes);
      if (!verified) throw new StalePull();
      p.commit = head;
      if (verified.tree) p.tree = verified.tree;
      saveProgress();
    }

    if (!task.pull) {
      let candidates = await this.gh.pulls(repo, branch);
      if (candidates.length === 0) {
        if (p.pullAttemptAt !== undefined && this.now() - p.pullAttemptAt < 20_000) throw new Error('awaiting-pull-visibility');
        p.pullIntent = true;
        p.pullAttemptAt = this.now();
        saveProgress();
        // Neither the issue's title/body nor model output may inject default-branch closing keywords into a generated PR.
        await this.gh.createPull(repo, branch, base, `Devbot: work for issue ${task.issue}`,
          `Review and test the changes before merging.\n\n${prMarker(task)}`);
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
    requireFresh(confirmed);
    this.store.atomic(() => this.recordPublication(task, confirmed));
  }

  private samePullRead(before: Task, live: Task) {
    return live.job.id === before.job.id && live.pull === before.pull && live.head === before.head
      && live.publication?.commit === before.publication?.commit && live.review?.generation === before.review?.generation
      && live.review?.updatedAt === before.review?.updatedAt && live.review?.closedAt === before.review?.closedAt
      && live.reopenVeto?.pull === before.reopenVeto?.pull && live.reopenVeto?.at === before.reopenVeto?.at;
  }

  private currentPullObservation(task: Task, pull: Pull) {
    const prior = task.review?.pull === pull.number ? task.review : undefined;
    const veto = task.reopenVeto?.pull === pull.number ? task.reopenVeto : undefined;
    if (pull.merged) return true;
    if (pull.updatedAt === undefined || (prior?.updatedAt !== undefined && pull.updatedAt < prior.updatedAt)) return false;
    if (pull.open) return (veto?.at == null || pull.updatedAt >= veto.at)
      && (!prior || prior.open || prior.updatedAt === undefined || pull.updatedAt > prior.updatedAt);
    // updated_at can advance without another closure, and a timeline prefix
    // cannot identify which same-second reopen produced a webhook.
    if (pull.closedAt === undefined || pull.closedAt > pull.updatedAt
      || (veto && (veto.at === null || pull.closedAt <= veto.at))
      || this.store.pendingReopen(task, pull.number, pull.head, pull.closedAt)) return false;
    if (prior?.closedAt !== undefined && !prior.open) return pull.closedAt >= prior.closedAt;
    return prior?.updatedAt === undefined || pull.closedAt > prior.updatedAt;
  }

  private rememberPullState(task: Task, pull: Pull, generation: string) {
    const prior = task.review;
    const updatedAt = pull.updatedAt ?? (prior?.pull === pull.number ? prior.updatedAt : undefined);
    const closedAt = pull.open ? undefined : pull.closedAt;
    const veto = task.reopenVeto;
    if (veto?.pull === pull.number && (!pull.open || (updatedAt !== undefined && (veto.at === null || updatedAt >= veto.at)))) {
      delete task.reopenVeto;
    }
    if (prior?.pull === pull.number && prior.head === pull.head && prior.open === pull.open
      && prior.generation === generation && prior.updatedAt === updatedAt && prior.closedAt === closedAt
      && veto === task.reopenVeto) return;
    task.review = { pull: pull.number, head: pull.head, open: pull.open, generation, updatedAt, closedAt };
    this.store.put(task);
  }
  private recordPullState(task: Task, pull: Pull, published = false) {
    if (pull.open && pull.merged) return;
    if (!this.currentPullObservation(task, pull)) return;
    if (!pull.open) this.queueCleanup(task, pull.number, pull.head, pull.merged);
    if (pull.merged) this.store.wantMerge(task, pull.number, pull.head, this.now(), true);
    if (this.store.hasVerifiedMerge(task.key) || task.pull !== pull.number || task.head !== pull.head) return;
    const prior = task.review;
    if (!published && !task.reopenVeto && prior?.pull === pull.number && prior.head === pull.head && prior.open === pull.open) {
      this.rememberPullState(task, pull, prior.generation);
      return;
    }
    const generation = randomUUID();
    this.rememberPullState(task, pull, generation);
    if (!activeTurn(task)) this.store.wantStatus(task, pull.open ? 'inReview' : 'todo', this.now(), generation);
    if (!published && pull.open) this.store.wantDevelopmentLink(task, this.now());
  }
  private recordPublication(task: Task, pull: Pull, p: { created: number; tree?: string; linked?: true } = task.publication!) {
    task.head = pull.head;
    if (p.tree) task.publishedTree = p.tree;
    else delete task.publishedTree;
    task.stage = 'published';
    delete task.reason;
    delete task.publication;
    delete task.abandonedPublication;
    this.save(task);
    if (!p.linked) this.store.notify(task, `${task.job.id}:review-ready`,
      `Devbot ${task.job.pull ? 'updated the existing pull request' : 'opened a pull request'}. Use Development to find it.`, p.created);
    this.store.wantDevelopmentLink(task, this.now());
    this.recordPullState(task, pull, true);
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
    let verifiedClosure: Pull | undefined;
    const current = () => {
      if (!this.store.currentStatus(item)) return false;
      if (!verifiedClosure) return true;
      const live = this.store.get(item.key);
      return !!live && this.currentPullObservation(live, verifiedClosure);
    };
    try {
      const review = item.status === 'inReview';
      if (item.status === 'done') {
        const merge = this.store.completedMerge(task.key, item.generation);
        if (!merge || task.pull !== merge.pull) {
          this.store.settleStatus(item, item.attempts, this.now(), true);
          return;
        }
        let mergedAt = merge.mergedAt;
        if (mergedAt === null) {
          const pull = await this.gh.pull(repo, merge.pull);
          if (!this.mergedPull(repo, task, pull) || pull.head !== merge.head || pull.mergedAt === undefined) throw new Error('merge-not-visible');
          mergedAt = pull.mergedAt;
        }
        const issue = await this.gh.issueClosure(repo, task.issue);
        if (!current()) return;
        if (issue.open && !this.issueReopened(issue, merge, mergedAt)) throw new Error('issue-completion-not-visible');
        if (!this.completedByMerge(issue, repo, merge, mergedAt)) {
          if (!issue.open) await this.requireClosedIssue(repo, task.issue, issue);
          if (!current()) return;
          this.note(`project status ${task.key} done: issue is no longer closed by the tracked merge`);
          this.store.settleStatus(item, item.attempts, this.now(), true);
          return;
        }
      }
      if (target !== 'development' && (review || task.review?.generation === item.generation)) {
        // Reconcile status replay against the current PR, including on older saved
        // review intents and when a lifecycle delivery was delayed.
        const pull = task.pull && await this.gh.pull(repo, task.pull);
        if (!current()) return;
        if (!pull || !this.pullBinding(repo, task, pull) || pull.head !== task.head
          || (pull.open && pull.merged)) throw new StalePull();
        if (!this.currentPullObservation(task, pull)) throw new StalePull();
        const matching = !pull.merged && pull.open === review;
        const stillCurrent = this.store.atomic(() => {
          const live = this.store.get(task.key);
          if (!live || !current() || !this.samePullRead(task, live)) return false;
          if (matching) this.rememberPullState(live, pull, item.generation);
          else this.recordPullState(live, pull);
          return true;
        });
        if (!matching || !stillCurrent) return;
        if (!pull.open) verifiedClosure = pull;
      }
      // One lane serializes mutations. The adapter checks current again just before sending a mutation.
      const result = item.target === 'issue'
        ? await this.gh.setIssueStatus(repo, task.issue, item.status, current)
        : item.target === 'project' ? await this.gh.setProjectStatus(repo, task.issue, item.status, current)
        : await this.linkPublishedPull(repo, task, current);
      if (current() && result !== 'superseded') {
        if (item.status === 'done' && result === 'issue-state-mismatch') throw new Error('issue-completion-not-visible-on-project');
        if (result === 'preview-unavailable') this.note(`issue status ${task.key}: preview unavailable (not applied)`);
        if (result === 'no-visible-items') this.note(`project status ${task.key} ${item.status}: no visible Project items (no update)`);
        if (result === 'issue-state-mismatch') this.note(`project status ${task.key} ${item.status}: issue state does not match (no update)`);
        this.store.atomic(() => {
          this.store.settleStatus(item, item.attempts, this.now(), true);
          if (result === 'linked') this.store.cancelNotice(developmentFallback(task));
          if (result === 'closed-unlinked') this.postDevelopmentFallback(task);
        });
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
          if (exhausted && target === 'development' && !(error instanceof StalePull)) this.postDevelopmentFallback(task);
        });
      }
    }
  }

  private postDevelopmentFallback(task: Task) {
    if (!task.pull) return;
    this.store.notify(task, developmentFallback(task),
      `Devbot could not confirm the Development link. Pull request: ${prUrl(task.repo, task.pull)}`, this.now());
  }
  private async linkPublishedPull(repo: Repository, task: Task, current: () => boolean) {
    if (!task.pull || !task.head) throw new StalePull();
    const pull = await this.gh.pull(repo, task.pull);
    if (!pull) throw new Error('pull-unavailable');
    if (!this.pullBinding(repo, task, pull) || pull.head !== task.head) throw new StalePull();
    const live = this.store.get(task.key);
    if (!live || !current()) return 'superseded';
    if (!this.currentPullObservation(live, pull)) throw new StalePull();
    if (pull.open && this.store.hasVerifiedMerge(task.key)) throw new Error('merged-state-not-visible');
    const stillCurrent = () => {
      const latest = this.store.get(task.key);
      return !!latest && current() && this.currentPullObservation(latest, pull)
        && (!pull.open || !this.store.hasVerifiedMerge(task.key));
    };
    const result = await this.gh.ensureDevelopmentLink(repo, task.issue, pull, stillCurrent);
    return stillCurrent() ? result : 'superseded';
  }

  private issueReopened(issue: Extract<IssueClosure, { open: true }>, item: MergeCheck, mergedAt: number) {
    return (issue.lastTransition !== null && issue.lastTransition >= mergedAt)
      || (item.closeHistory !== null && item.closeHistory !== issue.history);
  }
  private completedByMerge(issue: IssueClosure, repo: Repository, item: MergeCheck, mergedAt: number) {
    if (issue.open || !issue.completed || issue.event.at < mergedAt) return false;
    const closer = issue.event.closer;
    if (closer) return closer !== 'other' && closer.pull === item.pull && closer.repoId === repo.id;
    return item.closeSent && issue.event.previousHistory === item.closeHistory && issue.event.actor === this.config.botLogin;
  }
  private async requireClosedIssue(repo: Repository, number: number, issue: Extract<IssueClosure, { open: false }>) {
    const rest = await this.gh.issue(repo, number);
    if (!rest || rest.open || (rest.closedAt !== undefined && rest.closedAt !== issue.event.at)
      || (rest.completed !== undefined && rest.completed !== issue.completed)) throw new Error('issue-closure-read-disagrees');
  }

  private async tickMerge(item: MergeCheck) {
    const task = this.store.get(item.key);
    const repo = task && this.repoFor(task);
    // The signed candidate pins the PR and authorized head even if publication
    // stops on a lagging read and drops its transient commit. A newer verified
    // publication or different PR supersedes that pin.
    const recovery = item.recovery;
    const matches = (live: Task) => (live.pull === item.pull || (!live.pull && recovery?.turn === live.job.id))
      && (!recovery || recovery.turn === live.job.id) && this.repoFor(live) === repo
      && (live.head === item.head || live.head === item.priorHead);
    let phase = 'PR verification';
    try {
      if (!task || !repo || !matches(task)) {
        return this.stopMerge(item, 'saved publication no longer matches');
      }
      const pull = await this.gh.pull(repo, item.pull);
      if (!pull) throw new Error('pull-unavailable');
      if (pull.number !== item.pull || !this.pullBinding(repo, task, pull) || pull.head !== item.head) throw new Error('merge-binding-not-visible');
      if (!this.mergedPull(repo, task, pull)) throw new Error('merge-not-visible');
      let tree = recovery?.tree;
      if (recovery?.write && task.head !== item.head) {
        const { expected, message, changes } = recovery.write;
        const commit = await this.gh.verifyCommit(repo, item.head, expected, message, changes);
        if (!commit) throw new Error('merge-commit-not-verified');
        tree = commit.tree ?? tree;
      }
      if (!task.pull) {
        const candidates = await this.gh.pulls(repo, task.job.branch);
        if (candidates.length !== 1 || candidates[0].number !== item.pull
          || !this.pullBinding(repo, task, candidates[0]) || this.store.byPull(repo.name, item.pull)?.key) {
          throw new Error('merge-publication-not-verified');
        }
      }
      const live = this.store.get(task.key);
      if (!live || !matches(live) || !this.pullBinding(repo, live, pull)) {
        return this.stopMerge(item, 'saved publication no longer matches');
      }
      const verified = this.store.atomic(() => {
        if (!this.store.verifyMerge(item, pull.mergedAt)) return false;
        if (recovery && (live.pull !== pull.number || live.head !== pull.head) && !this.store.cleanupClaimed(live.key)) {
          live.pull = pull.number;
          this.recordPublication(live, pull, { tree, created: live.publication?.created ?? this.now() });
        }
        this.queueCleanup(live, pull.number, pull.head, true);
        return true;
      });
      if (!verified) return;
      phase = 'issue close history';
      const issue = await this.gh.issueClosure(repo, live.issue);
      const current = () => {
        const latest = this.store.get(item.key);
        return !!latest && matches(latest) && this.pullBinding(repo, latest, pull) && this.store.mergeVerified(item);
      };
      if (!current()) return this.stopMerge(item, 'saved publication no longer matches');
      if (pull.mergedAt === undefined) throw new Error('merge-time-unavailable');
      if (issue.open) {
        if (this.issueReopened(issue, item, pull.mergedAt)) {
          return this.stopMerge(item, 'issue was reopened or its close history changed; preserving its open state');
        }
        phase = 'explicit issue close';
        // Journal the attempt after REST preflight and immediately before sending.
        if (!await this.gh.closeIssue(repo, live.issue, issue, current, () => this.store.recordCloseAttempt(item, issue.history))) return;
      } else if (!this.completedByMerge(issue, repo, item, pull.mergedAt)) {
        await this.requireClosedIssue(repo, live.issue, issue);
        if (!current()) return;
        return this.stopMerge(item, 'issue is closed without a verified completed closure by the tracked merge');
      }
      this.store.completeMerge(item, this.now());
    } catch (error) {
      const attempts = (item.verified || phase === 'PR verification' ? item.attempts : 0) + 1;
      const exhausted = attempts >= maxAttempts;
      this.note(`merge close ${item.key} (${phase}): ${apiProblem(error)}${exhausted ? ' (could not establish safe closure; stopped)' : ' (will retry)'}`);
      this.store.atomic(() => {
        if (exhausted && task && this.store.mergeVerified(item)) this.store.notify(task, `merge:${task.repoId}:${item.pull}:${item.head}`,
          `Devbot verified the PR merged but could not confirm that it was safe to complete this issue. Check the gateway logs. ${retryExplanation(error)}`, this.now());
        this.store.settleMerge(item, attempts, this.now() + Math.max(retryDelay(attempts), apiDelay(error)), exhausted);
      });
    }
  }

  private stopMerge(item: NonNullable<ReturnType<Store['mergeCheck']>>, reason: string) {
    this.note(`merge close ${item.key}: ${reason}`);
    this.store.settleMerge(item, item.attempts, this.now(), true);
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
      && task.pull === item.pull && task.head === item.head && !!task.worktree && !!task.session
      && !this.store.issueHasReservation(task);
  }
  private cleanupDeferred(item: CleanupIntent, reason: string, done = false) {
    this.store.settleCleanup(item.id, reason, this.now() + 60_000, done);
    if (item.result !== reason) {
      this.note(`local cleanup ${item.key} PR #${item.pull} (${item.id}): ${reason}${done ? ' (stopped)' : ' (will retry)'}`);
    }
  }
  async nextCleanup(instance: string, negotiated = false): Promise<Cleanup | null> {
    const routes = this.routesByInstance.get(instance);
    if (!routes || (!negotiated && this.store.workerReservations(instance))) return null;
    const key = `${instance}:${negotiated}`;
    const inFlight = this.offeringCleanup.get(key);
    if (inFlight) return inFlight;
    const offer = this.offerCleanup(instance, routes, negotiated);
    this.offeringCleanup.set(key, offer);
    try { return await offer; } finally { this.offeringCleanup.delete(key); }
  }

  private async offerCleanup(instance: string, routes: string, negotiated: boolean): Promise<Cleanup | null> {
    const item = this.store.nextCleanup(this.now(), routes);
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
      const pull = item.claimed ? null : await this.gh.pull(repo, item.pull);
      const eligible = () => {
        const latest = this.store.cleanup(item.id);
        const live = latest && this.cleanupTarget(latest, instance);
        if (!latest || !live || latest.done || !this.samePullRead(task, live.task) || !this.cleanupReady(live.task, latest)
          || (!negotiated && this.store.workerReservations(instance))) return;
        if (latest.claimed || this.cleanupClosed(live.repo, live.task, latest, pull)) return latest;
      };
      const verified = this.store.atomic(eligible);
      if (!verified) return null;
      const tree = verified.tree ?? task.publishedTree ?? await this.gh.commitTree(repo, item.head);
      if (!tree) {
        this.cleanupDeferred(item, 'published tree unavailable');
        return null;
      }
      return this.store.atomic(() => {
        const latest = eligible();
        if (!latest || (latest.tree && latest.tree !== tree)) return null;
        this.store.pinCleanupTree(item.id, tree);
        return { id: item.id, creator: task.creator!, repo: task.repo, issue: task.issue, route: task.job.route, pull: item.pull,
          rootSha: task.job.rootSha, session: task.session!, worktree: task.worktree!, head: item.head, tree };
      });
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
    if (!this.currentPullObservation(task, pull)) {
      this.cleanupDeferred(item, 'PR closure is not newer than the saved OPEN observation or reopen signal');
      return false;
    }
    return true;
  }
  async claimCleanup(instance: string, id: string, tree: string, negotiated = false): Promise<'accepted' | 'stale'> {
    if (!this.routesByInstance.has(instance) || (!negotiated && this.store.workerReservations(instance))) return 'stale';
    const item = this.store.cleanup(id);
    const target = item && this.cleanupTarget(item, instance);
    if (!item || !target || item.done || item.tree !== tree || !this.cleanupReady(target.task, item)) return 'stale';
    const { repo } = target;
    try {
      const pull = await this.gh.pull(repo, item.pull);
      return this.store.atomic(() => {
        const latest = this.store.cleanup(id);
        const live = latest && this.cleanupTarget(latest, instance);
        if (!latest || !live || latest.done || latest.tree !== tree || this.store.pendingMergeRecovery(live.task)
          || !this.samePullRead(target.task, live.task) || !this.cleanupReady(live.task, latest)
          || (!negotiated && this.store.workerReservations(instance))) return 'stale';
        if (!this.cleanupClosed(repo, live.task, latest, pull) || !pull || !this.store.claimCleanup(id)) return 'stale';
        this.recordPullState(live.task, pull);
        return 'accepted';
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
    const approval = this.approvals.isNotice(post);
    const current = () => this.store.currentNotice(post) && (!approval || this.approvals.currentNotice(post));
    try {
      if (repo && target && current() && (!approval || await this.approvals.verifyNotice(post))) {
        const fallback = task?.pull && post.id === developmentFallback(task);
        const legacy = fallback ? this.store.legacyPullNotices(task.key) : [];
        await this.gh.comment(repo, target.issue, marker(post.id), post.content, Math.min(post.created, legacy[0]?.created ?? post.created), {
          current, ...(legacy.length && task?.pull ? { legacy: {
            markers: legacy.map((notice) => marker(notice.id)), url: prUrl(repo.name, task.pull),
          } } : {}),
        });
      }
      this.store.settleOutgoing(post, post.attempts, this.now(), true);
    } catch (error) {
      if (!current()) return;
      const attempts = post.attempts + 1;
      if (attempts === maxAttempts) this.note(`issue notification ${post.key} exhausted retries: ${apiProblem(error)}`);
      this.store.settleOutgoing(post, attempts, this.now() + Math.max(retryDelay(attempts), apiDelay(error)), attempts >= maxAttempts);
    }
  }
}
