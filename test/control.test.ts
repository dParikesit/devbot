import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Job, Report } from '../src/common.ts';
import { digest, selectionOf, workerSnapshot } from '../src/control.ts';
import { parseGatewayToml } from '../src/gateway/config.ts';
import { Engine } from '../src/gateway/engine.ts';
import { gatewayServer } from '../src/gateway/http.ts';
import { Store } from '../src/gateway/store.ts';
import { takeEvent } from '../src/gateway/webhook.ts';
import { turnProtocolHeader } from '../src/turn-protocol.ts';
import { FileJournal, RemoteGateway, Runner, SessionBindings } from '../src/worker/runner.ts';
import { config, configToml, FakeGitHub, initialChanges, repo, rootSha, scope, temp, workerSecret } from './fixtures.ts';

const secondToken = randomBytes(32).toString('base64url');
const two = `${configToml}
[instances.second]
tokenFile = "/run/secrets/instance_second"
model = "second/model"
pollSeconds = 3
[repo.Orion.'Moon.Base']
remote = "Orion/Moon.Base"
local = "/lan/SecretMoon"
instance = "second"
id = 46
installation = 124
label = "devbot"
`;
const both = parseGatewayToml(two, () => secondToken);
const pathTo = {
  config: '/worker/v1/config', next: '/worker/v1/next', report: '/worker/v1/report',
};
const tokenFor = (instance: string) => both.instances.get(instance)!.token;
const revisionFor = (instance: string) => both.instances.get(instance)!.snapshot.revision;

test('TOML loads inline and file token, case-insensitive names, literal dotted repo, and bounded runtime', () => {
  let file;
  const parsed = parseGatewayToml(two, (f) => { file = f; return `${secondToken}\n`; });
  assert.equal(file, '/run/secrets/instance_second');
  assert.equal(parsed.instances.get('second')!.token, secondToken);
  assert.equal(parsed.instances.get('openchamber')!.token, workerSecret);
  assert.equal(parsed.repositories[0].name, 'orion/rocket');
  assert.equal(parsed.repositories[1].name, 'orion/moon.base');
  const runtime = parsed.instances.get('second')!.snapshot;
  assert.equal(runtime.pollSeconds, 3);
  assert.equal(runtime.turnMinutes, 45);
  assert.equal(runtime.agent, undefined);
  assert.equal(runtime.repositories[0].local, '/lan/SecretMoon');
  assert.equal(runtime.repositories[0].worktreeRoot, 'default');
  assert.equal(Object.hasOwn(runtime.repositories[0], 'validator'), false);
  const sample = readFileSync('deploy/gateway.example.toml', 'utf8').replace('REPLACE_WITH_A_GENERATED_32_BYTE_BASE64URL_TOKEN', workerSecret);
  assert.equal(parseGatewayToml(sample).repositories[0].name, 'dparikesit/devbot');
  const installed = parsed.instances.get('openchamber')!.snapshot;
  const withProjectToken = parseGatewayToml(`${configToml}\nprojectTokenFile = "/run/secrets/project_rocket"`);
  assert.equal(withProjectToken.repositories[0].projectTokenFile, '/run/secrets/project_rocket');
  assert.deepEqual(withProjectToken.instances.get('openchamber')!.snapshot, installed, 'Project credentials are gateway-only and do not change routes');
  assert.deepEqual(selectionOf(installed), { model: 'test/model', agent: 'devbot-builder' });
  // Byte-for-byte route compatibility for an explicit devbot-builder installation.
  const mapping = { local: '/lan/rocket', worktreeRoot: 'default', sshIdentity: 'none' };
  assert.equal(installed.repositories[0].route,
    digest([1, 42, 'my-devbot[bot]', 'orion/rocket', 45, 123, 'openchamber', { ...mapping, validator: 'node' }, 'test/model', 'devbot-builder', 45]));
  assert.equal(installed.revision, digest({
    version: 2, instance: 'openchamber', revision: '', model: 'test/model', agent: 'devbot-builder',
    pollSeconds: 5, turnMinutes: 45, repositories: [{ ...mapping, name: 'orion/rocket', route: installed.repositories[0].route }],
  }));
  assert.equal(workerSnapshot.safeParse({ ...installed, version: 1,
    repositories: installed.repositories.map((r) => ({ ...r, validator: 'node' })) }).success, false);
});

