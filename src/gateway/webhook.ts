import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { baseBranch, boundedText, login, positiveId, repoName, sha } from '../common.ts';
import type { GatewayConfig } from './config.ts';

export type Intake = {
  key: string; repo: string; repoId: number; installation: number; route: string; number: number;
} & (
  { kind: 'start'; actor: string; title: string; text: string }
  | { kind: 'command'; actor: string; thread: 'issue' | 'pull'; mode: 'answer' | 'revise' | 'retry' | 'sync-project'; text: string; turn: string | null }
  | { kind: 'pull-closed'; branch: string; base: string; head: string; merged: boolean }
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
const closeEvent = z.object({
  number: positiveId,
  pull_request: z.object({ number: positiveId, state: z.literal('closed'), merged: z.boolean(),
    head: z.object({ ref: z.string().regex(/^devbot\/issue-[1-9][0-9]{0,15}$/), repo: repoIdentity, sha }),
    base: z.object({ ref: baseBranch, repo: repoIdentity }),
  }),
});
const thread = z.object({ number: positiveId, pull_request: z.object({}).optional() });
const label = z.object({
  issue: thread.extend({ state: z.literal('open'), title: z.string(), body: z.string().nullable() }),
  label: z.object({ name: z.string() }),
});
const comment = z.object({ id: positiveId, body: z.string().nullable(), user: z.object({ login, type: z.literal('User') }) });
const commentEvent = z.object({ issue: thread, comment });
const reviewEvent = z.object({ pull_request: thread, review: comment });
const inlineEvent = z.object({ pull_request: thread, comment });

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

export function takeEvent(event: string | undefined, payload: unknown, config: GatewayConfig, delivery: string): Intake | null {
  const parsed = envelope.safeParse(payload);
  if (!parsed.success) return null;
  const { repository, installation, action } = parsed.data;
  const repo = config.repositories.find((r) => r.name === repository.full_name && r.id === repository.id && r.installation === installation.id);
  if (!repo) return null;
  const binding = { repo: repo.name, repoId: repo.id, installation: repo.installation, route: repo.route };
  if (event === 'pull_request' && action === 'closed') {
    const closed = closeEvent.safeParse(payload);
    if (!closed.success) return null;
    const { number, pull_request: pr } = closed.data;
    if (pr.number !== number || [pr.head, pr.base].some((ref) =>
      ref.repo.id !== repo.id || ref.repo.full_name !== repo.name)) return null;
    // Merge queues and other GitHub automation may be the sender; this is just a signal to verify with GitHub.
    return { ...binding, key: `delivery:${delivery}`, kind: 'pull-closed', number, branch: pr.head.ref,
      base: pr.base.ref, head: pr.head.sha, merged: pr.merged };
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
    return { ...base, key: `delivery:${delivery}`, kind: 'start', number, title: boundedText(title).slice(0, 200), text: boundedText(body ?? '') };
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
