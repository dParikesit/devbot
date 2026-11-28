import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ServiceHostError } from '@openchamber/sdk';
import type { GuestSessionEventRequest, ServiceHost } from '@openchamber/sdk';
import { z } from 'zod';
import { approvalOfferSchema, approvalRef, currentApproval, localPermissionRequest, newApprovalRef } from '../approval.ts';
import {
  approvalAcknowledgment, approvalCheckReply, approvalClaimTtl, approvalOfferTtl, approvalOutcome, approvalPath,
  approvalProtocol, approvalProtocolHeader, approvalRequest,
} from '../approval-transport.ts';
import type { ApprovalRequest } from '../approval-transport.ts';
import { jobSchema, nonce, positiveId, repoName } from '../common.ts';
import { digest, revision } from '../control.ts';
import { sameScope, scopeSchema } from './config.ts';
import type { Bootstrap, Scope } from './config.ts';
import type { State } from './journal.ts';
import { readPrivate } from './private-files.ts';

const boot = randomUUID();
const repoOptIn = z.strictObject({ repo: repoName, route: jobSchema.shape.route, policyRevision: revision, policyGeneration: nonce });
const enrollment = z.strictObject({
  generation: nonce, policyRevision: revision, policyGeneration: nonce, boot: nonce, turnEnd: positiveId,
});
export const approvalOptInSchema = scopeSchema.extend({
  generation: nonce,
  dedicatedSessions: z.literal(true),
  repositories: z.array(repoOptIn).min(1).max(50).refine((repos) => new Set(repos.map((r) => r.repo)).size === repos.length),
});
type OptIn = z.infer<typeof approvalOptInSchema>;
export function loadApprovalOptIn(root: string, scope: Scope): OptIn | null {
  try {
    const raw = readPrivate(path.join(root, 'github-approvals-v1.json'), 16_384);
    const parsed = raw === null ? null : approvalOptInSchema.parse(JSON.parse(raw));
    return parsed && sameScope(parsed, scope) ? parsed : null;
  } catch { return null; }
}

const pending = z.discriminatedUnion('phase', [
  z.strictObject({ phase: z.literal('open'), requestId: z.string().min(1).max(256).refine((id) => id === id.trim()) }),
  z.strictObject({ phase: z.literal('cancel') }),
  z.strictObject({ phase: z.literal('attempted'), checkId: nonce }),
  z.strictObject({ phase: z.literal('receipt'), checkId: nonce, outcome: approvalOutcome }),
]);
export const approvalJournalSchema = z.strictObject({
  enrollment, closed: z.boolean().optional(), uncertain: z.boolean().optional(),
  seen: z.array(revision).max(32),
  outstanding: z.strictObject({ offer: approvalOfferSchema, pending }).optional(),
  lastReceipt: z.strictObject({ ref: approvalRef, checkId: nonce, outcome: approvalOutcome }).optional(),
});
type ApprovalJournal = z.infer<typeof approvalJournalSchema>;
type Outstanding = NonNullable<ApprovalJournal['outstanding']>;
type AnswerPermission = ServiceHost['sessions']['answerPermission'];
type Channel = (request: ApprovalRequest) => Promise<unknown>;

export class RemoteApprovals {
  constructor(private readonly bootstrap: Bootstrap, private readonly snapshot: string, private readonly fetcher = fetch) {}

  readonly send: Channel = async (request) => {
    const response = await this.fetcher(`${this.bootstrap.gateway}${approvalPath}`, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(approvalClaimTtl),
      headers: { authorization: `Bearer ${this.bootstrap.token}`, 'x-devbot-instance': this.bootstrap.instance,
        'x-devbot-config': this.snapshot, 'content-type': 'application/json', [approvalProtocolHeader]: approvalProtocol },
      body: JSON.stringify(approvalRequest.parse(request)),
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      // An old gateway cannot have recorded a native receipt or issue a valid claim.
      if (request.kind === 'check') return { status: 'closed' };
      if (request.kind === 'cancel') return { status: 'recorded' };
    }
    if (!response.ok || response.headers.get(approvalProtocolHeader) !== approvalProtocol || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error('approval-channel-unavailable');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 4096) throw new Error('approval-response-too-large');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    return JSON.parse(Buffer.concat(chunks).toString());
  };
}

