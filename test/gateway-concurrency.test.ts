import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { cleanupProtocol, jobSchema } from '../src/common.ts';
import type { Report } from '../src/common.ts';
import { selectionOf } from '../src/control.ts';
import { parseGatewayToml } from '../src/gateway/config.ts';
import { Engine } from '../src/gateway/engine.ts';
import { gatewayServer } from '../src/gateway/http.ts';
import { Store } from '../src/gateway/store.ts';
import { takeEvent } from '../src/gateway/webhook.ts';
import {
  maxTurnInventory, maxTurnPollBytes, turnNext, turnOffersSchema, turnProtocol, turnProtocolHeader, turnReport, turnReportStatus,
} from '../src/turn-protocol.ts';
import { ConcurrentWorker } from '../src/worker/concurrent.ts';
import { newTurn, TurnJournals } from '../src/worker/journal.ts';
import { RemoteGateway, SessionBindings } from '../src/worker/runner.ts';
import { FakeGitHub, initialChanges, temp } from './fixtures.ts';

const token = randomBytes(32).toString('base64url');
const otherToken = randomBytes(32).toString('base64url');
const rocket = 'orion/rocket';
const hangar = 'orion/hangar';

function settings({ workerMax, repoMax, rocketWorker = 'lan', rocketPath = '/lan/rocket', rocketName = rocket }: {
  workerMax?: number; repoMax?: number; rocketWorker?: string; rocketPath?: string; rocketName?: string;
} = {}) {
  return parseGatewayToml(`
appId = 42
botLogin = "my-devbot[bot]"
[instances.lan]
token = "${token}"
model = "test/model"
${workerMax === undefined ? '' : `maxConcurrentTurns = ${workerMax}`}
[instances.other]
token = "${otherToken}"
model = "other/model"
[repo.${rocketName.replace('/', '.')}]
remote = "${rocketName}"
id = 45
installation = 123
instance = "${rocketWorker}"
local = "${rocketPath}"
label = "devbot"
${repoMax === undefined ? '' : `maxConcurrentTurns = ${repoMax}`}
[repo.orion.hangar]
remote = "${hangar}"
id = 46
installation = 123
instance = "lan"
local = "/lan/hangar"
label = "devbot"
`);
}

type RequestOptions = { instance?: string; legacy?: boolean; headers?: Record<string, string> };

function fixture(t: TestContext, database = ':memory:') {
  const gh = new FakeGitHub();
  let now = Date.now() + 10_000;
  const start = async (config = settings()) => {
    const store = new Store(database);
    const engine = new Engine(store, config, gh, () => now, () => {});
    const server = gatewayServer(engine, 'synthetic-webhook-secret');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    };
    t.after(close);
    const request = (endpoint: string, value: unknown = {}, { instance = 'lan', legacy, headers }: RequestOptions = {}) => {
      const identity = config.instances.get(instance)!;
      return fetch(`${origin}/worker/v1/${endpoint}`, { method: 'POST', body: JSON.stringify(value), headers: {
        authorization: `Bearer ${identity.token}`, 'x-devbot-instance': instance, 'x-devbot-config': identity.snapshot.revision,
        ...(legacy ? {} : { [turnProtocolHeader]: turnProtocol }), ...headers,
      } });
    };
    const poll = async (owned: string[] = [], instance = 'lan') => {
      const response = await request(turnNext, { owned, cleanup: cleanupProtocol }, { instance });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get(turnProtocolHeader), turnProtocol);
      return turnOffersSchema.parse(await response.json());
    };
    const report = async (value: Report | { kind: 'cleanup-claim' | 'cleanup-result'; id: string; protocol: number;
      tree?: string; result?: string }, instance = 'lan') => {
      const response = await request(turnReport, value, { instance });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get(turnProtocolHeader), turnProtocol);
      return turnReportStatus.parse(await response.json()).status;
    };
    const intake = async (name: string, event: string, payload: object) => {
      const repo = config.repositories.find((entry) => entry.name === name)!;
      const id = randomUUID();
      const item = takeEvent(event, {
        ...payload, repository: { id: repo.id, full_name: name }, installation: { id: repo.installation },
      }, config, id);
      assert.ok(item);
      assert.equal(store.accept(id, item, ++now), 'accepted');
      await engine.tick();
    };
    const enqueue = async (name: string, issue: number, login = 'maintainer') => {
      gh.issues.set(issue, true);
      await intake(name, 'issues', { action: 'labeled', sender: { type: 'User', login }, label: { name: 'devbot' },
        issue: { number: issue, title: `Issue ${issue}`, body: '', state: 'open' } });
    };
    const command = (name: string, issue: number, body: string) => {
      const author = { type: 'User', login: 'maintainer' };
      return intake(name, 'issue_comment', { action: 'created', sender: author, issue: { number: issue },
        comment: { id: now, body, user: author } });
    };
    const task = (name: string, issue: number) => store.get(`${name}:${issue}`);
    return { config, engine, origin, request, poll, report, intake, enqueue, command, task, close };
  };
  return { gh, start };
}

