import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readSessionEventRequest } from '@openchamber/sdk';
import {
  approvalAnswerSchema, approvalMatchesPolicy, approvalOfferSchema, approvalRef, currentApproval, localPermissionRequest,
  newApprovalRef, resolveApprovalPolicy,
} from '../src/approval.ts';
import {
  approvalCommentUnedited, currentApprovalComment, hasApprovalRepoAccess, readApprovalCommand, readBackApprovalComment,
  readVerifiedApprovalComment,
} from '../src/approval-github.ts';

const ref = 'abcdefghIJKLMNOP0123456789_-abcd';
const route = 'a'.repeat(64);
const generation = '766062f4-7539-4b67-806b-ec785e6fa484';
const config = {
  appId: 99, botLogin: 'Dev-Bot[bot]', repo: 'Orion/Rocket', repoId: 45, installation: 123,
  route, instance: 'openchamber', repoEnabled: true, instanceEnabled: true, operatorIds: [303, 202], generation,
};
const policy = resolveApprovalPolicy(config)!;
const author = { id: 202, login: 'maintainer', type: 'User' };
const createdAt = '2026-06-01T10:00:00Z';
const original = {
  action: 'created', repository: { id: 45, full_name: 'Orion/Rocket' }, installation: { id: 123 },
  issue: { id: 2097, node_id: 'I_kw_issue', number: 19 }, sender: author,
  comment: {
    id: 30_000_000_120, node_id: 'IC_kw_approval', issue_url: 'https://api.github.com/repos/Orion/Rocket/issues/19',
    user: author, body: `@dev-bot approve ${ref}`, created_at: createdAt, updated_at: createdAt,
    performed_via_github_app: null,
  },
};
const comment = readVerifiedApprovalComment('issue_comment', original, policy)!;
const node = {
  __typename: 'IssueComment', id: original.comment.node_id, body: original.comment.body,
  lastEditedAt: null, includesCreatedEdit: false,
  issue: { id: original.issue.node_id, number: 19, state: 'OPEN', repository: { nameWithOwner: 'Orion/Rocket' } },
};
const binding = {
  repo: 'orion/rocket', instance: 'openchamber', route, id: 'b067b67d-8b42-4e40-a5af-e17de208df62',
  issue: 19, session: 'ses_one', policyRevision: policy.revision, policyGeneration: generation,
};
const offer = approvalOfferSchema.parse({ ...binding, ref, expiresAt: 15_000 });
const active = { ...offer, issueId: 2097 };

test('the gateway policy requires both opt-ins and a dedicated list of unique stable IDs', () => {
  for (const fields of [
    { repoEnabled: undefined }, { repoEnabled: false }, { instanceEnabled: undefined }, { instanceEnabled: 'true' },
    { operatorIds: undefined }, { operatorIds: [] }, { operatorIds: [202, 202] }, { operatorIds: ['202'] },
    { operatorIds: ['maintainer'] }, { operatorIds: [Number.MAX_SAFE_INTEGER + 1] }, { operatorIds: [0] }, { generation: undefined },
  ]) assert.equal(resolveApprovalPolicy({ ...config, ...fields }), null);
  assert.deepEqual(policy.operatorIds, [202, 303]);
  assert.deepEqual(config.operatorIds, [303, 202]);
  assert.equal(resolveApprovalPolicy({ ...config, operatorIds: [202, 303], repo: 'orion/rocket' })?.revision, policy.revision);
  for (const fields of [
    { operatorIds: [202, 404] }, { repo: 'orion/saturn' }, { instance: 'other' }, { route: 'b'.repeat(64) },
    { appId: 100 }, { botLogin: 'other[bot]' }, { repoId: 46 }, { installation: 124 },
  ]) assert.notEqual(resolveApprovalPolicy({ ...config, ...fields })?.revision, policy.revision);
});