export class WorkerApprovals {
  constructor(
    private readonly scope: Scope,
    private readonly optIn: () => OptIn | null,
    private readonly answer?: AnswerPermission,
    private readonly channel?: Channel,
    private readonly now = Date.now,
    private readonly bootId = boot,
  ) {}

  private currentEnrollment(state: State) {
    // 2.8.1 does not put a prompt/turn ID on permission events. Avoid reused sessions.
    if (!this.answer || state.job.kind !== 'start') return null;
    const config = this.optIn();
    if (!config || !sameScope(config, this.scope)) return null;
    const repo = config.repositories.find((entry) => entry.repo === state.job.repo && entry.route === state.job.route);
    return repo ? { generation: config.generation, policyRevision: repo.policyRevision, policyGeneration: repo.policyGeneration,
      boot: this.bootId } : null;
  }

  // Called only immediately before a new host dispatch. Recovered claims do not enroll a turn.
  enroll(state: State, turnEnd: number) {
    if (state.mode !== 'dispatching' || !state.dispatchConfirmed || state.session || state.job.knownSession) return;
    const consent = this.currentEnrollment(state);
    if (consent) state.approval = { enrollment: { ...consent, turnEnd }, seen: [] };
  }

  private stillEnrolled(state: State) {
    const saved = state.approval?.enrollment;
    const current = this.currentEnrollment(state);
    return !!saved && current?.generation === saved.generation && current.policyRevision === saved.policyRevision
      && current.policyGeneration === saved.policyGeneration && current.boot === saved.boot;
  }

  // Called only with a bearer-authenticated, SDK-parsed event. The current durable binding is mandatory.
  observe(state: State, callback: GuestSessionEventRequest) {
    const saved = state.approval;
    const { event, content } = callback;
    const { session, worktree, job } = state;
    if (!saved || saved.closed || state.mode !== 'active' || !state.bound || !state.dispatchConfirmed || !session || !worktree
      || event.session.id !== session || event.session.parentId !== null || event.project.directory !== worktree
      || event.at < state.dispatched || event.at > this.now()) return false;
    if (event.type === 'turn-finished' || !this.stillEnrolled(state)) {
      saved.closed = true;
      return true;
    }
    if (saved.uncertain || saved.outstanding || saved.seen.length >= 32
      || state.signal === 'failed' || state.signal === 'deleted'
      || content?.type !== 'permission-asked' || content.sessionTitle !== `Devbot ${job.repo} #${job.issue} [${job.id}]`) return false;
    const now = this.now();
    const native = localPermissionRequest(callback, {
      optedIn: true, sessionAnswersGranted: true, session, worktree, dispatchedAt: state.dispatched,
    }, now);
    const expiresAt = Math.min(event.at + approvalOfferTtl, saved.enrollment.turnEnd);
    if (!native || expiresAt <= now) return false;
    const key = digest(native.requestId);
    if (saved.seen.includes(key)) return false;
    saved.seen.push(key);
    saved.outstanding = {
      offer: approvalOfferSchema.parse({ id: job.id, route: job.route, repo: job.repo, issue: job.issue, session,
        instance: this.scope.instance, ref: newApprovalRef(), expiresAt,
        policyRevision: saved.enrollment.policyRevision, policyGeneration: saved.enrollment.policyGeneration }),
      pending: { phase: 'open', requestId: native.requestId },
    };
    return true;
  }

  private async acknowledge(saved: ApprovalJournal, record: Outstanding, save: () => void) {
    if (!this.channel) throw new Error('approval-channel-unavailable');
    const { offer, pending } = record;
    if (pending.phase !== 'receipt' && pending.phase !== 'cancel') return;
    const reply = await this.channel(pending.phase === 'cancel' ? { kind: 'cancel', offer }
      : { kind: 'receipt', offer, checkId: pending.checkId, outcome: pending.outcome });
    if (!approvalAcknowledgment.safeParse(reply).success) throw new Error('approval-receipt-unconfirmed');
    if (pending.phase === 'receipt') saved.lastReceipt = { ref: offer.ref, checkId: pending.checkId, outcome: pending.outcome };
    delete saved.outstanding;
    save();
  }

