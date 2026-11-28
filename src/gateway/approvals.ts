import { randomUUID } from 'node:crypto';
import { approvalMatchesPolicy, currentApproval, resolveApprovalPolicy } from '../approval.ts';
import type { ApprovalBinding, ApprovalOffer, ApprovalPolicy } from '../approval.ts';
import { currentApprovalComment } from '../approval-github.ts';
import type { ApprovalComment } from '../approval-github.ts';
import { approvalClaimTtl, approvalOfferTtl } from '../approval-transport.ts';
import type { ApprovalRequest } from '../approval-transport.ts';
import { HttpError } from '../common.ts';
import { digest } from '../control.ts';
import type { GatewayConfig, Repository } from './config.ts';
import { GitHubError } from './github.ts';
import type { GitHub } from './github.ts';
import type { Outbox, Store, Task } from './store.ts';

const noticePrefix = 'permission-approval:';
const maxReferencesPerTurn = 32;
type Pending = {
  offer: ApprovalOffer; repo_id: number; created: number; state: 'open' | 'staged' | 'claimed' | 'closed';
  comment: ApprovalComment | null; check_id: string | null; outcome: string | null;
};
type Live = { repo: Repository; task: Task; policy: ApprovalPolicy; binding: ApprovalBinding };
const recorded = { status: 'recorded' } as const;
const waiting = { status: 'waiting' } as const;
const closed = { status: 'closed' } as const;

export class GatewayApprovals {
  private readonly policies = new Map<number, ApprovalPolicy>();

