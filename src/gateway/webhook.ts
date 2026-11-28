import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ApprovalPolicy } from '../approval.ts';
import { approvalIssueIdentity, readVerifiedApprovalComment } from '../approval-github.ts';
import type { ApprovalComment, ApprovalIssueIdentity } from '../approval-github.ts';
import { baseBranch, boundedText, login, positiveId, repoName, sha } from '../common.ts';
import type { GatewayConfig } from './config.ts';

export type Intake = {
  key: string; repo: string; repoId: number; installation: number; route: string; number: number;
} & (
  { kind: 'start'; actor: string; title: string; text: string; issueIdentity?: ApprovalIssueIdentity }
  | { kind: 'approval'; comment: ApprovalComment }
  | { kind: 'approval-issue-closed'; issueIdentity: ApprovalIssueIdentity; closedAt: number }
  | { kind: 'command'; actor: string; thread: 'issue' | 'pull'; mode: 'answer' | 'revise' | 'retry' | 'sync-project'; text: string; turn: string | null }
  | { kind: 'pull-closed'; branch: string; base: string; head: string; merged: boolean; updatedAt?: number }
  | { kind: 'pull-reopened'; branch: string; base: string; head: string; updatedAt?: number }
  // Older SQLite inboxes can still contain a pending merge delivery.
  | { kind: 'merge'; branch: string; base: string; head: string }
);

export function verifyWebhook(raw: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature.slice(7), 'hex'), createHmac('sha256', secret).update(raw).digest());
}

const repoIdentity = z.object({ full_name: repoName, id: positiveId });
const envelope = z.object({
  action: z.string(),
  repository: repoIdentity,
  installation: z.object({ id: positiveId }),
});
const humanSender = z.object({ sender: z.object({ login, type: z.literal('User') }) });
const pullTransition = z.object({
  number: positiveId,
  pull_request: z.object({ number: positiveId, state: z.enum(['open', 'closed']), merged: z.boolean(), updated_at: z.string().optional(),
    head: z.object({ ref: z.string().regex(/^devbot\/issue-[1-9][0-9]{0,15}$/), repo: repoIdentity, sha }),
    base: z.object({ ref: baseBranch, repo: repoIdentity }),
  }),
});
const thread = z.object({ number: positiveId, pull_request: z.object({}).optional() });
const label = z.object({
  issue: thread.extend({ state: z.literal('open'), title: z.string(), body: z.string().nullable(),
    id: z.unknown().optional(), node_id: z.unknown().optional() }),
  label: z.object({ name: z.string() }),
});
const comment = z.object({ id: positiveId, body: z.string().nullable(), user: z.object({ login, type: z.literal('User') }) });
const commentEvent = z.object({ issue: thread, comment });
const reviewEvent = z.object({ pull_request: thread, review: comment });
const inlineEvent = z.object({ pull_request: thread, comment });
const closedIssue = z.object({ issue: approvalIssueIdentity.extend({
  number: positiveId, state: z.literal('closed'), closed_at: z.iso.datetime(), pull_request: z.never().optional(),
}) });

function readCommand(text: string, bot: string) {
  const slug = bot.slice(0, -5);
  const match = new RegExp(`^@${slug}(?:\\[bot\\])?[ \\t]+(answer|revise|retry|sync-project)(?:\\s+([\\s\\S]+))?$`, 'i').exec(boundedText(text));
  if (!match) return null;
  const mode = match[1].toLowerCase() as 'answer' | 'revise' | 'retry' | 'sync-project';
  const payload = match[2]?.trim() ?? '';
  if (mode === 'retry' || mode === 'sync-project') return payload ? null : { mode, text: '', turn: null };
  if (mode === 'revise') return payload ? { mode, text: payload, turn: null } : null;
  const answer = /^([0-9a-f-]{36})\s+([\s\S]+)$/.exec(payload);
  return answer?.[2]?.trim() ? { mode, text: answer[2].trim(), turn: answer[1] } : null;
}