  async flush(state: State, save: () => void) {
    const saved = state.approval;
    if (!saved) return;
    if (!saved.closed && !this.stillEnrolled(state)) {
      saved.closed = true; // Durable even if the LAN policy is subsequently restored.
      save();
    }
    const record = saved.outstanding;
    if (!record) return;
    if (saved.closed && record.pending.phase === 'open') {
      record.pending = { phase: 'cancel' };
      save();
    }
    if (record.pending.phase === 'attempted') {
      record.pending = { phase: 'receipt', checkId: record.pending.checkId, outcome: 'uncertain' };
      saved.uncertain = true;
      saved.closed = true;
      save();
    }
    await this.acknowledge(saved, record, save);
  }

  async cancel(state: State, save: () => void) {
    const record = state.approval?.outstanding;
    if (!record || record.pending.phase !== 'open') return;
    record.pending = { phase: 'cancel' };
    save();
    await this.flush(state, save);
  }

  async close(state: State, save: () => void) {
    if (!state.approval) return;
    if (!state.approval.closed) {
      state.approval.closed = true;
      save();
    }
    await this.flush(state, save);
  }

  private canAnswer(state: State, offer: Outstanding['offer']) {
    const saved = state.approval;
    return !!saved && state.mode === 'active' && state.bound && state.dispatchConfirmed && !!state.session
      && !saved.closed && !saved.uncertain && state.signal !== 'failed' && state.signal !== 'deleted'
      && this.stillEnrolled(state)
      && currentApproval(offer, {
        id: state.job.id, repo: state.job.repo, issue: state.job.issue, route: state.job.route, session: state.session,
        instance: this.scope.instance, policyRevision: saved.enrollment.policyRevision, policyGeneration: saved.enrollment.policyGeneration,
      }, offer.ref, this.now());
  }

  async check(state: State, save: () => void) {
    const saved = state.approval;
    const record = saved?.outstanding;
    if (!saved || !record || record.pending.phase !== 'open') return;
    const { offer } = record;
    if (!this.canAnswer(state, offer) || !this.channel || !this.answer) { await this.close(state, save); return; }
    const checkId = randomUUID();
    const claimBy = Math.min(this.now() + approvalClaimTtl, offer.expiresAt);
    const reply = approvalCheckReply.safeParse(await this.channel({ kind: 'check', offer, checkId, claimBy }));
    if (saved.outstanding !== record || record.pending.phase !== 'open') return;
    if (!this.canAnswer(state, offer)) { await this.close(state, save); return; }
    if (!reply.success) throw new Error('approval-response-invalid');
    if (reply.data.status === 'waiting') return;
    if (reply.data.status === 'closed') { await this.close(state, save); return; }
    const { answer, claimExpiresAt } = reply.data;
    if (reply.data.checkId !== checkId || !currentApproval(offer, answer, answer.ref, this.now()) || answer.expiresAt !== offer.expiresAt
      || claimExpiresAt > claimBy || this.now() >= claimExpiresAt) return;

    const { requestId } = record.pending;
    record.pending = { phase: 'attempted', checkId };
    save();
    let outcome: z.infer<typeof approvalOutcome> = 'uncertain';
    if (this.now() >= claimExpiresAt || !this.canAnswer(state, offer)) outcome = 'refused';
    else {
      try {
        if ((await this.answer(offer.session, requestId, { decision: answer.decision }))?.answered === true) outcome = 'answered';
      } catch (error) {
        if (error instanceof ServiceHostError && error.status === 404 && error.code === 'SESSION_FAILED') outcome = 'not-pending';
        else if (error instanceof ServiceHostError && [401, 403].includes(error.status)) outcome = 'refused';
      }
    }
    record.pending = { phase: 'receipt', checkId, outcome };
    if (outcome === 'uncertain') saved.uncertain = true;
    if (outcome === 'refused' || outcome === 'uncertain') saved.closed = true;
    save();
    await this.flush(state, save);
  }
}