function recreateV6(database: string) {
  const db = new DatabaseSync(database);
  try { db.exec('DROP TABLE turn_reservations; PRAGMA user_version=6;'); }
  finally { db.close(); }
}

test('legacy HTTP keeps the bare config snapshot and exact paths', async (t) => {
  const server = await fixture(t).start();
  const response = await server.request('config', {}, { legacy: true });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get(turnProtocolHeader), null);
  assert.deepEqual(await response.json(), server.config.instances.get('lan')!.snapshot);
  const legacy = await server.request('next', {}, { legacy: true });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers.get(turnProtocolHeader), null);
  assert.deepEqual(await legacy.json(), { job: null });
  assert.equal((await server.request(`${turnNext}&unexpected=1`, { owned: [], cleanup: cleanupProtocol })).status, 404);
});

test('the real LAN client negotiates against the gateway; auth, revision and inventory bounds still apply', async (t) => {
  const server = await fixture(t).start();
  const snapshot = server.config.instances.get('lan')!.snapshot;
  const bootstrap = { gateway: server.origin, instance: 'lan', token, selection: selectionOf(snapshot) };
  const client = new RemoteGateway(bootstrap, new SessionBindings(temp('gateway-turn-client', t), bootstrap));
  assert.deepEqual(await client.refresh(), snapshot);
  assert.equal(client.concurrent, true);
  assert.deepEqual(await client.poll([]), { turns: [], job: null, cleanup: null });

  const owned = randomUUID();
  const poll = { owned: [owned], cleanup: cleanupProtocol };
  const badAuth = { headers: { authorization: `Bearer ${otherToken}` } };
  const badRevision = { headers: { 'x-devbot-config': '0'.repeat(64) } };
  assert.equal((await server.request(turnNext, poll, badAuth)).status, 401);
  assert.equal((await server.request(turnNext, poll, badRevision)).status, 409);
  assert.equal((await server.request(turnReport, { id: owned, kind: 'dispatch' }, badRevision)).status, 409);
  assert.ok(!(await server.request(turnNext, poll, { legacy: true })).ok);
  assert.ok(!(await server.request('next', poll)).ok, 'stripping the query cannot reserve a legacy turn');
  assert.equal((await server.request(turnNext, { ...poll, owned: [owned, owned] })).status, 400);
  assert.equal((await server.request(turnNext, { ...poll, owned: Array.from({ length: maxTurnInventory + 1 }, () => randomUUID()) })).status, 400);
  assert.equal((await server.request(turnNext, 'x'.repeat(maxTurnPollBytes))).status, 413);
  assert.deepEqual((await server.poll([owned])).turns, [{ id: owned, status: 'stale' }]);

  await server.enqueue(rocket, 10);
  const { job } = await client.poll([]);
  assert.ok(job);
  client.acceptOffer(job);
  const worker = client.forTurn(job, false);
  const terminal = { id: job.id, kind: 'blocked', reason: 'worktree-unavailable' } as const;
  assert.equal(await worker.report(terminal), 'accepted');
  assert.deepEqual((await client.poll([job.id])).turns, [{ id: job.id, status: 'complete' }]);
});

