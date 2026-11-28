import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { GitHubApp, GitHubError } from '../src/gateway/github.ts';
import type { Pull } from '../src/gateway/github.ts';
import { config, repo, rootSha } from './fixtures.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pull: Pull = { number: 103, open: true, merged: false, branch: 'devbot/issue-8', base: 'staging', head: rootSha,
  headRepo: repo.name, baseRepo: repo.name, headRepoId: repo.id, baseRepoId: repo.id, author: config.botLogin, body: 'kept' };
const issue = (ids: string[]) => ({ id: 'ISSUE_8', number: 8, repository: { databaseId: repo.id },
  closedByPullRequestsReferences: { nodes: ids.map((id) => ({ id })), pageInfo: { hasNextPage: false } } });
const pr = { id: 'PR_103', number: 103, state: 'OPEN', headRefOid: pull.head, baseRefName: pull.base };
const repository = (ids: string[]) => ({ databaseId: repo.id, issue: issue(ids), pullRequest: pr });
function wire(read: () => object, add: () => object) {
  const writes: unknown[] = [];
  const app = new GitHubApp(config.appId, privateKey, config.botLogin, async (url, init) => {
    const { query, variables, ...body } = JSON.parse(String(init?.body));
    if (String(url).endsWith('/installations/123/access_tokens')) {
      assert.deepEqual(body, { repository_ids: [repo.id], permissions: { contents: 'write', issues: 'write', pull_requests: 'write' } });
      return Response.json({ token: 'repo-only', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(url, 'https://api.github.com/graphql');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer repo-only');
    assert.match(query, /closedByPullRequestsReferences\(first:100,includeClosedPrs:true\)/);
    if (query.startsWith('query')) {
      assert.match(query, /issue\(number:\$issue\)/);
      assert.match(query, /pullRequest\(number:\$pull\)/);
      assert.deepEqual(variables, { owner: 'orion', name: 'rocket', issue: 8, pull: 103 });
      return Response.json(read());
    }
    assert.match(query, /^mutation\(\$input:AddCloseIssueReferencesInput!\).*addCloseIssueReferences\(input:\$input\)/);
    writes.push(variables);
    return Response.json(add());
  });
  const ensure = (current = () => true, candidate = pull) =>
    app.ensureDevelopmentLink({ ...repo, projectTokenFile: '/unused' }, 8, candidate, current);
  return { writes, ensure };
}

test('Development wire adds only the exact node pair, verifies the edge, and reconciles an ambiguous write', async () => {
  const edges = ['OTHER_PR'];
  const f = wire(() => ({ data: { repository: repository(edges) } }), () => {
    edges.push(pr.id);
    // The server applied the write but returned no evidence of the requested edge.
    return { data: { addCloseIssueReferences: { issue: issue(['OTHER_PR']) } } };
  });
  await assert.rejects(f.ensure(), (e) => e instanceof GitHubError && e.status === 502);
  await f.ensure();
  assert.deepEqual(f.writes, [{ input: { issueId: 'ISSUE_8', pullRequestIds: ['PR_103'] } }]);
  assert.deepEqual(edges, ['OTHER_PR', 'PR_103']);
  const normal = wire(() => ({ data: { repository: repository([]) } }),
    () => ({ data: { addCloseIssueReferences: { issue: issue([pr.id]) } } }));
  await normal.ensure(() => false);
  assert.deepEqual(normal.writes, []);
  await normal.ensure();
  assert.deepEqual(normal.writes, f.writes);
});

test('Development wire makes no mutation on partial, mismatched or incomplete discovery', async () => {
  const r = repository([]);
  for (const response of [
    { data: { repository: r }, errors: [{ type: 'FORBIDDEN' }] },
    ...[{ ...r, databaseId: 99 }, { ...r, issue: { ...r.issue, number: 7 } },
      { ...r, issue: { ...r.issue, repository: { databaseId: 99 } } },
      { ...r, issue: { ...r.issue, closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: true } } } },
      ...[{ number: 99 }, { state: 'MERGED' }, { baseRefName: 'main' }, { headRefOid: 'other' }].map((wrong) =>
        ({ ...r, pullRequest: { ...pr, ...wrong } }))].map((repository) => ({ data: { repository } })),
  ]) {
    const f = wire(() => response, () => ({}));
    await assert.rejects(f.ensure(), (e) => e instanceof GitHubError && [403, 409, 502].includes(e.status));
    assert.deepEqual(f.writes, []);
  }
});

test('Development wire verifies an existing edge after close, without trying to link a closed PR', async () => {
  for (const state of ['CLOSED', 'MERGED']) {
    for (const edges of [[pr.id], []]) {
      const f = wire(() => ({ data: { repository: { ...repository(edges), pullRequest: { ...pr, state } } } }), () => ({}));
      assert.equal(await f.ensure(() => true, { ...pull, open: false, merged: state === 'MERGED' }),
        edges.length ? 'linked' : 'closed-unlinked');
      assert.deepEqual(f.writes, []);
    }
  }
});

test('fallback comment preflight requires a bot-authored legacy URL for this PR and rechecks cancellation before POST', async () => {
  const url = 'https://github.com/orion/rocket/pull/103', old = '<!-- devbot:turn:published -->';
  const fallback = '<!-- devbot:development-fallback -->';
  for (const condition of ['exact bot', 'human copy', 'wrong URL', 'canceled']) {
    let current = true, posts = 0;
    const app = new GitHubApp(config.appId, privateKey, config.botLogin, async (input, init) => {
      if (String(input).endsWith('/access_tokens')) return Response.json({
        token: 'fixture', expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      if (init?.method === 'GET') {
        if (condition === 'canceled') { current = false; return Response.json([]); }
        return Response.json([{
          body: `Devbot opened a pull request: ${condition === 'wrong URL' ? `${url}0` : url}\n\n${old}`,
          user: { login: condition === 'human copy' ? 'maintainer' : config.botLogin },
        }]);
      }
      assert.equal(init?.method, 'POST');
      assert.equal(input, 'https://api.github.com/repos/orion/rocket/issues/8/comments');
      posts++;
      return Response.json({});
    });
    await app.comment(repo, 8, fallback, url, Date.now(), { current: () => current, legacy: { url, markers: [old] } });
    assert.equal(posts, Number(condition === 'human copy' || condition === 'wrong URL'), condition);
  }
});