test('runtime changes are deliberate; an omitted agent, another agent or another model changes the pinned route', () => {
  const snapshot = (toml: string) => parseGatewayToml(toml).instances.get('openchamber')!.snapshot;
  const defaultAgent = snapshot(configToml.replace('agent = "devbot-builder"\n', ''));
  const primary = snapshot(configToml.replace('devbot-builder', 'Existing.build_2'));
  const model = snapshot(configToml.replace('test/model', 'other-provider/vendor/model:1@date'));
  assert.equal(Object.hasOwn(defaultAgent, 'agent'), false);
  assert.equal(primary.agent, 'Existing.build_2');
  assert.equal(model.model, 'other-provider/vendor/model:1@date');
  for (const changed of [defaultAgent, primary, model]) {
    assert.notEqual(changed.revision, revisionFor('openchamber'));
    assert.notEqual(changed.repositories[0].route, repo.route);
  }
});

test('TOML rejects weak/duplicate secrets, identity mismatch, unsafe mappings and malformed TOML without echoing input', () => {
  const duplicateRepo = `${configToml}\n[repo.orion.rocket]\n${configToml.split('[repo.Orion.Rocket]\n')[1].replace('id = 45', 'id = 47')}`;
  const bad = [
    two.replace('tokenFile = "/run/secrets/instance_second"', `token = "${workerSecret}"`),
    two.replace('tokenFile = "/run/secrets/instance_second"', `token = "${secondToken}"\ntokenFile = "/run/secrets/instance_second"`),
    two.replace('instance_second', 'webhook_secret'),
    `${configToml}\nprojectTokenFile = "/run/secrets/app_private_key"`,
    configToml.replace(workerSecret, 'A'.repeat(43)),
    configToml.replace(workerSecret, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'),
    configToml.replace('id = "openchamber"', 'id = "different"'),
    configToml.replace('instance = "openchamber"', 'instance = "unknown"'),
    configToml.replace('ORION/ROCKET', 'orion/other'),
    configToml.replace('/lan/rocket', '/lan/../other'),
    `${configToml}\nworktreeRoot = "/tmp/elsewhere"`,
    `${configToml}\nsshIdentity = "/home/operator/.ssh/id_rsa"`,
    `${configToml}\nvalidator = ["/bin/sh", "-c", "some command"]`,
    `${configToml}\nvalidator = "node"`,
    ...['/bin/sh', 'build --allow', '../build', 'x;echo', '', 'a'.repeat(129)].map((agent) =>
      configToml.replace('devbot-builder', agent)),
    ...['', 'openchamber/auto', 'missing-provider', 'provider//model', 'provider/a/../b', 'provider/name#variant'].map((model) =>
      configToml.replace('test/model', model)),
    configToml.replace('model = "test/model"\n', ''),
    configToml.replace('model = "test/model"', 'model = "test/model"\nturnMinutes = 999'),
    configToml.replace('model = "test/model"', 'model = "test/model"\npermissions = ["allow"]'),
    two.replace('id = 46', 'id = 45'),
    duplicateRepo,
    `${configToml}\nlabel = "${workerSecret}"`,
  ];
  for (const input of bad) assert.throws(() => parseGatewayToml(input, () => secondToken), {
    message: 'invalid gateway TOML or instance token file',
  });
  assert.throws(() => parseGatewayToml(two, () => workerSecret), { message: 'invalid gateway TOML or instance token file' });
  assert.throws(() => parseGatewayToml(two, () => { throw Error('unredacted token path'); }), {
    message: 'invalid gateway TOML or instance token file',
  });
});

const oldMergeTable = `DROP TABLE merge_checks;
  CREATE TABLE merge_checks (task_key TEXT PRIMARY KEY, head TEXT NOT NULL, due INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX merge_checks_due ON merge_checks(done,due);`;

test('v2 migration preserves native status retries and queues only unfinished transitions for Projects', (t) => {
  const database = path.join(temp('v2-status', t), 'gateway.sqlite');
  let store = new Store(database);
  store.db.exec(`${oldMergeTable} DROP TABLE status_writes; DROP TABLE cleanup_intents;
    CREATE TABLE issue_status (task_key TEXT PRIMARY KEY, generation TEXT, status TEXT, due INTEGER, attempts INTEGER, done INTEGER);
    INSERT INTO issue_status VALUES ('a','turn:todo','todo',100,4,0),('b','turn:review','inReview',50,2,1);
    PRAGMA user_version=2;`);
  store.close();
  store = new Store(database);
  t.after(() => store.close());
  assert.deepEqual(store.db.prepare('SELECT * FROM status_writes ORDER BY task_key,target').all().map((r) => ({ ...r })), [
    { task_key: 'a', target: 'issue', generation: 'turn:todo', status: 'todo', due: 100, attempts: 4, done: 0, request: '' },
    { task_key: 'a', target: 'project', generation: 'turn:todo', status: 'todo', due: 100, attempts: 0, done: 0, request: '' },
    { task_key: 'b', target: 'issue', generation: 'turn:review', status: 'inReview', due: 50, attempts: 2, done: 1, request: '' },
  ]);
});

test('v3 migration retains exhausted Project intents and pending merge verification', (t) => {
  const db = path.join(temp('v3-status', t), 'gateway.sqlite');
  let store = new Store(db);
  store.db.exec(`${oldMergeTable} DROP TABLE cleanup_intents; ALTER TABLE status_writes DROP COLUMN request;
    INSERT INTO status_writes VALUES ('a','issue','turn:review','inReview',42,0,1),
      ('a','project','turn:review','inReview',100,8,1);
    INSERT INTO tasks VALUES ('b','orion/rocket',100,'published',0,0,'{}');
    INSERT INTO merge_checks VALUES ('b','${rootSha}',100,3,1,0),('orphan','${rootSha}',100,3,1,0);
    PRAGMA user_version=3`);
  store.close();
  store = new Store(db);
  t.after(() => store.close());
  assert.equal(store.reapplyProject('a', 'recovery-command', 102), 'inReview');
  assert.deepEqual(store.db.prepare(`SELECT target,request,due,attempts,done FROM status_writes ORDER BY target`).all()
    .map((row) => ({ ...row })), [
    { target: 'issue', request: '', due: 42, attempts: 0, done: 1 },
    { target: 'project', request: 'recovery-command', due: 102, attempts: 0, done: 0 },
  ]);
  assert.deepEqual({ ...store.db.prepare('SELECT * FROM merge_checks').get() },
    { task_key: 'b', pull: 100, head: rootSha, due: 100, attempts: 3, verified: 1, done: 0, prior_head: null,
      close_history: null, recovery: null, merged_at: null, close_sent: 0 });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM merge_checks').get()?.n, 1);
});

test('v4 migration pins a pending merge and removes redundant URLs from queued publication notices', (t) => {
  const db = path.join(temp('v4-lifecycle', t), 'gateway.sqlite');
  let store = new Store(db);
  store.db.exec(`${oldMergeTable}
    INSERT INTO tasks VALUES ('a','orion/rocket',100,'published',0,0,'{"head":"${rootSha}"}');
    INSERT INTO merge_checks VALUES ('a','${rootSha}',100,2,1,0);
    INSERT INTO outbox(id,task_key,content,created,due) VALUES
      ('turn:published','a','Devbot opened a pull request: https://github.com/orion/rocket/pull/100',0,0),
      ('turn:question','a','Question for the user',0,0);
    PRAGMA user_version=4`);
  store.close();
  store = new Store(db);
  t.after(() => store.close());
  assert.deepEqual({ ...store.db.prepare('SELECT pull,prior_head,close_history,recovery,merged_at FROM merge_checks').get() },
    { pull: 100, prior_head: rootSha, close_history: null, recovery: null, merged_at: null });
  const notices = store.db.prepare('SELECT id,content FROM outbox ORDER BY rowid').all();
  assert.doesNotMatch(String(notices[0].content), /https:\/\/github.com/);
  assert.equal(notices[1].content, 'Question for the user');
  assert.deepEqual(store.legacyPullNotices('a'), [{ id: 'turn:published', created: 0 }]);
});

test('v5 migration retains pending merge history without treating it as proof a PATCH was sent', (t) => {
  const db = path.join(temp('v5-lifecycle', t), 'gateway.sqlite');
  let store = new Store(db);
  store.db.exec(`ALTER TABLE merge_checks DROP COLUMN recovery;
    ALTER TABLE merge_checks DROP COLUMN merged_at;
    ALTER TABLE merge_checks DROP COLUMN close_sent;
    INSERT INTO merge_checks(task_key,pull,head,due,attempts,verified,prior_head,close_history)
      VALUES ('a',100,'${rootSha}',100,4,1,'${rootSha}','old-history');
    PRAGMA user_version=5;`);
  store.close();
  store = new Store(db);
  t.after(() => store.close());
  assert.deepEqual({ ...store.db.prepare('SELECT attempts,close_history,close_sent,merged_at FROM merge_checks').get() },
    { attempts: 4, close_history: 'old-history', close_sent: 0, merged_at: null });
});

const signedSecret = 'synthetic-only-webhook-secret';
async function api(t: TestContext, engine: Engine) {
  const server = gatewayServer(engine, signedSecret);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (route: keyof typeof pathTo, instance: string, token: string, data: unknown = {}, revision = '') =>
    fetch(`${at}${pathTo[route]}`, { method: 'POST', body: JSON.stringify(data), headers: {
      authorization: `Bearer ${token}`, ...(instance ? { 'x-devbot-instance': instance } : {}),
      'x-devbot-config': revision, 'content-type': 'application/json',
    } });
  return { at, post };
}
const take = (engine: Engine, number: number, index = 0, text?: string, id = `d-${index}-${number}`) => {
  const r = engine.config.repositories[index];
  const origin = { repository: { full_name: r.name, id: r.id }, installation: { id: r.installation } };
  const sender = { login: 'maintainer', type: 'User' };
  const payload = text ? { ...origin, action: 'created', sender, issue: { number }, comment: { id: 91, user: sender, body: text } }
    : { ...origin, action: 'labeled', sender, label: { name: 'devbot' }, issue: { number, title: 'Start', state: 'open', body: 'Build it.' } };
  const event = takeEvent(text ? 'issue_comment' : 'issues', payload, engine.config, id);
  assert.ok(event);
  assert.equal(engine.store.accept(id, event, Date.now() - 1000), 'accepted');
};

test('every worker route checks ID and token; a valid other instance cannot read, claim, bind, block or publish', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const engine = new Engine(store, both, gh);
  const { post, at } = await api(t, engine);
  for (const route of ['config', 'next', 'report'] as const) {
    for (const [id, token] of [['', workerSecret], ['unknown', workerSecret], ['openchamber', secondToken],
      ['second', workerSecret], ['openchamber', signedSecret]]) {
      const res = await post(route, id, token, {}, revisionFor('openchamber'));
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: 'worker-unauthorized' });
    }
  }
  assert.equal((await fetch(`${at}/worker/next`, { method: 'POST' })).status, 404);
  for (const instance of ['openchamber', 'second']) {
    const res = await post('config', instance, tokenFor(instance));
    assert.equal(res.status, 200);
    const raw = await res.text();
    for (const secret of [workerSecret, secondToken, signedSecret, 'appId', 'installation', 'actors']) assert.ok(!raw.includes(secret));
    const snapshot = JSON.parse(raw);
    assert.equal(snapshot.instance, instance);
    assert.deepEqual(snapshot.repositories.map((r: { name: string }) => r.name),
      [instance === 'openchamber' ? 'orion/rocket' : 'orion/moon.base']);
  }
  const token = (instance: string) => tokenFor(instance);
  const next = async (id: string) => (await (await post('next', id, token(id), {}, revisionFor(id))).json()).job as Job | null;
  take(engine, 7);
  await engine.tick();
  assert.equal((await post('next', 'openchamber', workerSecret, {}, revisionFor('second'))).status, 409);
  assert.equal(store.get('orion/rocket:7')?.stage, 'queued');
  assert.equal(await next('second'), null);
  const first = await next('openchamber');
  assert.equal(first?.repo, 'orion/rocket');
  take(engine, 8, 1);
  await engine.tick();
  const another = await next('second');
  assert.equal(another?.repo, 'orion/moon.base');
  assert.equal((await next('openchamber'))?.id, first!.id);
  const report = async (instance: string, value: Report, status: 'accepted' | 'stale') => {
    const response = await post('report', instance, token(instance), value, revisionFor(instance));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status });
  };
  const reports: Report[] = [
    { id: first!.id, kind: 'dispatch' },
    { id: first!.id, kind: 'bound', session: 'ses_scoped', worktree: '/lan/scoped' },
    { id: first!.id, kind: 'question', question: 'Which seat should the cabin use?' },
  ];
  assert.equal((await post('report', 'openchamber', workerSecret, reports[0], revisionFor('second'))).status, 409);
  assert.equal(store.get('orion/rocket:7')?.dispatchRecorded, undefined);
  for (const value of reports.slice(0, 2)) { await report('second', value, 'stale'); await report('openchamber', value, 'accepted'); }
  await report('second', reports[2], 'stale');
  await report('second', { id: first!.id, kind: 'blocked', reason: 'agent-blocked' }, 'stale');
  await report('second', { id: first!.id, kind: 'ready', expected: first!.expected, changes: initialChanges }, 'stale');
  assert.equal(store.get('orion/rocket:7')?.stage, 'running');
  assert.ok(!gh.writes.includes('commit'));
  await report('openchamber', { id: first!.id, kind: 'ready', expected: first!.expected, changes: initialChanges }, 'accepted');
  await report('openchamber', { id: another!.id, kind: 'dispatch' }, 'stale');
  await report('second', { id: another!.id, kind: 'dispatch' }, 'accepted');
  await report('second', { id: another!.id, kind: 'blocked', reason: 'agent-blocked' }, 'accepted');
  await engine.tick();
  assert.equal(store.get('orion/rocket:7')?.stage, 'published');
  assert.equal(store.get('orion/moon.base:8')?.stage, 'blocked');
});