test('five undispatched offers fill one repo but its sixth queued turn cannot block an eligible repo', async (t) => {
  const server = await fixture(t).start();
  for (const issue of [10, 11, 12, 13, 14, 15]) await server.enqueue(rocket, issue);
  await server.enqueue(hangar, 16);
  await server.enqueue(rocket, 10);
  const owned: string[] = [];
  for (const issue of [10, 11, 12, 13, 14, 16]) {
    const offer = await server.poll(owned);
    assert.deepEqual(offer.turns, owned.map((id) => ({ id, status: 'running', dispatchRecorded: false })));
    assert.ok(offer.job);
    assert.equal(offer.job.issue, issue);
    assert.equal(offer.job.id, server.task(issue === 16 ? hangar : rocket, issue)?.job.id);
    owned.push(offer.job.id);
  }
  assert.equal((await server.poll(owned)).job, null);
  assert.equal(server.task(rocket, 15)?.stage, 'queued');
  assert.equal(server.task(rocket, 10)?.turnCount, 1);
  assert.equal(await server.report({ id: owned[0], kind: 'blocked', reason: 'worktree-unavailable' }), 'accepted');
  assert.equal((await server.poll(owned)).job?.issue, 15);
});

test('a lowered worker cap holds existing reservations until capacity is available again', async (t) => {
  const f = fixture(t, path.join(temp('gateway-turn-limit', t), 'gateway.sqlite'));
  const before = await f.start(settings({ workerMax: 2 }));
  await before.enqueue(rocket, 10);
  await before.enqueue(hangar, 11);
  await before.enqueue(hangar, 12);
  const { job: first } = await before.poll();
  assert.ok(first);
  const { job: second } = await before.poll([first.id]);
  assert.ok(second);
  const owned = [first.id, second.id];
  assert.equal((await before.poll(owned)).job, null);

  await before.close();
  const after = await f.start(settings({ workerMax: 1 }));
  assert.equal(after.config.instances.get('lan')!.snapshot.revision, before.config.instances.get('lan')!.snapshot.revision);
  assert.deepEqual(await after.poll(owned), {
    turns: owned.map((id) => ({ id, status: 'running', dispatchRecorded: false })), job: null, cleanup: null,
  });
  assert.equal(await after.report({ id: first.id, kind: 'blocked', reason: 'worktree-unavailable' }), 'accepted');
  assert.equal((await after.poll([second.id])).job, null);
  assert.equal(await after.report({ id: second.id, kind: 'blocked', reason: 'worktree-unavailable' }), 'accepted');
  assert.equal((await after.poll()).job?.issue, 12);
});

test('simultaneous polls through two SQLite connections reserve only the final slot', async (t) => {
  const f = fixture(t, path.join(temp('gateway-turn-race', t), 'gateway.sqlite'));
  const config = settings({ repoMax: 2 });
  const first = await f.start(config);
  const second = await f.start(config);
  for (const issue of [10, 11, 12]) await first.enqueue(rocket, issue);
  const { job: previous } = await first.poll();
  assert.ok(previous);

  const replies = await Promise.all([first.poll([previous.id]), second.poll([previous.id])]);
  const { job } = await first.poll([previous.id]);
  assert.equal(job?.issue, 11);
  assert.ok(replies.some((reply) => reply.job?.id === job.id));
  assert.ok(replies.every((reply) => reply.job === null || reply.job.id === job.id));
  assert.equal(first.task(rocket, 12)?.stage, 'queued');
  assert.equal((await second.poll([previous.id, job.id])).job, null);
});

test('different-route candidates for the same repo cannot both reserve the last slot', async (t) => {
  const f = fixture(t, path.join(temp('gateway-turn-race-routes', t), 'gateway.sqlite'));
  const first = await f.start(settings({ repoMax: 1 }));
  const second = await f.start(settings({ repoMax: 1, rocketWorker: 'other' }));
  await first.enqueue(rocket, 10);
  await second.enqueue(rocket, 11);

  const originalRef = f.gh.ref.bind(f.gh);
  const reading = Promise.withResolvers<void>();
  const timeout = new AbortController();
  let baseReads = 0;
  f.gh.ref = async (...args) => {
    if (++baseReads === 2) reading.resolve();
    await Promise.race([reading.promise, setTimeout(5_000, undefined, { signal: timeout.signal })]);
    return originalRef(...args);
  };
  try {
    const [lan, other] = await Promise.all([first.poll(), second.poll([], 'other')]);
    assert.equal(baseReads, 2, 'both requests verified distinct candidates');
    assert.equal(Number(!!lan.job) + Number(!!other.job), 1);
    assert.equal([10, 11].filter((issue) => first.task(rocket, issue)?.stage === 'queued').length, 1);
  } finally { timeout.abort(); }
});