test('a command is the entire original comment, using the configured mention and exact reference', () => {
  assert.deepEqual(readApprovalCommand(`@DeV-BoT approve ${ref}`, config.botLogin), { ref, decision: 'allow' });
  assert.deepEqual(readApprovalCommand(`@dev-bot[bot] deny ${ref}`, config.botLogin), { ref, decision: 'deny' });
  for (const body of [
    `@other approve ${ref}`, `@dev-bot always ${ref}`, `@dev-bot APPROVE ${ref}`, `@dev-bot approve ${ref.slice(1)}`,
    `@dev-bot approve ${ref}=`, `@dev-bot  approve ${ref}`, `@dev-bot\tapprove ${ref}`, ` @dev-bot approve ${ref}`,
    `@dev-bot approve ${ref} `, `@dev-bot approve ${ref}\n`, `@dev-bot approve ${ref} #19`, `@dev-bot approve ${ref}\0`,
    `\uFEFF@dev-bot approve ${ref}`, `> @dev-bot approve ${ref}`, '```text\n' + original.comment.body + '\n```',
    `@dev-bot approve ${ref}\n@dev-bot deny ${ref}`, `@dev-bot approve ${ref.replace('a', 'ā')}`,
  ]) assert.equal(readApprovalCommand(body, config.botLogin), null, JSON.stringify(body));
  assert.equal(readApprovalCommand(original.comment.body, 'dev-bot'), null);
  const refs = [newApprovalRef(), newApprovalRef()];
  assert.ok(refs.every((candidate) => approvalRef.safeParse(candidate).success));
  assert.notEqual(refs[0], refs[1]);
});

test('verified webhook parsing is restricted to original issue comments by matching, authorized human IDs', () => {
  assert.deepEqual(comment, {
    decision: 'allow', ref, repo: 'orion/rocket', policyRevision: policy.revision, policyGeneration: generation,
    issue: 19, issueId: 2097,
    issueNodeId: 'I_kw_issue', commentId: original.comment.id, nodeId: 'IC_kw_approval',
    authorId: 202, body: original.comment.body, createdAt,
  });
  assert.ok(readVerifiedApprovalComment('issue_comment', { ...original, sender: { ...author, login: 'renamed' } }, policy));
  assert.equal(readVerifiedApprovalComment('pull_request_review_comment', original, policy), null);
  for (const fields of [
    { action: 'edited' }, { action: 'deleted' }, { repository: { ...original.repository, id: 46 } },
    { repository: { ...original.repository, full_name: 'orion/saturn' } }, { installation: { id: 124 } },
    { issue: { ...original.issue, pull_request: {} } }, { issue: { ...original.issue, id: '2097' } },
    { issue: { ...original.issue, number: 20 } }, { sender: { ...author, type: 'Bot' } }, { sender: { ...author, id: 303 } },
    { sender: { ...author, id: 404 }, comment: { ...original.comment, user: { ...author, id: 404 } } },
    { comment: { ...original.comment, id: Number.MAX_SAFE_INTEGER + 1 } },
    { comment: { ...original.comment, user: { ...author, type: 'Bot' } } },
    { comment: { ...original.comment, performed_via_github_app: undefined } },
    { comment: { ...original.comment, performed_via_github_app: { id: 99 } } },
    { comment: { ...original.comment, updated_at: '2026-06-01T10:00:01Z' } },
    { comment: { ...original.comment, created_at: 'invalid', updated_at: 'invalid' } },
    { comment: { ...original.comment, body: `${original.comment.body} trailing payload` } },
  ]) assert.equal(readVerifiedApprovalComment('issue_comment', { ...original, ...fields }, policy), null);
  const { performed_via_github_app, ...missingApp } = original.comment;
  assert.equal(readVerifiedApprovalComment('issue_comment', { ...original, comment: missingApp }, policy), null);
  assert.equal(readBackApprovalComment(comment, missingApp), 'maintainer');
});