test('reassignment/removal pauses pinned running and queued intake; restoring routes resumes original session and base', async (t) => {
  const database = path.join(temp('routed-db', t), 'state.sqlite');
  let store = new Store(database);
  t.after(() => store.close());
  const gh = new FakeGitHub();
  let engine = new Engine(store, both, gh);
  take(engine, 7);
  await engine.tick();
  const first = (await engine.next('openchamber'))!;
  assert.equal(engine.report('openchamber', { id: first.id, kind: 'dispatch' }), 'accepted');
  assert.equal(engine.report('openchamber', { id: first.id, kind: 'bound', session: 'ses_original', worktree: '/lan/original' }), 'accepted');
  take(engine, 8);
  const oldRoute = digest([1, 42, 'my-devbot[bot]', 'orion/rocket', 45, 123, 'openchamber',
    { local: '/lan/rocket', worktreeRoot: 'default', sshIdentity: 'none', validator: 'node' }, 'test/model', 'devbot-builder', 45]);
  assert.equal(first.route, oldRoute);
  const legacyLan = temp('legacy-binding', t);
  const bindings = new SessionBindings(legacyLan, scope);
  bindings.record({ ...first, route: oldRoute }, 'ses_original', '/lan/original');
  // Recreate the pre-upgrade SQLite shape while keeping its task, inbox, outbox and delivery rows.
  store.db.exec(`DROP TABLE status_writes; DROP TABLE merge_checks; DROP TABLE cleanup_intents;
    ALTER TABLE outbox DROP COLUMN target; PRAGMA user_version=1`);
  const history = ['tasks', 'inbox', 'outbox', 'deliveries'].map((table) =>
    store.db.prepare(`SELECT ${table === 'outbox' ? 'id,task_key,content,created,due,attempts,done' : '*'} FROM ${table} ORDER BY rowid`).all());
  store.close();
  store = new Store(database);
  assert.equal(store.db.prepare('PRAGMA user_version').get()?.user_version, 8);
  assert.deepEqual(['tasks', 'inbox', 'outbox', 'deliveries'].map((table) =>
    store.db.prepare(`SELECT ${table === 'outbox' ? 'id,task_key,content,created,due,attempts,done' : '*'} FROM ${table} ORDER BY rowid`).all()), history);
  for (const changedRuntime of [two.replace('agent = "devbot-builder"\n', ''), two.replace('test/model', 'test/replacement')]) {
    const changed = new Engine(store, parseGatewayToml(changedRuntime, () => secondToken), gh);
    assert.equal(changed.paused(), true);
    assert.equal(await changed.next('openchamber'), null);
    assert.equal(changed.report('openchamber', { id: first.id, kind: 'ready', expected: first.expected, changes: initialChanges }), 'stale');
    assert.equal(store.get('orion/rocket:7')?.session, 'ses_original');
  }
  const changed = parseGatewayToml(two.replace('instance = "openchamber"', 'instance = "second"'), () => secondToken);
  engine = new Engine(store, changed, gh);
  assert.equal(engine.paused(), true);
  for (const instance of ['openchamber', 'second']) {
    assert.equal(await engine.next(instance), null);
    assert.equal(engine.report(instance, { id: first.id, kind: 'ready', expected: first.expected, changes: initialChanges }), 'stale');
  }
  take(engine, 7, 0, undefined, 'd-relabeled-while-reassigned');
  await engine.tick();
  assert.equal(store.get('orion/rocket:8'), undefined);
  assert.equal(store.get('orion/rocket:7')?.session, 'ses_original');
  assert.equal(await engine.next('second'), null);
  const removed = parseGatewayToml(two.replace(/\[repo.Orion.Rocket\][\s\S]*?(?=\[instances.second\])/, ''), () => secondToken);
  assert.equal(new Engine(store, removed, gh).paused(), true);
  const restored = parseGatewayToml(two.replace('id = 45', 'baseBranch = "staging"\nid = 45'), () => secondToken);
  engine = new Engine(store, restored, gh);
  assert.equal(engine.paused(), false);
  assert.equal((await engine.next('openchamber'))?.knownSession, 'ses_original');
  assert.equal(engine.report('openchamber', { id: first.id, kind: 'question', question: 'Which material should the cabin use?' }), 'accepted');
  take(engine, 7, 0, `@my-devbot answer ${first.id} Use pine.`, 'd-answer');
  await engine.tick(); // old, correctly pinned issue 8 is processed first
  await engine.tick();
  const answer = (await engine.next('openchamber'))!;
  assert.equal(answer.kind, 'answer');
  assert.equal(answer.session, 'ses_original');
  assert.equal(answer.base, 'main');
  assert.equal(answer.route, first.route);
  assert.equal(new SessionBindings(legacyLan, scope).matches(answer, 'ses_original', '/lan/original'), true);
});