test('base verification persists the proven pin with the offer and refuses an unproven tip', async (t) => {
  const f = fixture(t, path.join(temp('gateway-turn-base', t), 'gateway.sqlite'));
  let server = await f.start();
  await server.enqueue(rocket, 10);
  await server.enqueue(rocket, 11);
  const intake = server.task(rocket, 10)!.job;
  const verified = 'b'.repeat(40);
  f.gh.refs.set(intake.base, verified);
  f.gh.comparisons.set(`${intake.rootSha}...${verified}`, true);
  const { job: offer } = await server.poll();
  assert.ok(offer);
  assert.equal(offer.id, intake.id);
  assert.equal(offer.rootSha, verified);
  assert.equal(offer.expected, verified);
  await server.close();

  server = await f.start();
  f.gh.refs.set(intake.base, 'c'.repeat(40));
  assert.deepEqual((await server.poll()).job, offer);
  assert.equal((await server.poll([offer.id])).job, null);
  assert.equal(server.task(rocket, 11)?.reason, 'base-refresh-failed');
});

test('legacy reservation upgrades by exact ID; lost offers and committed terminal receipts survive restart', async (t) => {
  const f = fixture(t, path.join(temp('gateway-turn-receipt', t), 'gateway.sqlite'));
  let server = await f.start();
  await server.enqueue(rocket, 10);
  await server.enqueue(rocket, 11);
  const old = await server.request('next', {}, { legacy: true });
  assert.equal(old.status, 200);
  const id = server.task(rocket, 10)!.job.id;
  assert.equal((await old.json() as { job: { id: string } }).job.id, id);
  const { job: offer } = await server.poll(); // Treat this response as lost.
  assert.equal(offer?.id, id);

  await server.close();
  server = await f.start();
  assert.deepEqual((await server.poll()).job, offer);
  const dispatch = { id, kind: 'dispatch' } as const;
  assert.equal(await server.report(dispatch, 'other'), 'stale');
  const legacyNext = await server.request('next', {}, { legacy: true });
  assert.equal(legacyNext.status, 409);
  const legacyReport = await server.request('report', dispatch, { legacy: true });
  assert.ok(!legacyReport.ok || (await legacyReport.json() as { status: string }).status === 'stale');
  assert.equal(await server.report(dispatch), 'accepted');
  assert.equal(await server.report(dispatch), 'stale');
  assert.deepEqual((await server.poll()).job, { ...offer, dispatchRecorded: true });

  const outcome = { id, kind: 'blocked', reason: 'tests-failed' } as const;
  assert.equal(await server.report(outcome), 'accepted'); // Simulate losing the committed ACK.
  await server.close();
  server = await f.start();
  assert.equal((await server.poll([id])).turns[0].status, 'complete');
  assert.equal((await server.poll([id], 'other')).turns[0].status, 'stale');
  assert.equal(await server.report(outcome), 'accepted');
  assert.equal(await server.report({ ...outcome, reason: 'turn-uncertain' }), 'stale');
  assert.equal(server.task(rocket, 10)?.reason, 'tests-failed');
});

test('v6 migration pins only the original route and recovers provable terminal receipts', async (t) => {
  const database = path.join(temp('gateway-turn-v6', t), 'gateway.sqlite');
  const f = fixture(t, database);
  const config = settings({ workerMax: 1, repoMax: 1 });
  const legacy = await f.start(config);
  for (const issue of [10, 11, 12]) await legacy.enqueue(rocket, issue);
  const first = await legacy.engine.next('lan');
  assert.ok(first);
  const question = { id: first.id, kind: 'question', question: 'Which cabin should I use?' } as const;
  assert.equal(legacy.engine.report('lan', { id: first.id, kind: 'dispatch' }), 'accepted');
  assert.equal(legacy.engine.report('lan', { id: first.id, kind: 'bound', session: 'ses_original', worktree: '/work/original' }), 'accepted');
  assert.equal(legacy.engine.report('lan', question), 'accepted');
  const withoutBase = legacy.task(rocket, 11)!.job;
  f.gh.refs.delete(withoutBase.base);
  assert.equal(await legacy.engine.next('lan'), null);
  assert.equal(legacy.task(rocket, 11)?.reason, 'base-refresh-failed');
  f.gh.refs.set(withoutBase.base, withoutBase.rootSha);
  const running = await legacy.engine.next('lan');
  assert.ok(running);
  assert.equal(legacy.engine.report('lan', { id: running.id, kind: 'dispatch' }), 'accepted');
  await legacy.enqueue(rocket, 11);
  assert.notEqual(legacy.task(rocket, 11)?.job.id, withoutBase.id, 'relabelling replaced the external base failure');
  await legacy.close();
  recreateV6(database);

  const remapped = await f.start(settings({ workerMax: 1, repoMax: 1, rocketWorker: 'other' }));
  await remapped.enqueue(rocket, 13);
  assert.deepEqual(await remapped.poll([running.id], 'other'), {
    turns: [{ id: running.id, status: 'stale' }], job: null, cleanup: null,
  });
  await remapped.enqueue(hangar, 14);
  assert.equal((await remapped.poll()).job, null, 'the unpinned legacy reservation uses conservative worker capacity');
  await remapped.close();

  const restored = await f.start(config);
  assert.deepEqual((await restored.poll([first.id, withoutBase.id])).turns, [
    { id: first.id, status: 'complete' }, { id: withoutBase.id, status: 'stale' },
  ]);
  assert.deepEqual((await restored.poll()).job, { ...running, dispatchRecorded: true });
  assert.equal(await restored.report(question), 'accepted');
  assert.equal(await restored.report({ ...question, question: 'Which other cabin should I use?' }), 'stale');
  assert.equal(await restored.report({ id: running.id, kind: 'dispatch' }), 'stale');
});

