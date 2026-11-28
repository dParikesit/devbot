import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { boundedText, login, positiveId, repoName } from '../common.ts';
import type { GatewayConfig } from './config.ts';

export type Intake = {
  key: string; repo: string; repoId: number; installation: number; route: string; actor: string; number: number;
} & (
  { kind: 'start'; title: string; text: string }
  | { kind: 'command'; thread: 'issue' | 'pull'; mode: 'answer' | 'revise' | 'retry'; text: string; turn: string | null }
);

export function verifyWebhook(raw: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature.slice(7), 'hex'), createHmac('sha256', secret).update(raw).digest());
}

const envelope = z.object({
  action: z.string(),
  repository: z.object({ full_name: repoName, id: positiveId }),
  installation: z.object({ id: positiveId }),
  sender: z.object({ login, type: z.literal('User') }),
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
  const match = new RegExp(`^@${slug}(?:\\[bot\\])?[ \\t]+(answer|revise|retry)(?:\\s+([\\s\\S]+))?$`, 'i').exec(boundedText(text));
  if (!match) return null;
  const mode = match[1].toLowerCase() as 'answer' | 'revise' | 'retry';
  const payload = match[2]?.trim() ?? '';
  if (mode === 'retry') return payload ? null : { mode, text: '', turn: null };
  if (mode === 'revise') return payload ? { mode, text: payload, turn: null } : null;
  const answer = /^([0-9a-f-]{36})\s+([\s\S]+)$/.exec(payload);
  return answer?.[2]?.trim() ? { mode, text: answer[2].trim(), turn: answer[1] } : null;
}

export function takeEvent(event: string | undefined, payload: unknown, config: GatewayConfig, delivery: string): Intake | null {
  const parsed = envelope.safeParse(payload);
  if (!parsed.success) return null;
  const { sender, repository, installation, action } = parsed.data;
  const repo = config.repositories.find((r) => r.name === repository.full_name && r.id === repository.id && r.installation === installation.id);
  const actor = sender.login.toLowerCase();
  if (!repo || (repo.actors && !repo.actors.includes(actor))) return null;
  const base = { repo: repo.name, repoId: repo.id, installation: repo.installation, route: repo.route, actor };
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
  return cmd && { ...base, key: `${repo.id}:${event}:${data.id}`, kind: 'command', thread: location, number, ...cmd };
}