test('a removed runtime route cannot publish its pending result or block another instance from publishing', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const ready = async (engine: Engine, instance: string) => {
    const job = (await engine.next(instance))!;
    assert.equal(engine.report(instance, { id: job.id, kind: 'dispatch' }), 'accepted');
    assert.equal(engine.report(instance, { id: job.id, kind: 'bound', session: `ses_${instance}`, worktree: `/lan/${instance}` }), 'accepted');
    assert.equal(engine.report(instance, { id: job.id, kind: 'ready', expected: job.expected, changes: initialChanges }), 'accepted');
  };
  const engine = new Engine(store, both, gh);
  take(engine, 7);
  await engine.tick();
  await ready(engine, 'openchamber');
  const changed = parseGatewayToml(two.replace('/lan/rocket', '/lan/new-rocket'), () => secondToken);
  const during = new Engine(store, changed, gh);
  await during.tick();
  assert.equal(store.get('orion/rocket:7')?.stage, 'publishing');
  assert.ok(!gh.writes.includes('commit'));
  take(during, 8, 1);
  await during.tick();
  await ready(during, 'second');
  await during.tick();
  assert.equal(store.get('orion/moon.base:8')?.stage, 'published');
  assert.equal(store.get('orion/rocket:7')?.stage, 'publishing');
  await engine.tick();
  assert.equal(store.get('orion/rocket:7')?.stage, 'published');
});