test('REST read-back requires the exact comment, issue URL, author ID, raw command and creation timestamp', () => {
  assert.equal(readBackApprovalComment(comment, original.comment), 'maintainer');
  assert.equal(readBackApprovalComment(comment, { ...original.comment, user: { ...author, login: 'renamed' } }), 'renamed');
  assert.equal(readBackApprovalComment(comment, null), null);
  for (const fields of [
    { id: 1 }, { node_id: 'IC_other' }, { user: { ...author, id: 303 } }, { user: { ...author, type: 'Bot' } },
    { issue_url: 'https://api.github.com/repos/Orion/Rocket/issues/20' },
    { issue_url: 'https://api.github.com/repos/Orion/Saturn/issues/19' },
    { issue_url: 'https://api.github.com.evil.test/repos/Orion/Rocket/issues/19' },
    { issue_url: 'https://api.github.com/repos/Orion/Rocket/issues/19?extra' },
    { body: `@DEV-BOT approve ${ref}` }, { body: `@dev-bot deny ${ref}` },
    { performed_via_github_app: { id: 99 } },
    { updated_at: '2026-06-01T10:00:01Z' }, { updated_at: undefined },
    { created_at: '2026-06-01T10:00:01Z', updated_at: '2026-06-01T10:00:01Z' },
  ]) assert.equal(readBackApprovalComment(comment, { ...original.comment, ...fields }), null);
});

test('GraphQL edit evidence is required even when REST creation and update timestamps are equal', () => {
  assert.equal(approvalCommentUnedited(comment, node), true);
  assert.equal(approvalCommentUnedited(comment, null), false);
  for (const fields of [
    { lastEditedAt: createdAt }, { lastEditedAt: undefined }, { includesCreatedEdit: true }, { includesCreatedEdit: undefined },
    { id: 'IC_other' }, { __typename: 'PullRequestReviewComment' }, { body: `@dev-bot deny ${ref}` },
    { issue: { ...node.issue, id: 'I_other' } }, { issue: { ...node.issue, number: 20 } }, { issue: { ...node.issue, state: 'CLOSED' } },
    { issue: { ...node.issue, repository: { nameWithOwner: 'Orion/Saturn' } } },
  ]) assert.equal(approvalCommentUnedited(comment, { ...node, ...fields }), false);
});

test('the fresh repository access response must attest the approved numeric user, not just a matching login', () => {
  assert.equal(hasApprovalRepoAccess(comment, { permission: 'read', user: author }), true);
  assert.equal(hasApprovalRepoAccess(comment, { permission: 'write', user: { ...author, login: 'new-login' } }), true);
  for (const response of [
    null, { permission: 'none', role_name: 'admin', user: author }, { permission: 'admin' },
    { permission: 'admin', user: { ...author, id: 404 } }, { permission: 'admin', user: { ...author, type: 'Bot' } },
    { permission: 'admin', user: { ...author, id: '202' } }, { permission: 'custom', user: author },
  ]) assert.equal(hasApprovalRepoAccess(comment, response), false);
});

test('an active offer requires the exact run, issue, route, instance, session, policy and reference before expiry', () => {
  assert.equal(approvalMatchesPolicy(binding, policy), true);
  assert.equal(currentApprovalComment(comment, active, binding, policy, 14_999), true);
  assert.equal(currentApprovalComment(comment, null, binding, policy, 14_999), false);
  assert.equal(currentApprovalComment(comment, active, binding, policy, 15_000), false);
  assert.equal(currentApprovalComment(comment, { ...active, expiresAt: Infinity }, binding, policy, 14_999), false);
  assert.equal(currentApprovalComment(comment, active, binding, policy, NaN), false);
  assert.equal(currentApprovalComment(comment, { ...active, issueId: 2098 }, binding, policy, 14_999), false);
  for (const fields of [
    { repo: 'orion/saturn' }, { instance: 'other' }, { route: 'b'.repeat(64) },
    { id: '453d112c-a3d8-4913-b824-a3d9bc2299dc' }, { issue: 20 }, { session: 'ses_two' }, { policyRevision: 'b'.repeat(64) },
  ]) assert.equal(currentApprovalComment(comment, active, { ...binding, ...fields }, policy, 14_999), false);
  for (const fields of [
    { repo: 'orion/saturn' }, { issue: 20 }, { issueId: 2098 }, { policyRevision: 'b'.repeat(64) },
    { ref: ref.toLowerCase() }, { authorId: 404 },
  ]) assert.equal(currentApprovalComment({ ...comment, ...fields }, active, binding, policy, 14_999), false);
  const newPolicy = resolveApprovalPolicy({ ...config, operatorIds: [202] })!;
  assert.equal(currentApprovalComment(comment, active, binding, newPolicy, 14_999), false);
  assert.equal(currentApproval(offer, binding, ref, 14_999), true);
});

