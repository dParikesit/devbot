import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { GitHubApp, GitHubError } from '../src/gateway/github.ts';
import { config, repo } from './fixtures.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const updatedAt = '2026-10-22T12:00:00Z';
const closed = { id: 'CLOSE', __typename: 'ClosedEvent', createdAt: '2026-10-22T11:55:00Z', actor: null, closer: null };
const reopened = { id: 'REOPEN', __typename: 'ReopenedEvent', createdAt: updatedAt };
const snapshot = (nodes: unknown[], endCursor: string | null, totalCount: number, state = 'OPEN', stateReason = 'REOPENED') => ({
  data: { repository: { databaseId: repo.id, issue: { id: 'ISSUE_7', number: 7, state, stateReason, updatedAt,
    timelineItems: { nodes, totalCount, pageInfo: { hasNextPage: endCursor !== null, endCursor } } } } },
});
function fixture(page: (cursor: string | null) => unknown) {
  const cursors: (string | null)[] = [];
  const patches: unknown[] = [];
  let before: object = { number: 7, state: 'open', updated_at: updatedAt, state_reason: 'reopened' };
  let after: object = { number: 7, state: 'closed', state_reason: 'completed' };
  const app = new GitHubApp(config.appId, privateKey, config.botLogin, async (url, init) => {
    if (String(url).endsWith('/access_tokens')) return Response.json({
      token: 'test-only', expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    if (url === 'https://api.github.com/graphql') {
      const { query, variables: { after, ...target } } = JSON.parse(String(init?.body));
      assert.match(query, /timelineItems\(first:100,after:\$after,itemTypes:\[CLOSED_EVENT,REOPENED_EVENT\]\)/);
      assert.match(query, /closer \{ __typename \.\.\. on PullRequest \{ number repository \{ databaseId \}/);
      assert.deepEqual(target, { owner: 'orion', name: 'rocket', issue: 7 });
      cursors.push(after);
      return Response.json(page(after));
    }
    if (String(url).includes('/events?')) return Response.json([{ id: 2, event: 'reopened', created_at: updatedAt }]);
    assert.equal(url, 'https://api.github.com/repos/orion/rocket/issues/7');
    if (init?.method === 'GET') return Response.json(before);
    assert.equal(init?.method, 'PATCH');
    patches.push(JSON.parse(String(init.body)));
    return Response.json(after);
  });
  return { app, cursors, patches, setBefore: (value: object) => { before = value; }, setAfter: (value: object) => { after = value; } };
}

test('issue close history reconciles every page and requires a matching preflight and completed PATCH receipt', async () => {
  const f = fixture((cursor) => cursor ? snapshot([reopened], null, 2) : snapshot([closed], 'next', 2));
  const result = await f.app.issueClosure(repo, 7);
  assert.deepEqual(f.cursors, [null, 'next']);
  assert.equal(result.open, true);
  assert.equal(result.open && result.lastTransition, Date.parse(updatedAt));
  assert.match(result.open ? result.history : '', /^[a-f0-9]{64}$/);
  assert.ok(result.open);
  const close = (current = () => true) => f.app.closeIssue(repo, 7, result, current, () => true);
  f.setBefore({ number: 7, state: 'open', updated_at: '2026-10-22T12:01:00Z', state_reason: 'reopened' });
  await assert.rejects(close(), new GitHubError(409));
  assert.deepEqual(f.patches, []);
  f.setBefore({ number: 7, state: 'open', updated_at: updatedAt, state_reason: 'reopened' });
  let checks = 0;
  assert.equal(await close(() => ++checks === 1), false);
  assert.deepEqual(f.patches, []);
  f.setAfter({ number: 7, state: 'closed', state_reason: 'not_planned' });
  await assert.rejects(close(), new GitHubError(502));
  f.setAfter({ number: 7, state: 'closed', state_reason: 'completed' });
  assert.equal(await close(), true);
  assert.deepEqual(f.patches, Array(2).fill({ state: 'closed', state_reason: 'completed' }));
});

test('partial, contradictory, and changing event history cannot establish safe issue closure', async () => {
  for (const page of [
    () => snapshot([closed], null, 1), // issue says open, most recent transition says closed
    () => snapshot([], null, 0), // issue says reopened, timeline has no evidence
    () => snapshot([closed], null, 2, 'CLOSED', 'COMPLETED'), // missing page
    (cursor: string | null) => cursor ? snapshot([reopened], null, 3) : snapshot([closed], 'next', 2),
    (cursor: string | null) => cursor ? snapshot([closed], null, 2) : snapshot([closed], 'next', 2),
    () => ({ ...snapshot([], null, 0), errors: [{ type: 'FORBIDDEN' }] }),
  ]) {
    const { app, patches } = fixture(page);
    await assert.rejects(app.issueClosure(repo, 7), GitHubError);
    assert.deepEqual(patches, []);
  }
  for (const reason of ['COMPLETED', 'NOT_PLANNED', 'DUPLICATE']) {
    const { app } = fixture(() => snapshot([closed], null, 1, 'CLOSED', reason));
    const issue = await app.issueClosure(repo, 7);
    assert.ok(!issue.open);
    assert.equal(issue.completed, reason === 'COMPLETED');
    assert.equal(issue.event.closer, null);
  }
});

test('issue closure wire keeps the exact PR/repository from the latest closed event', async () => {
  const { app } = fixture(() => snapshot([{ ...closed, actor: { login: 'Maintainer' },
    closer: { __typename: 'PullRequest', number: 100, repository: { databaseId: 45 } },
  }], null, 1, 'CLOSED', 'COMPLETED'));
  const result = await app.issueClosure(repo, 7);
  assert.ok(!result.open);
  assert.deepEqual(result.event.closer, { repoId: 45, pull: 100 });
  assert.equal(result.event.actor, 'maintainer');
});
