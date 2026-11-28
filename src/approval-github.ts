import { z } from 'zod';
import { login, positiveId, repoName } from './common.ts';
import { approvalBotLogin, approvalMatchesPolicy, approvalRef, currentApproval } from './approval.ts';
import type { ApprovalBinding, ApprovalOffer, ApprovalPolicy } from './approval.ts';

const maxCommandLength = 86; // @ + 39-char slug + [bot] + two spaces + approve + 32-char ref

export function readApprovalCommand(body: string, botLogin: string) {
  const bot = approvalBotLogin.safeParse(botLogin);
  if (!bot.success || body.length > maxCommandLength) return null;
  const match = /^@([a-z0-9][a-z0-9-]{0,38})(?:\[bot\])? (approve|deny) (\S+)$/i.exec(body);
  if (!match || match[1].toLowerCase() !== bot.data.slice(0, -5)
    || (match[2] !== 'approve' && match[2] !== 'deny') || !approvalRef.safeParse(match[3]).success) return null;
  return { ref: match[3], decision: match[2] === 'approve' ? 'allow' as const : 'deny' as const };
}

const human = z.object({ id: positiveId, login, type: z.literal('User') });
const nodeId = z.string().min(1).max(256).regex(/^[A-Za-z0-9_+/=-]+$/);
export const approvalIssueIdentity = z.object({ id: positiveId, node_id: nodeId });
export type ApprovalIssueIdentity = z.infer<typeof approvalIssueIdentity>;
const commentSchema = z.object({
  id: positiveId, node_id: nodeId, issue_url: z.string().max(256),
  body: z.string().max(maxCommandLength), user: human,
  created_at: z.iso.datetime(), updated_at: z.iso.datetime(),
  performed_via_github_app: z.null().optional(),
});
const createdComment = z.object({
  action: z.literal('created'),
  repository: z.object({ id: positiveId, full_name: repoName }),
  installation: z.object({ id: positiveId }),
  issue: approvalIssueIdentity.extend({ number: positiveId, pull_request: z.never().optional() }),
  sender: human,
  comment: commentSchema.extend({ performed_via_github_app: z.null() }),
});

function commentIssueMatches(url: string, repo: string, issue: number) {
  const match = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/issues\/([1-9][0-9]*)$/.exec(url);
  return !!match && repoName.safeParse(match[1]).data === repo && match[2] === String(issue);
}

// The HTTP handler must verify the original bytes with verifyWebhook before calling this parser.
export function readVerifiedApprovalComment(event: string | undefined, payload: unknown, policy: ApprovalPolicy) {
  if (event !== 'issue_comment') return null;
  const parsed = createdComment.safeParse(payload);
  if (!parsed.success) return null;
  const { repository, installation, issue, sender, comment } = parsed.data;
  if (repository.full_name !== policy.repo || repository.id !== policy.repoId || installation.id !== policy.installation
    || sender.id !== comment.user.id || !policy.operatorIds.includes(comment.user.id)
    || comment.created_at !== comment.updated_at || !commentIssueMatches(comment.issue_url, policy.repo, issue.number)) return null;
  const command = readApprovalCommand(comment.body, policy.botLogin);
  if (!command) return null;
  return {
    ...command, repo: policy.repo, policyRevision: policy.revision, policyGeneration: policy.generation,
    issue: issue.number, issueId: issue.id, issueNodeId: issue.node_id,
    commentId: comment.id, nodeId: comment.node_id, authorId: comment.user.id, body: comment.body,
    createdAt: comment.created_at,
  };
}
export type ApprovalComment = NonNullable<ReturnType<typeof readVerifiedApprovalComment>>;

// GET /repos/{owner}/{repo}/issues/comments/{comment_id}, with the exact repository's installation token.
// Return the current login for the permission lookup; authorization always uses the numeric ID.
export function readBackApprovalComment(original: ApprovalComment, response: unknown): string | null {
  const parsed = commentSchema.safeParse(response);
  if (!parsed.success) return null;
  const comment = parsed.data;
  if (comment.id !== original.commentId || comment.node_id !== original.nodeId || comment.user.id !== original.authorId
    || comment.body !== original.body || comment.created_at !== original.createdAt || comment.updated_at !== original.createdAt
    || !commentIssueMatches(comment.issue_url, original.repo, original.issue)) return null;
  return comment.user.login;
}

// Also read the IssueComment node with the same scoped token and global ID format as the REST reads.
// REST timestamps alone miss edits within the creation second, including an edit followed by a revert.
const uneditedComment = z.object({
  __typename: z.literal('IssueComment'), id: nodeId, body: z.string().max(maxCommandLength),
  lastEditedAt: z.null(), includesCreatedEdit: z.literal(false),
  issue: z.object({ id: nodeId, number: positiveId, state: z.literal('OPEN'), repository: z.object({ nameWithOwner: repoName }) }),
});
export function approvalCommentUnedited(original: ApprovalComment, node: unknown) {
  const parsed = uneditedComment.safeParse(node);
  if (!parsed.success) return false;
  const comment = parsed.data;
  return comment.id === original.nodeId && comment.body === original.body && comment.issue.id === original.issueNodeId
    && comment.issue.number === original.issue && comment.issue.repository.nameWithOwner === original.repo;
}

const collaboratorPermission = z.object({
  permission: z.enum(['read', 'triage', 'write', 'maintain', 'admin']),
  user: human,
});
// GET /repos/{owner}/{repo}/collaborators/{login}/permission, freshly scoped to the same repo.
export function hasApprovalRepoAccess(original: ApprovalComment, response: unknown) {
  const parsed = collaboratorPermission.safeParse(response);
  return parsed.success && parsed.data.user.id === original.authorId;
}

// Perform together with the active-record/consumption check after GitHub read-back and access verification.
export function currentApprovalComment(
  comment: ApprovalComment, active: (ApprovalOffer & { issueId: number }) | null,
  current: ApprovalBinding, policy: ApprovalPolicy, now: number,
) {
  return active !== null && approvalMatchesPolicy(current, policy)
    && comment.repo === current.repo && comment.policyRevision === policy.revision && comment.policyGeneration === policy.generation
    && policy.operatorIds.includes(comment.authorId)
    && comment.issue === current.issue && comment.issueId === active.issueId && currentApproval(active, current, comment.ref, now);
}