test('a delivered v6 question with a lost terminal ACK settles before its queued answer starts on the LAN', async (t) => {
  const database = path.join(temp('gateway-turn-v6-answer', t), 'gateway.sqlite');
  const f = fixture(t, database);
  const legacy = await f.start();
  await legacy.enqueue(rocket, 10);
  const response = await legacy.request('next', {}, { legacy: true });
  assert.equal(response.status, 200);
  const first = jobSchema.parse((await response.json() as { job: unknown }).job);
  const session = 'ses_original', worktree = '/work/original';
  const question = { id: first.id, kind: 'question', question: 'Which cabin should I use?' } as const;
  for (const report of [{ id: first.id, kind: 'dispatch' }, { id: first.id, kind: 'bound', session, worktree }, question]) {
    const ack = await legacy.request('report', report, { legacy: true });
    assert.equal(ack.status, 200);
    assert.deepEqual(await ack.json(), { status: 'accepted' });
  }
  assert.equal(legacy.task(rocket, 10)?.stage, 'question');
  await legacy.engine.tick();
  await legacy.engine.tick();
  const notice = legacy.engine.store.db.prepare('SELECT done,content FROM outbox WHERE id=?').get(`${first.id}:question`);
  assert.equal(notice?.done, 1);
  assert.equal(notice?.content, '', 'v6 erases question text after delivery');
  await legacy.command(rocket, 10, `@my-devbot answer ${first.id} Use pine.`);
  const next = legacy.task(rocket, 10)!;
  assert.equal(next.stage, 'queued');
  assert.equal(next.job.kind, 'answer');
  assert.notEqual(next.job.id, first.id);
  await legacy.close();
  recreateV6(database);

  const remapped = await f.start(settings({ rocketWorker: 'other' }));
  assert.deepEqual((await remapped.poll([first.id], 'other')).turns, [{ id: first.id, status: 'stale' }]);
  assert.equal(await remapped.report(question, 'other'), 'stale');
  await remapped.close();

  const server = await f.start();
  const unknown = randomUUID();
  const recovered = await server.poll([first.id, unknown]);
  assert.deepEqual(recovered.turns, [{ id: first.id, status: 'complete' }, { id: unknown, status: 'stale' }]);
  assert.equal(recovered.job?.id, next.job.id);
  assert.equal(await server.report(question), 'stale', 'completion does not attest the erased payload');
  assert.equal(await server.report({ ...question, question: 'Which other cabin should I use?' }), 'stale');

  const root = temp('gateway-turn-v6-journal', t);
  const bootstrap = { gateway: 'https://gateway.example.test', instance: 'lan', token,
    selection: selectionOf(server.config.instances.get('lan')!.snapshot) };
  const journals = new TurnJournals(root, bootstrap);
  const bindings = new SessionBindings(root, bootstrap);
  bindings.record(first, session, worktree);
  journals.legacy.write({ ...newTurn(first, Date.now()), mode: 'result', result: question, terminalAttempted: true,
    dispatched: Date.now(), dispatchConfirmed: true, bound: true, session, worktree });
  const gateway = new RemoteGateway(bootstrap, bindings, (url, init) =>
    fetch(String(url).replace(bootstrap.gateway, server.origin), init));
  const snapshot = await gateway.refresh();
  const sent: string[] = [];
  const worker = new ConcurrentWorker({
    async start() { assert.fail('an answer must use the existing session'); },
    async send(id, prompt) {
      assert.equal(id, session);
      sent.push(prompt);
      return { sent: true };
    },
    async status() { return { status: 'idle' }; },
    async lastReply() { return { reply: null }; },
  });
  await worker.tick(journals, gateway, {
    async prepare(job) { assert.equal(job.worktree, worktree); return worktree; },
    async collectChanges() { assert.fail('no new outcome expected'); },
  }, snapshot);
  assert.equal(journals.turn(first.id).read(), null);
  const deadline = Date.now() + 5_000;
  while (worker.busy) {
    assert.ok(Date.now() < deadline, 'waiting for the resumed answer');
    await setTimeout(10);
  }
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(next.job.id));
  assert.ok(sent[0].includes('Use pine.'));
  assert.equal(journals.turn(next.job.id).read()?.bound, true);
});