test('LAN refresh fails closed on outage/stale snapshot; real scoped routes resume the same locally bound session', async (t) => {
  const dir = temp('remote-lan', t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const engine = new Engine(store, config, gh);
  const { at } = await api(t, engine);
  const bootstrap = { ...scope, token: workerSecret, selection: selectionOf(config.instances.get('openchamber')!.snapshot) };
  const bindings = new SessionBindings(dir, bootstrap);
  let offline = false;
  let calls = 0;
  const legacyFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.delete(turnProtocolHeader);
    return fetch(String(input).replace(scope.gateway, at), { ...init, headers });
  };
  const gateway = new RemoteGateway(bootstrap, bindings, (input, init) => {
    calls++;
    assert.equal(init?.redirect, 'error');
    return offline ? Promise.reject(Error('offline')) : legacyFetch(input, init);
  });
  const worktree = '/lan/worktree';
  let starts = 0;
  let sends = 0;
  let prompt = '';
  const session = 'ses_original';
  const host = {
    async start(input: { prompt: string }) { starts++; prompt = input.prompt; return { sessionId: session, directory: worktree }; },
    async send(id: string, text: string) { assert.equal(id, session); sends++; prompt = text; return { sent: true as const }; },
    async status() { return { status: 'idle' as const }; },
    async lastReply() {
      const turn = /turn ([a-f0-9-]+)/.exec(prompt)![1];
      return { reply: sends ? `DEVBOT_OUTCOME {"turn":"${turn}","state":"ready"}`
        : `DEVBOT_OUTCOME {"turn":"${turn}","state":"question","question":"Which cabin should I use?"}` };
    },
  };
  const work = { async prepare() { return worktree; }, async collectChanges() { return initialChanges; } };
  take(engine, 7);
  await engine.tick();
  const journal = new FileJournal(dir, bootstrap);
  const first = await gateway.refresh();
  await new Runner(journal, gateway, host, work, first).tick();
  const turn = store.get('orion/rocket:7')!;
  assert.equal(turn.stage, 'question');
  assert.equal(turn.session, session);
  take(engine, 7, 0, `@my-devbot answer ${turn.job.id} Use pine.`, 'answer-after-outage');
  await engine.tick();
  offline = true;
  await assert.rejects(gateway.refresh(), /offline/);
  const before = calls;
  await assert.rejects(gateway.next(), /gateway-config-unavailable/);
  assert.equal(calls, before);
  assert.equal(sends, 0);
  assert.equal(store.get('orion/rocket:7')?.stage, 'queued');
  offline = false;
  const current = await gateway.refresh();
  const offered = (await gateway.next())!;
  assert.ok(bindings.matches(offered, session, worktree));
  assert.ok(!bindings.matches(offered, 'ses_other', worktree));
  const changedScope = new SessionBindings(dir, { ...scope, instance: 'other' });
  assert.equal(changedScope.has(offered), true);
  assert.equal(changedScope.matches(offered, session, worktree), false);
  const hostile = new RemoteGateway(bootstrap, bindings, async (input, init) => String(input).endsWith('/next')
    ? Response.json({ job: { ...offered, session: 'ses_unowned' } })
    : legacyFetch(input, init));
  await hostile.refresh();
  await assert.rejects(hostile.next(), /local-session-binding-unavailable/);
  await new Runner(journal, gateway, host, work, current).tick();
  await engine.tick();
  assert.equal(store.get('orion/rocket:7')?.stage, 'published');
  assert.deepEqual([starts, sends], [1, 1]);
});