  constructor(private readonly store: Store, config: GatewayConfig, private readonly gh: GitHub, private readonly now: () => number) {
    this.store.atomic(() => {
      for (const repo of config.repositories) {
        const optIn = {
          repoEnabled: repo.githubApprovals, instanceEnabled: config.instances.get(repo.instance)?.githubApprovals,
          appId: config.appId, botLogin: config.botLogin, repo: repo.name, repoId: repo.id, installation: repo.installation,
          instance: repo.instance, route: repo.route, operatorIds: repo.approvalOperatorIds,
        };
        const old = this.store.db.prepare('SELECT revision,epoch,generation FROM approval_policies WHERE repo_id=?').get(repo.id);
        const policy = resolveApprovalPolicy({ ...optIn, generation: randomUUID() });
        if (!policy) continue;
        const epoch = repo.approvalEpoch ?? null;
        const current = old?.revision === policy.revision && old.epoch === epoch
          ? resolveApprovalPolicy({ ...optIn, generation: old.generation })! : policy;
        this.policies.set(repo.id, current);
        this.store.db.prepare(`INSERT INTO approval_policies(repo_id,revision,epoch,generation) VALUES (?,?,?,?)
          ON CONFLICT(repo_id) DO UPDATE SET revision=excluded.revision,epoch=excluded.epoch,generation=excluded.generation`)
          .run(repo.id, current.revision, epoch, current.generation);
      }
      this.store.db.prepare('DELETE FROM approval_policies WHERE repo_id NOT IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify([...this.policies.keys()]));
      this.store.db.exec(`UPDATE permission_approvals SET state='closed',comment=NULL
        WHERE state<>'closed' AND NOT EXISTS (SELECT 1 FROM approval_policies p
          WHERE p.repo_id=permission_approvals.repo_id AND p.generation=permission_approvals.generation);
        UPDATE inbox SET done=1,data='{}' WHERE done=0 AND json_extract(data,'$.kind')='approval'
          AND NOT EXISTS (SELECT 1 FROM approval_policies p WHERE p.repo_id=json_extract(inbox.data,'$.repoId')
            AND p.generation=json_extract(inbox.data,'$.comment.policyGeneration'));`);
    });
    this.repositories = config.repositories;
  }
  private readonly repositories: readonly Repository[];

  policy(repoId: number) {
    const policy = this.policies.get(repoId);
    return policy && this.store.db.prepare('SELECT 1 FROM approval_policies WHERE repo_id=? AND generation=?')
      .get(repoId, policy.generation) ? policy : undefined;
  }

  pins(instance: string) {
    return { repositories: [...this.policies.keys()].flatMap((repoId) => {
      const policy = this.policy(repoId);
      return policy?.instance === instance ? [{ repo: policy.repo, route: policy.route,
        policyRevision: policy.revision, policyGeneration: policy.generation }] : [];
    }) };
  }

  expire() {
    if (!this.policies.size) return;
    this.store.db.prepare("UPDATE permission_approvals SET state='closed',comment=NULL WHERE state<>'closed' AND expires<=?")
      .run(this.now());
  }

  private read(ref: string): Pending | undefined {
    const row = this.store.db.prepare('SELECT * FROM permission_approvals WHERE ref=?').get(ref);
    if (row) return { ...row, offer: JSON.parse(String(row.offer)), comment: row.comment === null ? null : JSON.parse(String(row.comment)) } as Pending;
  }

  private live(offer: ApprovalOffer, instance = offer.instance): Live | undefined {
    const reservation = this.store.turnReservation(offer.id);
    if (!reservation?.negotiated || reservation.complete || reservation.instance !== instance
      || reservation.issue !== offer.issue || reservation.route !== offer.route) return;
    const repo = this.repositories.find((r) => r.id === reservation.repo_id);
    const policy = repo && this.policy(repo.id);
    const task = this.store.get(reservation.task_key);
    if (!repo || !policy || !task?.issueIdentity || task.approvalIssueClosed || task.stage !== 'running' || !task.dispatchRecorded
      || task.job.kind !== 'start' || task.job.id !== reservation.id || task.job.route !== reservation.route
      || task.repo !== repo.name || task.job.repo !== repo.name || task.repoId !== repo.id || task.installation !== repo.installation
      || task.key !== `${repo.name}:${offer.issue}` || task.issue !== offer.issue || task.job.issue !== offer.issue
      || task.pull !== null || task.session !== offer.session || !task.worktree || this.store.hasVerifiedMerge(task.key)) return;
    const binding: ApprovalBinding = { id: task.job.id, repo: repo.name, issue: task.issue, route: task.job.route,
      instance, session: task.session, policyRevision: policy.revision, policyGeneration: policy.generation };
    if (approvalMatchesPolicy(binding, policy) && currentApproval(offer, binding, offer.ref, this.now())) return { repo, task, policy, binding };
  }

  private matchingComment(row: Pending, comment: ApprovalComment) {
    const live = this.live(row.offer);
    const identity = live?.task.issueIdentity;
    // GitHub records timestamps to seconds; permit the registration second.
    if (live && identity?.node_id === comment.issueNodeId && row.repo_id === live.repo.id
      && Date.parse(comment.createdAt) >= Math.floor(row.created / 1000) * 1000
      && currentApprovalComment(comment, { ...row.offer, issueId: identity.id }, live.binding, live.policy, this.now())) return live;
  }

  accepts(comment: ApprovalComment) {
    const row = this.read(comment.ref);
    return row?.state === 'open' && !!this.matchingComment(row, comment);
  }

  private async verified(repo: Repository, comment: ApprovalComment) {
    try { return await this.gh.verifyApproval?.(repo, comment) === true; }
    catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || (error.status === 403 && !error.retryAfter))) return false;
      throw error;
    }
  }

  async stage(comment: ApprovalComment) {
    const row = this.read(comment.ref);
    const live = row?.state === 'open' && this.matchingComment(row, comment);
    if (!live || !await this.verified(live.repo, comment)) return;
    return () => {
      const current = this.read(comment.ref);
      if (current?.state === 'open' && this.matchingComment(current, comment)) {
        this.store.db.prepare("UPDATE permission_approvals SET state='staged',comment=? WHERE ref=? AND state='open'")
          .run(JSON.stringify(comment), comment.ref);
      }
    };
  }

  private close(ref: string) {
    this.store.db.prepare("UPDATE permission_approvals SET state='closed',comment=NULL WHERE ref=?").run(ref);
    this.store.cancelNotice(`${noticePrefix}${ref}`);
  }

  private insert(offer: ApprovalOffer, live: Live, state: 'open' | 'closed') {
    const count = this.store.db.prepare('SELECT count(*) AS n FROM permission_approvals WHERE turn=?').get(offer.id);
    if (Number(count?.n) >= maxReferencesPerTurn) return false;
    this.store.db.prepare(`INSERT INTO permission_approvals(ref,turn,repo_id,generation,offer,created,expires,state)
      VALUES (?,?,?,?,?,?,?,?)`).run(offer.ref, offer.id, live.repo.id, offer.policyGeneration,
      JSON.stringify(offer), this.now(), offer.expiresAt, state);
    return true;
  }

  private exact(offer: ApprovalOffer) {
    const row = this.read(offer.ref);
    if (row && digest(offer) !== digest(row.offer)) throw new HttpError(409, 'approval-mismatch');
    return row;
  }

  async request(instance: string, request: ApprovalRequest, connected: () => boolean) {
    const { offer } = request;
    if (offer.instance !== instance) throw new HttpError(409, 'approval-mismatch');
    if (request.kind === 'receipt') return this.store.atomic(() => {
      const row = this.exact(offer);
      if (!row || row.check_id !== request.checkId || (row.outcome !== null && row.outcome !== request.outcome)) {
        throw new HttpError(409, 'approval-mismatch');
      }
      this.store.db.prepare('UPDATE permission_approvals SET outcome=? WHERE ref=?').run(request.outcome, offer.ref);
      this.close(offer.ref);
      return recorded;
    });
    if (request.kind === 'cancel') return this.store.atomic(() => {
      if (this.exact(offer)) this.close(offer.ref);
      else {
        const live = this.live(offer, instance);
        if (live && offer.expiresAt <= this.now() + approvalOfferTtl) this.insert(offer, live, 'closed');
      }
      return recorded;
    });

    const next = this.store.atomic(() => {
      const row = this.exact(offer);
      const live = this.live(offer, instance);
      if (!live || offer.expiresAt > this.now() + approvalOfferTtl) {
        if (row) this.close(offer.ref);
        return closed;
      }
      if (row) {
        if (row.state === 'open') return waiting;
        if (row.state !== 'staged' || !row.comment) return closed;
        if (!this.matchingComment(row, row.comment)) { this.close(offer.ref); return closed; }
        return { stage: row.comment, repo: live.repo };
      }
      const other = this.store.db.prepare(`SELECT 1 FROM permission_approvals WHERE turn=? AND expires>? AND state<>'closed'`)
        .get(offer.id, this.now());
      if (other || !this.insert(offer, live, 'open')) return closed;
      const bot = live.policy.botLogin.slice(0, -5);
      this.store.notifyIntake({ repo: live.repo.name, repoId: live.repo.id, installation: live.repo.installation,
        issue: live.task.issue, route: live.repo.route }, `${noticePrefix}${offer.ref}`,
      `Devbot is waiting for a tool permission. Review the exact request in OpenChamber. ` +
      `An authorized operator can post \`@${bot} approve ${offer.ref}\` (allow once) or \`@${bot} deny ${offer.ref}\` here ` +
      `before this reference expires, or decide in OpenChamber.`, this.now());
      return waiting;
    });
    if (!('stage' in next)) return next;
    if (request.claimBy <= this.now()) return waiting;
    const verified = await this.verified(next.repo, next.stage);
    return this.store.atomic(() => {
      const row = this.exact(offer);
      if (row?.state !== 'staged' || !row.comment || digest(row.comment) !== digest(next.stage)) return closed;
      if (!verified || !this.matchingComment(row, row.comment)) { this.close(offer.ref); return closed; }
      const now = this.now();
      const claimExpiresAt = Math.min(request.claimBy, offer.expiresAt, now + approvalClaimTtl);
      if (!connected() || now >= claimExpiresAt) return waiting;
      this.store.db.prepare("UPDATE permission_approvals SET state='claimed',comment=NULL,check_id=?,decision=? WHERE ref=?")
        .run(request.checkId, next.stage.decision, offer.ref);
      this.store.cancelNotice(`${noticePrefix}${offer.ref}`);
      return { status: 'claimed' as const, checkId: request.checkId, claimExpiresAt, answer: { ...offer, decision: next.stage.decision } };
    });
  }

  isNotice(post: Outbox) { return post.id.startsWith(noticePrefix); }

  private notice(post: Outbox) {
    const ref = post.id.slice(noticePrefix.length);
    const row = this.read(ref);
    const live = row?.state === 'open' && this.live(row.offer);
    if (live && post.key === live.task.key) return live;
  }

  currentNotice(post: Outbox) { return !!this.notice(post); }

  async verifyNotice(post: Outbox) {
    const live = this.notice(post);
    if (!live) return false;
    const issue = await this.gh.issue(live.repo, live.task.issue);
    const identity = live.task.issueIdentity;
    if (issue?.open && issue.identity?.id === identity?.id && issue.identity?.node_id === identity?.node_id) return true;
    this.store.atomic(() => this.close(post.id.slice(noticePrefix.length)));
    return false;
  }
}