for (const kind of ['blocked', 'ready'] as const) test(`v6 migration recovers a superseded ${kind} before a revision`, async (t) => {
  const database = path.join(temp(`gateway-turn-v6-${kind}`, t), 'gateway.sqlite');
  const f = fixture(t, database);
  const legacy = await f.start();
  await legacy.enqueue(rocket, 10);
  const first = await legacy.engine.next('lan');
  assert.ok(first);
  assert.equal(legacy.engine.report('lan', { id: first.id, kind: 'dispatch' }), 'accepted');
  assert.equal(legacy.engine.report('lan', { id: first.id, kind: 'bound', session: 'ses_original', worktree: '/work/original' }), 'accepted');
  const result: Report = kind === 'blocked' ? { id: first.id, kind, reason: 'tests-failed' }
    : { id: first.id, kind, expected: first.expected, changes: initialChanges };
  assert.equal(legacy.engine.report('lan', result), 'accepted');
  await legacy.engine.tick();
  await legacy.engine.tick();
  assert.equal(legacy.task(rocket, 10)?.stage, kind === 'blocked' ? 'blocked' : 'published');
  await legacy.command(rocket, 10, '@my-devbot revise Keep the cabin round.');
  const next = legacy.task(rocket, 10)!;
  assert.equal(next.stage, 'queued');
  assert.equal(next.job.kind, 'revise');
  await legacy.close();
  recreateV6(database);

  const upgraded = await f.start();
  const { turns, job } = await upgraded.poll([first.id]);
  assert.deepEqual(turns, [{ id: first.id, status: 'complete' }]);
  assert.equal(job?.id, next.job.id);
  assert.equal(await upgraded.report(result), kind === 'blocked' ? 'accepted' : 'stale');
  assert.equal(await upgraded.report({ id: first.id, kind: 'blocked', reason: 'build-failed' }), 'stale');
  assert.equal(await upgraded.report(result, 'other'), 'stale');
});

test('remapping a live turn pauses its pinned worker and still counts against stable repo ID', async (t) => {
  const f = fixture(t, path.join(temp('gateway-turn-route', t), 'gateway.sqlite'));
  const before = await f.start(settings({ workerMax: 1, repoMax: 1 }));
  await before.enqueue(rocket, 10);
  const { job: previous } = await before.poll();
  assert.ok(previous);
  await before.close();

  const after = await f.start(settings({ workerMax: 1, repoMax: 1, rocketWorker: 'other', rocketPath: '/other/rocket' }));
  await after.enqueue(rocket, 11);
  await after.enqueue(hangar, 12);
  assert.deepEqual(await after.poll([previous.id]), {
    turns: [{ id: previous.id, status: 'paused' }], job: null, cleanup: null,
  });
  assert.deepEqual(await after.poll([previous.id], 'other'), {
    turns: [{ id: previous.id, status: 'stale' }], job: null, cleanup: null,
  });
  const dispatch = { id: previous.id, kind: 'dispatch' } as const;
  assert.equal(await after.report(dispatch), 'paused');
  assert.equal(await after.report(dispatch, 'other'), 'stale');
  assert.equal(after.task(rocket, 10)?.stage, 'running');
  assert.equal(after.task(rocket, 11)?.stage, 'queued');
  assert.equal(after.task(hangar, 12)?.stage, 'queued');
  await after.close();

  const restored = await f.start(settings({ workerMax: 1, repoMax: 1 }));
  assert.deepEqual((await restored.poll()).job, previous);
});