test('authenticated unapproved runtime cannot poll, even when the gateway leaves the old repo route unchanged', async (t) => {
  const bindings = new SessionBindings(temp('unapproved-runtime', t), scope);
  const original = config.instances.get('openchamber')!.snapshot;
  let snapshot = original;
  let polls = 0;
  const fakeFetch = async (input: string | URL | Request) => {
    if (String(input).endsWith('/config')) return Response.json(snapshot);
    polls++;
    return Response.json({ job: null });
  };
  const bootstrap = { ...scope, token: workerSecret };
  const legacy = new RemoteGateway(bootstrap, bindings, fakeFetch);
  await assert.rejects(legacy.refresh(), /runtime-approval-required/);
  assert.deepEqual(selectionOf(await legacy.preview()), selectionOf(original));
  await assert.rejects(legacy.next(), /gateway-config-unavailable/);
  const accepted = new RemoteGateway({ ...bootstrap, selection: selectionOf(original) }, bindings, fakeFetch);
  await accepted.refresh();
  await accepted.next();
  for (const runtime of [{ ...selectionOf(original), agent: 'build' },
    { ...selectionOf(original), model: 'other/model' }, { model: original.model }]) {
    snapshot = { ...original, agent: undefined, ...runtime, revision: '' };
    snapshot.revision = digest(snapshot);
    await assert.rejects(accepted.refresh(), /runtime-approval-required/);
    await assert.rejects(accepted.next(), /gateway-config-unavailable/);
  }
  snapshot = original;
  await accepted.refresh();
  await accepted.next();
  assert.equal(polls, 2);
});

