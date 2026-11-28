import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';

export const MAX_WEBHOOK = 1_048_576;
export const MAX_REPORT = 3_000_000;
export const MAX_FILES = 80;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_CHANGE_BYTES = 1024 * 1024;
export const MAX_TEXT = 8_000;
export const repoName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/)
  .refine((s) => !['.', '..'].includes(s.split('/')[1])).transform((s) => s.toLowerCase());
export const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const nonce = z.uuid();
export const sessionId = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
export const directory = z.string().min(2).max(1_024).refine((s) => !/[\x00-\x1f\x7f]/.test(s));
export const login = z.string().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/);
export const baseBranch = z.string().min(1).max(160).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/)
  .refine((s) => s.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
    && !s.includes('..') && !s.endsWith('.') && !s.startsWith('devbot/'));

export const branchFor = (issue: number) => `devbot/issue-${issue}`;
export const issueUrl = (repo: string, issue: number) => `https://github.com/${repo}/issues/${issue}`;
export const prUrl = (repo: string, pr: number) => `https://github.com/${repo}/pull/${pr}`;
export function sameSecret(a: string | undefined, b: string): boolean {
  if (typeof a !== 'string') return false;
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export async function body(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = req.headers['content-length'];
  if (declared && Number(declared) > limit) throw new HttpError(413, 'body-too-large');
  const chunks: Buffer[] = [];
  let total = 0;
  // Preserve the request stream on overflow so the server can return a 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.from(chunk);
    total += data.length;
    if (total > limit) throw new HttpError(413, 'body-too-large');
    chunks.push(data);
  }
  return Buffer.concat(chunks, total);
}

export function parseJson(raw: Buffer | string): unknown {
  try { return JSON.parse(raw.toString()); } catch { throw new HttpError(400, 'invalid-json'); }
}
export function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

// No path syntax or platform-dependent names: this is a Git tree path, never a CLI option or an arbitrary local path.
export function safeTreePath(value: string): boolean {
  return value.length > 0 && value.length <= 512 && value.split('/').every((part) =>
    part.length > 0 && part.length <= 180 && part !== '.' && part !== '..'
    && !part.endsWith('.') && !part.endsWith(' ') && !/[\x00-\x1f\x7f\\:]/.test(part) && !/^\.git$/i.test(part));
}
const protectedNames = new Set([
  '.github', '.gitlab', '.gitlab-ci.yml', '.circleci', '.buildkite', 'jenkinsfile', '.azure-pipelines',
  'azure-pipelines.yml', '.travis.yml', 'bitbucket-pipelines.yml', '.gitmodules', '.gitattributes',
  '.opencode', 'opencode.json', 'opencode.jsonc', '.devcontainer', 'codeowners', 'agents.md',
  'gateway.toml', 'bootstrap-v1.json', 'active-turn.json',
]);
export function publishablePath(value: string): boolean {
  return safeTreePath(value) && value.toLowerCase().split('/').every((part) => !protectedNames.has(part)
    && !/^\.env(?:\.|$)/.test(part) && !/\.(?:pem|key|p12|pfx)$/.test(part));
}
const filePath = z.string().refine(publishablePath);
const canonicalBase64 = z.string().max(Math.ceil(MAX_FILE_BYTES / 3) * 4).refine((s) => {
  const bytes = Buffer.from(s, 'base64');
  return bytes.length <= MAX_FILE_BYTES && bytes.toString('base64') === s;
});
export const changesSchema = z.array(z.strictObject({
  path: filePath,
  contents: canonicalBase64.nullable(),
})).min(1).max(MAX_FILES).superRefine((changes, ctx) => {
  const values = new Set<string>();
  let bytes = 0;
  for (const change of changes) {
    const normalized = change.path.normalize('NFC').toLowerCase();
    if (values.has(normalized)) ctx.addIssue({ code: 'custom', message: 'duplicate path' });
    values.add(normalized);
    if (change.contents !== null) bytes += Buffer.from(change.contents, 'base64').length;
  }
  if (bytes > MAX_CHANGE_BYTES) ctx.addIssue({ code: 'custom', message: 'changes too large' });
});
export type Change = z.infer<typeof changesSchema>[number];

const text = z.string().min(1).max(MAX_TEXT);
export const jobSchema = z.strictObject({
  id: nonce,
  route: z.string().regex(/^[0-9a-f]{64}$/),
  repo: repoName,
  issue: positiveId,
  branch: z.string(),
  base: baseBranch,
  rootSha: sha,
  expected: sha,
  pull: positiveId.nullable(),
  session: sessionId.nullable(),
  worktree: directory.nullable(),
  kind: z.enum(['start', 'answer', 'revise']),
  clean: z.boolean(),
  text,
  dispatchRecorded: z.boolean().optional(),
  knownSession: sessionId.optional(),
  knownWorktree: directory.optional(),
}).refine((j) => j.branch === branchFor(j.issue) && Boolean(j.session) === Boolean(j.worktree)
  && Boolean(j.knownSession) === Boolean(j.knownWorktree)
  && (j.kind !== 'start' || (j.session === null && j.pull === null)));