test('re-enabling identical policy with a new generation rejects the earlier reference and staged comment', () => {
  const generation = 'b4981912-db89-45ce-95e3-b086f816da57';
  const enabledAgain = resolveApprovalPolicy({ ...config, generation })!;
  assert.equal(enabledAgain.revision, policy.revision);
  assert.notEqual(enabledAgain.generation, policy.generation);
  const current = { ...binding, policyGeneration: generation };
  assert.equal(currentApprovalComment(comment, active, current, enabledAgain, 14_999), false);
  assert.equal(currentApproval(active, current, ref, 14_999), false);
  const restaged = readVerifiedApprovalComment('issue_comment', original, enabledAgain)!;
  assert.equal(currentApprovalComment(restaged, active, current, enabledAgain, 14_999), false);
});

test('gateway/LAN approval offers and answers reject private request IDs, details, and persistent grants', () => {
  assert.ok(approvalAnswerSchema.safeParse({ ...offer, decision: 'allow' }).success);
  assert.ok(approvalAnswerSchema.safeParse({ ...offer, decision: 'deny' }).success);
  for (const fields of [
    { decision: 'always' }, { decision: 'approve' }, { message: 'raw details' }, { requestId: 'perm_lan_only' },
    { worktree: '/lan/rocket' }, { command: 'raw tool arguments' },
  ]) assert.equal(approvalAnswerSchema.safeParse({ ...offer, decision: 'allow', ...fields }).success, false);
  assert.equal(approvalOfferSchema.safeParse({ ...offer, requestId: 'perm_lan_only' }).success, false);
});

test('only a matching live permission callback with local opt-in and answer grant yields a private request', () => {
  const event = {
    id: 'evt_1', type: 'permission-asked', at: 11_000, session: { id: 'ses_one', parentId: null },
    project: { directory: '/lan/rocket' }, linked: [], permission: { requestId: 'perm_lan_only' },
  };
  const callback = (fields: Record<string, unknown> = {}) => readSessionEventRequest(JSON.stringify({
    v: 1, requestId: 'delivery_id', event: { ...event, ...fields },
    // This can contain arbitrary tool arguments or secrets; it is not read or returned.
    content: fields.type === undefined
      ? { type: 'permission-asked', sessionTitle: 'Example', action: 'tool', resources: ['private'], message: 'private' }
      : undefined,
  }))!;
  const turn = { optedIn: true, sessionAnswersGranted: true, session: 'ses_one', worktree: '/lan/rocket', dispatchedAt: 10_000 };
  assert.deepEqual(localPermissionRequest(callback(), turn, 11_100), { eventId: 'evt_1', requestId: 'perm_lan_only' });
  for (const fields of [
    { optedIn: undefined }, { optedIn: false }, { sessionAnswersGranted: undefined }, { sessionAnswersGranted: false },
    { session: null }, { session: 'ses_two' }, { worktree: '/lan/other' }, { dispatchedAt: 11_001 },
  ]) assert.equal(localPermissionRequest(callback(), { ...turn, ...fields }, 11_100), null);
  for (const fields of [
    { at: 11_101 }, { at: 9_999 }, { permission: undefined }, { session: { id: 'ses_one', parentId: 'ses_parent' } },
    { permission: { requestId: ' perm_lan_only' } }, { permission: { requestId: 'p'.repeat(257) } },
    { project: { directory: null } }, { type: 'turn-finished' },
    { type: 'question-asked', question: { id: 'question-id', kind: 'form' } },
    { question: { id: 'question-id', kind: 'page' } },
  ]) assert.equal(localPermissionRequest(callback(fields), turn, 11_100), null);
});