test('old unowned database/journal fail closed; new active journal carries scope but no token', (t) => {
  const dir = temp('state-schema', t);
  const filename = path.join(dir, 'legacy.sqlite');
  const old = new DatabaseSync(filename);
  old.exec(`CREATE TABLE tasks (key TEXT PRIMARY KEY, repo TEXT NOT NULL, pull INTEGER, stage TEXT NOT NULL,
    due INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL);
    INSERT INTO tasks VALUES ('x','orion/rocket',NULL,'running',0,0,'{}')`);
  old.close();
  assert.throws(() => new Store(filename), /unowned or unsupported state/);
  const journal = new FileJournal(dir, { ...scope, token: workerSecret } as typeof scope);
  const activeFile = path.join(dir, 'active-turn.json');
  writeFileSync(activeFile, '{"mode":"active"}', { mode: 0o600 });
  assert.throws(() => journal.read(), /unreadable/);
  journal.write({
    job: { id: '8fd6de40-4da8-4b2f-8ddb-06a76b104c7e', route: repo.route, repo: repo.name,
      issue: 7, branch: 'devbot/issue-7', base: 'main', rootSha: 'a'.repeat(40), expected: 'a'.repeat(40),
      pull: null, session: null, worktree: null, kind: 'start', clean: true, text: 'fixture' },
    mode: 'new', session: null, worktree: null, bound: false, dispatched: 0,
  });
  assert.ok(journal.read());
  assert.ok(!readFileSync(activeFile, 'utf8').includes(workerSecret));
  assert.throws(() => new FileJournal(dir, { ...scope, instance: 'other' }).read(), /unreadable/);
});