export type Job = z.infer<typeof jobSchema>;

export const cleanupSchema = z.strictObject({
  id: nonce, creator: nonce, route: jobSchema.shape.route, repo: repoName, issue: positiveId, pull: positiveId,
  rootSha: sha, head: sha, tree: sha, session: sessionId, worktree: directory,
});
export type Cleanup = z.infer<typeof cleanupSchema>;
export const cleanupProtocol = 5;
export const cleanupResultSchema = z.enum(['local-archived', 'local-binding-unavailable', 'session-busy',
  'session-unavailable', 'local-provenance-unavailable', 'local-snapshot-unverified',
  'local-removal-incomplete', 'local-removal-rolled-back']);
export type CleanupResult = z.infer<typeof cleanupResultSchema>;
export const cleanupReportSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('cleanup-claim'), protocol: z.literal(cleanupProtocol), id: nonce, tree: sha }),
  z.strictObject({ kind: z.literal('cleanup-result'), protocol: z.literal(cleanupProtocol), id: nonce, result: cleanupResultSchema }),
]);

// One short plain question only; no arbitrary Markdown, URLs, mentions or raw logs.
export const questionText = z.string().trim().min(8).max(500).refine((s) =>
  s.endsWith('?') && /^[\p{L}\p{M}\p{N} .,?!();'’–-]+$/u.test(s)
  && !/\b(?:https?|www|ghp_|github_pat|sk-|password|api key|bearer|secret)\b/i.test(s));

export const agentBlockCauses = [
  'tests-failed', 'lint-failed', 'typecheck-failed', 'build-failed', 'checks-failed', 'checks-unavailable', 'tool-permission',
] as const;
export const blockedReasons = {
  'base-branch-missing': 'The configured GitHub base branch was not found. Devbot will not fall back to another branch.',
  'base-refresh-failed': 'Devbot could not verify the latest GitHub base as a fast-forward from intake. It did not use a stale or rewritten base. Check the branch and GitHub access before trying again.',
  'worktree-unavailable': 'Devbot could not verify the checkout, remote branch, or worktree. Check the LAN repo mapping, Git access, and worktree ownership.',
  'dispatch-unconfirmed': 'The pending turn could not be safely dispatched. Devbot will not replay it. Inspect OpenChamber before requesting a revision.',
  'host-start-uncertain': 'OpenChamber session creation could not be confirmed. Check that the selected model and primary agent are available in the worktree. Devbot will not substitute a selection or start a duplicate.',
  'needs-local-input': 'OpenChamber is waiting for local input or permission. Review the session in OpenChamber; Devbot will not grant permissions.',
  'session-unavailable': 'The saved OpenChamber session is unavailable. Check it in OpenChamber; Devbot will not replace it.',
  'turn-uncertain': 'The turn timed out or did not return a current, recognized outcome. Review the session in OpenChamber.',
  'host-turn-failed': 'OpenChamber reported that the turn failed. Inspect the session in OpenChamber before trying again.',
  'agent-blocked': 'The coding agent reported a blocker without a recognized cause. Review the session in OpenChamber.',
  'tests-failed': 'Tests failed. Review the reported failures in OpenChamber before requesting a revision.',
  'lint-failed': 'Lint checks failed. Review the findings in OpenChamber before requesting a revision.',
  'typecheck-failed': 'Type checks failed. Review the findings in OpenChamber before requesting a revision.',
  'build-failed': 'The build failed. Review the failure in OpenChamber before requesting a revision.',
  'checks-failed': 'A required repository check failed. Inspect the session in OpenChamber before requesting a revision.',
  'checks-unavailable': 'A required repository check could not run. Check the dependencies and local environment in OpenChamber.',
  'tool-permission': 'The coding agent was blocked by a tool permission. Review it in OpenChamber; Devbot cannot approve it from GitHub.',
  'no-changes': 'No new file changes were found. Nothing was published.',
  'unsafe-changes': 'The changes could not be safely captured. Check for unsupported file paths, modes or sizes, or changes made during capture. Nothing was published.',
  'validation-failed': 'The previous worker’s external validation did not pass. Nothing was published.',
  'stale-pull': 'The saved pull request or branch is missing, closed, or has moved unexpectedly. Devbot will not replace it or close the issue.',
  'publish-failed': 'GitHub publication did not finish.',
} as const;
export type BlockReason = keyof typeof blockedReasons;
export const reportSchema = z.discriminatedUnion('kind', [
  z.strictObject({ id: nonce, kind: z.literal('dispatch') }),
  z.strictObject({ id: nonce, kind: z.literal('bound'), session: sessionId, worktree: directory }),
  z.strictObject({ id: nonce, kind: z.literal('question'), question: questionText }),
  z.strictObject({ id: nonce, kind: z.literal('blocked'), reason: z.enum(Object.keys(blockedReasons) as [BlockReason, ...BlockReason[]]) }),
  z.strictObject({ id: nonce, kind: z.literal('ready'), expected: sha, changes: changesSchema }),
]);
export type Report = z.infer<typeof reportSchema>;

export const boundedText = (value: string) => value.replace(/\0/g, '').trim().slice(0, MAX_TEXT);