export function takeEvent(event: string | undefined, payload: unknown, config: GatewayConfig, delivery: string,
  approvalPolicy?: (repoId: number) => ApprovalPolicy | undefined): Intake | null {
  const parsed = envelope.safeParse(payload);
  if (!parsed.success) return null;
  const { repository, installation, action } = parsed.data;
  const repo = config.repositories.find((r) => r.name === repository.full_name && r.id === repository.id && r.installation === installation.id);
  if (!repo) return null;
  const binding = { repo: repo.name, repoId: repo.id, installation: repo.installation, route: repo.route };
  if (event === 'issue_comment' && action === 'created') {
    const policy = approvalPolicy?.(repo.id);
    const approval = policy && readVerifiedApprovalComment(event, payload, policy);
    if (approval) return { ...binding, kind: 'approval', key: `${repo.id}:${event}:${approval.commentId}`, number: approval.issue, comment: approval };
  }
  if (event === 'issues' && action === 'closed' && approvalPolicy?.(repo.id)) {
    const closed = closedIssue.safeParse(payload);
    if (!closed.success) return null;
    const { id, node_id, number, closed_at } = closed.data.issue;
    return { ...binding, kind: 'approval-issue-closed', key: `delivery:${delivery}`, number,
      issueIdentity: { id, node_id }, closedAt: Date.parse(closed_at) };
  }
  if (event === 'pull_request' && (action === 'closed' || action === 'reopened')) {
    const parsedPull = pullTransition.safeParse(payload);
    if (!parsedPull.success) return null;
    const { number, pull_request: pr } = parsedPull.data;
    if (pr.number !== number || [pr.head, pr.base].some((ref) =>
      ref.repo.id !== repo.id || ref.repo.full_name !== repo.name)) return null;
    // Merge queues and other GitHub automation may be the sender; this is just a signal to verify with GitHub.
    const updatedAt = Date.parse(pr.updated_at ?? '');
    const pull = { ...binding, key: `delivery:${delivery}`, number, branch: pr.head.ref, base: pr.base.ref, head: pr.head.sha,
      ...(Number.isFinite(updatedAt) ? { updatedAt } : {}) };
    if (action === 'reopened') return pr.state === 'open' && !pr.merged ? { ...pull, kind: 'pull-reopened' } : null;
    return pr.state === 'closed' ? { ...pull, kind: 'pull-closed', merged: pr.merged } : null;
  }
  const sender = humanSender.safeParse(payload);
  if (!sender.success) return null;
  const actor = sender.data.sender.login.toLowerCase();
  if (repo.actors && !repo.actors.includes(actor)) return null;
  const base = { ...binding, actor };
  if (event === 'issues' && action === 'labeled') {
    const tagged = label.safeParse(payload);
    if (!tagged.success || tagged.data.issue.pull_request || tagged.data.label.name !== repo.label) return null;
    const { number, title, body } = tagged.data.issue;
    const identity = approvalIssueIdentity.safeParse(tagged.data.issue);
    return { ...base, key: `delivery:${delivery}`, kind: 'start', number, title: boundedText(title).slice(0, 200), text: boundedText(body ?? ''),
      ...(identity.success ? { issueIdentity: identity.data } : {}) };
  }
  let data: { id: number; body: string | null; user: { login: string } };
  let number: number;
  let location: 'issue' | 'pull' = 'pull';
  if (event === 'issue_comment' && action === 'created') {
    const parsed = commentEvent.safeParse(payload);
    if (!parsed.success) return null;
    data = parsed.data.comment;
    number = parsed.data.issue.number;
    location = parsed.data.issue.pull_request ? 'pull' : 'issue';
  } else if (event === 'pull_request_review' && action === 'submitted') {
    const parsed = reviewEvent.safeParse(payload);
    if (!parsed.success) return null;
    data = parsed.data.review;
    number = parsed.data.pull_request.number;
  } else if (event === 'pull_request_review_comment' && action === 'created') {
    const parsed = inlineEvent.safeParse(payload);
    if (!parsed.success) return null;
    data = parsed.data.comment;
    number = parsed.data.pull_request.number;
  } else return null;
  if (data.user.login.toLowerCase() !== actor) return null;
  const cmd = readCommand(data.body ?? '', config.botLogin);
  if (cmd?.mode === 'sync-project' && location !== 'issue') return null;
  return cmd && { ...base, key: `${repo.id}:${event}:${data.id}`, kind: 'command', thread: location, number, ...cmd };
}
