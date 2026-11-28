import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { GitHubApp, ProjectStatusError } from '../src/gateway/github.ts';
import { config, repo } from './fixtures.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const options = ['Backlog', 'Ready', 'In progress', 'In review', 'Done'];
const item = (n: number, selected?: number) => ({
  id: `item${n}`, fieldValueByName: selected === undefined ? null : { optionId: `${n}:${selected}` },
  project: { id: `p${n}`, number: n, field: { id: `field${n}`, options: options.map((name, i) => ({ id: `${n}:${i}`, name })) } },
});
const page = (nodes: unknown[], endCursor: string | null = null, state = 'OPEN', stateReason: string | null = null) => ({
  repository: { databaseId: repo.id, issue: { number: 7, state, stateReason,
    projectItems: { nodes, pageInfo: { endCursor, hasNextPage: endCursor !== null } } } },
});
type Update = { itemId: string; fieldId: string; projectId: string; value: { singleSelectOptionId: string } };
const success = ({ itemId }: Update) => ({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: itemId } } } });
function fixture(discover: (after: string | null) => unknown, mutate: (input: Update) => unknown = success) {
  const tokens: unknown[] = [], pages: (string | null)[] = [], writes: Update[] = [], bearers: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init.body));
    if (String(url).endsWith('/installations/123/access_tokens')) {
      tokens.push(body);
      return Response.json({ token: 'installation', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(url, 'https://api.github.com/graphql');
    bearers.push(new Headers(init.headers).get('authorization')!);
    if (body.query.startsWith('query')) {
      const { after, ...identity } = body.variables;
      assert.deepEqual(identity, { owner: 'orion', repo: 'rocket', issue: 7 });
      assert.match(body.query, /issue\(number:\$issue\)/);
      assert.match(body.query, /projectItems\([^)]*after:\$after/);
      assert.match(body.query, /field\(name:"Status"\).*ProjectV2SingleSelectField/);
      pages.push(after);
      return Response.json(discover(after));
    }
    assert.match(body.query, /mutation.*updateProjectV2ItemFieldValue/);
    assert.doesNotMatch(body.query, /addProject|createProject/);
    const input = body.variables.input;
    writes.push(input);
    return Response.json(mutate(input));
  };
  const app = new GitHubApp(config.appId, privateKey, config.botLogin, fetcher, (file) => {
    assert.equal(file, '/run/secrets/project_personal');
    return 'personal\n';
  });
  return { app, tokens, pages, writes, bearers };
}
const current = () => true;

test('Project sync resolves each existing item, Status field and option across pages; already correct items are untouched', async () => {
  let completed = false;
  let index = 0;
  const f = fixture((after) => ({ data: page(after ? [item(3)] : [item(1, index), item(2)], after ? null : 'second',
    completed ? 'CLOSED' : 'OPEN', completed ? 'COMPLETED' : null) }));
  for (const [status, optionIndex] of [['todo', 1], ['inProgress', 2], ['inReview', 3], ['done', 4]] as const) {
    completed = status === 'done';
    index = optionIndex;
    await f.app.setProjectStatus(repo, 7, status, current);
    assert.deepEqual(f.writes.splice(0), [2, 3].map((n) => ({
      projectId: `p${n}`, fieldId: `field${n}`, itemId: `item${n}`, value: { singleSelectOptionId: `${n}:${optionIndex}` },
    })));
    assert.deepEqual(f.pages.splice(0), [null, 'second']);
  }
  assert.deepEqual(f.tokens, [{ repository_ids: [repo.id], permissions: { issues: 'read', organization_projects: 'write' } }]);
  assert.ok(f.bearers.every((b) => b === 'Bearer installation'));
});

test('Project wire updates GitHub’s In Progress option and prefers the exact spelling over variants', async () => {
  const defaultCase = item(1, 1);
  defaultCase.project.field.options[2].name = 'In Progress';
  const exact = item(2, 1);
  exact.project.field.options.unshift({ id: 'variant', name: 'In Progress' });
  const ambiguous = item(3, 1);
  ambiguous.project.field.options[2].name = 'IN PROGRESS';
  ambiguous.project.field.options.push({ id: 'variant', name: 'In Progress' });
  const f = fixture(() => ({ data: page([defaultCase, exact, ambiguous]) }));
  await assert.rejects(f.app.setProjectStatus(repo, 7, 'inProgress', current), /status-option-unavailable \(project #3\)/);
  assert.deepEqual(f.writes, [1, 2].map((n) => ({
    projectId: `p${n}`, fieldId: `field${n}`, itemId: `item${n}`, value: { singleSelectOptionId: `${n}:2` },
  })));
});

test('empty memberships, closed issues, and reopened or not-completed issues on a Done retry cause no Project mutation', async () => {
  for (const [status, data] of [
    ['todo', page([])], ['inReview', page([item(1)], null, 'CLOSED', 'COMPLETED')],
    ['done', page([item(1)])], ['done', page([item(1)], null, 'CLOSED', 'NOT_PLANNED')], ['done', page([item(1)], null, 'CLOSED', 'DUPLICATE')],
  ] as const) {
    const f = fixture(() => ({ data }));
    assert.equal(await f.app.setProjectStatus({ ...repo, projectTokenFile: '/run/secrets/project_personal' }, 7, status, current),
      status === 'todo' ? 'no-visible-items' : 'issue-state-mismatch');
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.tokens, []);
    assert.deepEqual(f.bearers, ['Bearer personal']);
  }
});

test('unapproved Project scope or missing Project secret does not poison the normal App token or native issue status', async () => {
  const scopes: object[] = [];
  const scoped = { ...repo, projectTokenFile: '/run/secrets/project_personal' };
  const app = new GitHubApp(config.appId, privateKey, config.botLogin, async (url, init) => {
    if (String(url).endsWith('/access_tokens')) {
      const { permissions } = JSON.parse(String(init?.body));
      scopes.push(permissions);
      if (permissions.organization_projects) return new Response(null, { status: 422 });
      return Response.json({ token: 'normal', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(url, 'https://api.github.com/repos/orion/rocket/issues/7');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer normal');
    return Response.json({ number: 7, state: 'open', status: { id: 51, name: 'Todo', category: 'planned' } });
  }, () => { throw Error('sensitive path'); });
  await assert.rejects(app.setProjectStatus(repo, 7, 'todo', current), /project-token-unavailable/);
  assert.equal(await app.setIssueStatus(repo, 7, 'todo', current), 'applied');
  await assert.rejects(app.setProjectStatus(scoped, 7, 'todo', current), /project-token-unavailable/);
  assert.equal(await app.setIssueStatus(scoped, 7, 'todo', current), 'applied');
  assert.deepEqual(scopes, [{ issues: 'read', organization_projects: 'write' }, { contents: 'write', issues: 'write', pull_requests: 'write' }]);
});

test('bad Project memberships, configuration, partial reads and rejected mutations do not prevent later Projects from updating', async () => {
  const first = item(1);
  for (const [bad, errors, rejected, reason] of [
    [null, [{ type: 'FORBIDDEN', message: 'private board name' }], false, /project-items-unavailable/],
    [{ ...first, project: { ...first.project, field: {} } }, [], false, /status-field-unavailable \(project #1\)/],
    [{ ...first, project: { ...first.project, field: { id: 'field1', options: [{ id: 'b', name: 'Backlog' }] } } }, [],
      false, /status-option-unavailable \(project #1\)/],
    [first, [], true, /project-update-failed \(project #1\)/],
  ] as const) {
    const f = fixture((after) => after ? { data: page([item(3)]) } : { data: page([bad, item(2)], 'second'), errors },
      (input) => rejected && input.itemId === 'item1' ? { errors: [{ type: 'FORBIDDEN', message: 'private board name' }] } : success(input));
    await assert.rejects(f.app.setProjectStatus(repo, 7, 'todo', current),
      (e) => e instanceof ProjectStatusError && reason.test(e.message) && !e.message.includes('private board'));
    assert.deepEqual(f.writes.map((w) => w.itemId), rejected ? ['item1', 'item2', 'item3'] : ['item2', 'item3']);
  }
});

test('Project writes stop on supersession and require the mapped repository, issue, and a real membership response', async () => {
  let live = true;
  const f = fixture(() => ({ data: page([item(1), item(2)], 'second') }), (input) => {
    live = false;
    return success(input);
  });
  await f.app.setProjectStatus(repo, 7, 'inProgress', () => live);
  assert.deepEqual(f.writes.map((w) => w.itemId), ['item1']);
  assert.deepEqual(f.pages, [null]);
  const { repository } = page([item(1)]);
  for (const response of [{ data: { repository: { ...repository, databaseId: 999 } } },
    { data: { repository: { ...repository, issue: { ...repository.issue, number: 8 } } } },
    { data: { repository: { ...repository, issue: { ...repository.issue, projectItems: null } } } },
    { errors: [{ type: 'FORBIDDEN' }] }]) {
    const bad = fixture(() => response);
    await assert.rejects(bad.app.setProjectStatus(repo, 7, 'todo', current), /project-items-unavailable/);
    assert.deepEqual(bad.writes, []);
  }
});