test('publication remains serialized and cleanup can accompany an unrelated job while other turns run', async (t) => {
  const f = fixture(t, path.join(temp('gateway-turn-cleanup', t), 'gateway.sqlite'));
  const server = await f.start();
  for (const issue of [7, 8, 9, 10]) await server.enqueue(rocket, issue);
  const { job: a } = await server.poll();
  assert.ok(a);
  const { job: b } = await server.poll([a.id]);
  assert.ok(b);
  const { job: busy } = await server.poll([a.id, b.id]);
  assert.ok(busy);
  for (const job of [a, b]) {
    assert.equal(await server.report({ id: job.id, kind: 'dispatch' }), 'accepted');
    assert.equal(await server.report({ id: job.id, kind: 'bound', session: `ses_${job.issue}`, worktree: `/work/${job.issue}` }), 'accepted');
    assert.equal(await server.report({ id: job.id, kind: 'ready', expected: job.expected, changes: initialChanges }), 'accepted');
  }
  assert.equal(f.gh.commits.size, 0);
  await Promise.all([server.engine.tick(), server.engine.tick()]);
  assert.equal(f.gh.commits.size, 1);
  await server.engine.tick();
  assert.equal(f.gh.commits.size, 2);

  const published = server.task(rocket, a.issue)!;
  assert.equal(published.stage, 'published');
  const pr = f.gh.pullMap.get(published.pull!)!;
  pr.open = false;
  const repo = server.config.repositories.find((entry) => entry.name === rocket)!;
  const fullName = { id: repo.id, full_name: repo.name };
  await server.intake(rocket, 'pull_request', { action: 'closed', number: pr.number, pull_request: {
    number: pr.number, state: 'closed', merged: false,
    head: { ref: pr.branch, sha: pr.head, repo: fullName }, base: { ref: pr.base, sha: a.rootSha, repo: fullName },
  } });
  const { turns, job, cleanup } = await server.poll([busy.id]);
  assert.deepEqual(turns, [{ id: busy.id, status: 'running', dispatchRecorded: false }]);
  assert.equal(job?.issue, 10);
  assert.equal(cleanup?.issue, a.issue);
  const claim = { kind: 'cleanup-claim', protocol: cleanupProtocol, id: cleanup.id, tree: cleanup.tree } as const;
  assert.equal(await server.report(claim, 'other'), 'stale');

  const renamed = 'orion/renamed';
  const other = await f.start(settings({ rocketName: renamed, rocketWorker: 'other' }));
  await other.enqueue(renamed, a.issue);
  const { job: sameIssue } = await other.poll([], 'other');
  assert.equal(sameIssue?.issue, a.issue);
  assert.equal(await server.report(claim), 'stale', 'a running turn on the same numeric repo and issue fences cleanup');
  assert.equal(await other.report({ id: sameIssue.id, kind: 'blocked', reason: 'worktree-unavailable' }, 'other'), 'accepted');

  assert.equal(await server.report(claim), 'accepted');
  await other.enqueue(renamed, a.issue);
  assert.equal((await other.poll([], 'other')).job, null, 'the cleanup claim fences new turns on the same numeric repo and issue');
  assert.equal(other.task(renamed, a.issue)?.stage, 'queued');
  pr.open = true;
  assert.equal(await server.report(claim), 'stale');
  assert.equal(await server.report({ kind: 'cleanup-result', protocol: cleanupProtocol, id: cleanup.id,
    result: 'local-removal-rolled-back' }), 'accepted');
  assert.equal((await other.poll([], 'other')).job?.issue, a.issue);
});

test('low reservation caps do not lower the global intake cap or relax issue authorization', async (t) => {
  const server = await fixture(t).start(settings({ workerMax: 1, repoMax: 1 }));
  await server.enqueue(rocket, 99, 'writer');
  assert.equal(server.task(rocket, 99), undefined);
  for (let issue = 100; issue < 151; issue++) await server.enqueue(rocket, issue);
  assert.equal(server.task(rocket, 149)?.stage, 'queued');
  assert.equal(server.task(rocket, 150), undefined);
  const { job } = await server.poll();
  assert.equal(job?.issue, 100);
  assert.equal((await server.poll([job.id])).job, null);
  assert.equal(server.task(rocket, 101)?.stage, 'queued');
});
