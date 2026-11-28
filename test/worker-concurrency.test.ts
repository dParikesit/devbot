import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createServiceHost, OPENCHAMBER_HOST_CALLBACK_URL_ENV, SERVICE_HOST_PATH } from '@openchamber/sdk';
import type { GuestSessionEventRequest } from '@openchamber/sdk';
import { branchFor, cleanupProtocol, reportSchema } from '../src/common.ts';
import type { Cleanup, Job, Report } from '../src/common.ts';
import { digest } from '../src/control.ts';
import type { WorkerSnapshot } from '../src/control.ts';
import { turnNext, turnOffersSchema, turnPollSchema, turnProtocol, turnProtocolHeader, turnReport } from '../src/turn-protocol.ts';
import { ConcurrentWorker } from '../src/worker/concurrent.ts';
import { GitWork } from '../src/worker/git.ts';
import type { Work } from '../src/worker/git.ts';
import { newTurn, TurnJournals } from '../src/worker/journal.ts';
import { RemoteGateway, Runner, SessionBindings, TurnPaused } from '../src/worker/runner.ts';
import type { Sessions } from '../src/worker/runner.ts';

const repository = 'fixture/rocket';
const route = '1'.repeat(64);
const sha = 'a'.repeat(40);
const scope = { gateway: 'https://gateway.example.test', instance: 'lan' };
const selection = { model: 'test/model', agent: 'builder' };
const bootstrap = { ...scope, token: 'synthetic-worker-token', selection };
const makeJob = (issue: number, root = sha): Job => ({
  id: randomUUID(), route, repo: repository, issue, branch: branchFor(issue), base: 'main', rootSha: root, expected: root,
  pull: null, session: null, worktree: null, kind: 'start', clean: true, text: 'Fixture issue.', dispatchRecorded: false,
});
const outcome = (job: Job, state: string) => `DEVBOT_OUTCOME ${JSON.stringify({ turn: job.id, state })}`;
const snapshotFor = (local: string): WorkerSnapshot => {
  const snapshot: WorkerSnapshot = { version: 2, revision: '', instance: scope.instance, ...selection,
    pollSeconds: 3, turnMinutes: 3, repositories: [{ name: repository, route, local, worktreeRoot: 'fixture', sshIdentity: 'none' }] };
  return { ...snapshot, revision: digest(snapshot) };
};
const temp = (t: TestContext) => {
  const root = mkdtempSync(path.join(tmpdir(), 'devbot-lan-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const settle = async (check: () => boolean) => {
  const deadline = Date.now() + 30_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for local turn work');
    await setTimeout(10);
  }
};

class MockGateway {
  readonly running = new Map<string, Job>();
  readonly completed = new Map<string, Report>();
  readonly reports: Report[] = [];
  readonly inventories: string[][] = [];
  readonly cleanupReports: string[] = [];
  readonly paths: string[] = [];
  readonly queue: Job[] = [];
  nextCleanup?: Cleanup;
  legacy = false;
  loseOffer = false;
  loseDispatch = false;
  loseTerminal = false;
  failTerminal = false;
  terminalStatus?: 'paused' | 'stale';

  constructor(readonly snapshot: WorkerSnapshot) {}

  readonly fetch: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url));
    const endpoint = `${parsed.pathname.replace('/worker/v1/', '')}${parsed.search}`;
    this.paths.push(endpoint);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${bootstrap.token}`);
    assert.equal(headers.get('x-devbot-instance'), bootstrap.instance);
    const body: unknown = JSON.parse(String(init?.body));
    const respond = (value: unknown, negotiated = !this.legacy) =>
      Response.json(value, { headers: negotiated ? { [turnProtocolHeader]: turnProtocol } : {} });
    if (endpoint === 'config') {
      assert.deepEqual(body, {});
      assert.equal(headers.get(turnProtocolHeader), turnProtocol);
      return respond(this.snapshot);
    }
    if (this.legacy && (endpoint === turnNext || endpoint === turnReport)) return new Response(null, { status: 404 });
    assert.equal(headers.get('x-devbot-config'), this.snapshot.revision);
    assert.equal(headers.get(turnProtocolHeader), this.legacy ? null : turnProtocol);
    if (endpoint === turnNext || endpoint === 'next') {
      const owned = this.legacy ? [] : turnPollSchema.parse(body).owned;
      if (this.legacy) assert.ok([JSON.stringify({ cleanup: cleanupProtocol }), '{}'].includes(JSON.stringify(body)));
      this.inventories.push(owned);
      const turns = owned.map((id) => {
        const running = this.running.get(id);
        return running ? { id, status: 'running', dispatchRecorded: running.dispatchRecorded }
          : { id, status: this.completed.has(id) ? 'complete' : 'stale' };
      });
      let job = [...this.running.values()].find(({ id }) => !owned.includes(id));
      if (!job) {
        job = this.queue.shift();
        if (job) this.running.set(job.id, job);
      }
      if (this.loseOffer && job) { this.loseOffer = false; throw new Error('lost offer'); }
      return respond(this.legacy ? { job: job ?? null }
        : turnOffersSchema.parse({ turns, job: job ?? null, cleanup: this.nextCleanup ?? null }));
    }
    assert.ok(endpoint === turnReport || endpoint === 'report');
    if (this.nextCleanup && body && typeof body === 'object' && 'id' in body && body.id === this.nextCleanup.id) {
      const value = body as { kind?: string; result?: string; protocol?: number };
      assert.equal(value.protocol, cleanupProtocol);
      this.cleanupReports.push(value.result ?? String(value.kind));
      if (value.kind === 'cleanup-result') this.nextCleanup = undefined;
      return respond({ status: 'accepted' });
    }
    const report = reportSchema.parse(body);
    this.reports.push(report);
    const job = this.running.get(report.id);
    if (!job) return respond({ status: 'stale' });
    if (report.kind === 'dispatch') {
      if (job.dispatchRecorded) return respond({ status: 'stale' });
      this.running.set(job.id, { ...job, dispatchRecorded: true });
      if (this.loseDispatch) { this.loseDispatch = false; throw new Error('lost dispatch'); }
    } else if (report.kind === 'bound') {
      assert.ok(job.dispatchRecorded);
      this.running.set(job.id, { ...job, knownSession: report.session, knownWorktree: report.worktree });
    } else {
      if (this.terminalStatus) return respond({ status: this.terminalStatus });
      if (this.failTerminal) { this.failTerminal = false; throw new Error('terminal request failed'); }
      this.running.delete(job.id);
      this.completed.set(job.id, report);
      if (this.loseTerminal) { this.loseTerminal = false; throw new Error('lost terminal'); }
    }
    return respond({ status: 'accepted' });
  };
}

const basicWork: Work = {
  async prepare(job) { return job.worktree ?? `/fixture/issue-${job.issue}`; },
  async collectChanges() { assert.fail('no changes expected'); },
};

function lan(root: string, gateway: MockGateway, host: Sessions, work = basicWork, now = Date.now) {
  const journals = new TurnJournals(root, scope);
  const bindings = new SessionBindings(root, scope);
  const connect = async () => {
    const client = new RemoteGateway(bootstrap, bindings, gateway.fetch);
    const snapshot = await client.refresh();
    return { client, snapshot };
  };
  const concurrent = new ConcurrentWorker(host, now);
  const tick = async () => {
    const { client, snapshot } = await connect();
    await concurrent.tick(journals, client, work, snapshot);
  };
  const legacyTick = async () => {
    const { client, snapshot } = await connect();
    assert.equal(client.concurrent, false);
    const saved = journals.read();
    assert.equal(saved.turns.size, 0);
    assert.equal(saved.pending, false);
    journals.releaseEmptyFence();
    await new Runner(journals.legacy, client, host, work, snapshot, now).tick();
  };
  return { journals, bindings, concurrent, connect, tick, legacyTick };
}

test('same-repo OpenChamber turns overlap, isolate callbacks and snapshots, and let unrelated cleanup run', async (t) => {
  const root = temp(t);
  const source = path.join(root, 'source');
  const data = path.join(root, 'data');
  mkdirSync(source);
  mkdirSync(data, { mode: 0o700 });
  const git = (args: string[], input?: string) => execFileSync('git', args, {
    cwd: source, input, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  git(['init', '--quiet', '--initial-branch=main']);
  const blob = git(['hash-object', '-w', '--stdin'], 'initial\n');
  const tree = git(['mktree'], `100644 blob ${blob}\tfile.txt\n`);
  const commit = git(['hash-object', '-w', '-t', 'commit', '--stdin'],
    `tree ${tree}\nauthor Test <test@example.test> 1700000000 +0000\ncommitter Test <test@example.test> 1700000000 +0000\n\nFixture\n`);
  git(['update-ref', 'refs/heads/main', commit]);
  git(['read-tree', commit]);
  git(['checkout-index', '--all']);
  git(['remote', 'add', 'origin', `https://github.com/${repository}.git`]);
  const server = new MockGateway(snapshotFor(source));
  const [a, b, closed] = [1, 2, 3].map((issue) => makeJob(issue, commit));
  const work = new GitWork({ [repository]: server.snapshot.repositories[0] }, data, async (_cwd, _remote, spec) => {
    git(['update-ref', spec.split(':')[1], commit]);
  });
  const closedTree = await work.prepare(closed);
  const cleanup: Cleanup = { id: randomUUID(), creator: closed.id, route, repo: repository, issue: closed.issue,
    pull: 40, rootSha: commit, head: commit, tree, session: 'ses_closed', worktree: closedTree };
  server.queue.push(a, b);
  let now = Date.now();
  const starts = new Map<string, Parameters<Sessions['start']>[0]>();
  const statuses = new Map<string, 'idle' | 'busy' | 'waiting'>([
    ['ses_closed', 'idle'], ['ses_a', 'busy'], ['ses_b', 'busy'],
  ]);
  const releaseStart = Promise.withResolvers<void>();
  const host: Sessions = {
    async start(input) {
      assert.equal(input.model, selection.model);
      assert.equal(input.agent, selection.agent);
      const session = input.prompt.includes(a.id) ? 'ses_a' : 'ses_b';
      starts.set(session, input);
      if (session === 'ses_a') await releaseStart.promise;
      return { sessionId: session, directory: input.directory! };
    },
    async status(id) { assert.ok(statuses.has(id)); return { status: statuses.get(id)! }; },
    async lastReply(id) { assert.equal(id, 'ses_b'); return { reply: outcome(b, 'ready') }; },
    async send() { assert.fail('start jobs must not send'); },
  };
  const worker = lan(data, server, host, work, () => now);
  worker.bindings.record(closed, cleanup.session, closedTree);
  await worker.tick();
  await settle(() => starts.has('ses_a'));
  server.nextCleanup = cleanup;
  await worker.tick();
  await settle(() => starts.has('ses_b') && !!worker.journals.turn(b.id).read()?.bound);
  const startA = starts.get('ses_a')!;
  const startB = starts.get('ses_b')!;
  assert.notEqual(startA.directory, startB.directory);
  assert.equal(path.dirname(startA.directory!), path.dirname(startB.directory!));
  assert.deepEqual(server.inventories, [[], [a.id]]);
  const event = (type: 'session-created' | 'permission-asked', id: string, session: string, directory: string, title: string): GuestSessionEventRequest =>
    ({ v: 1, requestId: id, event: { id, type, at: now, session: { id: session, parentId: null }, project: { directory }, linked: [] },
      content: type === 'session-created' ? { type, sessionTitle: title }
        : { type, sessionTitle: title, action: 'shell', resources: [], message: 'private callback' } });
  worker.concurrent.observe(worker.journals, event('session-created', 'wrong', 'ses_other', startB.directory!, startA.title!));
  assert.equal(worker.journals.turn(a.id).read()?.session, null);
  worker.concurrent.observe(worker.journals, event('session-created', 'right', 'ses_a', startA.directory!, startA.title!));
  worker.concurrent.observe(worker.journals, event('permission-asked', 'permission', 'ses_a', startA.directory!, startA.title!));
  assert.equal(worker.journals.turn(a.id).read()?.signal, 'permission');
  assert.equal(worker.journals.turn(b.id).read()?.signal, undefined);
  assert.equal(statSync(path.join(data, 'turns-v1')).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(data, 'turns-v1', `${a.id}.json`)).mode & 0o777, 0o600);

  // Let B finish independently even though A's host start has not responded.
  writeFileSync(path.join(startB.directory!, 'file.txt'), 'issue two\n');
  statuses.set('ses_b', 'idle');
  await worker.tick();
  await settle(() => server.completed.has(b.id) && server.cleanupReports.includes('local-archived'));
  assert.deepEqual(server.completed.get(b.id), { id: b.id, kind: 'ready', expected: commit,
    changes: [{ path: 'file.txt', contents: Buffer.from('issue two\n').toString('base64') }] });
  assert.equal(server.completed.has(a.id), false);
  assert.ok(server.running.has(a.id));

  statuses.set('ses_a', 'waiting');
  now += 4 * 60_000;
  releaseStart.resolve();
  await settle(() => !worker.concurrent.busy);
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.deepEqual(worker.concurrent.attention, new TurnPaused('local-input'));
  assert.ok(server.running.has(a.id), 'waiting after timeout must keep its reservation');
  statuses.set('ses_a', 'busy');
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.ok(server.running.has(a.id), 'busy after timeout must keep its reservation');
  statuses.set('ses_a', 'idle');
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.deepEqual(server.completed.get(a.id), { id: a.id, kind: 'blocked', reason: 'turn-uncertain' });
  assert.equal(worker.journals.read().turns.size, 0);
  assert.equal(git(['status', '--porcelain']), '');
});

test('lost negotiated offer, claim and terminal receipts recover the exact turn across restart', async (t) => {
  const root = temp(t);
  const server = new MockGateway(snapshotFor(root));
  const job = makeJob(1);
  server.queue.push(job);
  const host: Sessions = {
    async start() { assert.fail('a lost dispatch receipt must never start'); },
    async send() { assert.fail('a lost dispatch receipt must never send'); },
    async status() { assert.fail('claiming never invoked the host'); },
    async lastReply() { assert.fail('claiming never invoked the host'); },
  };
  let worker = lan(root, server, host);
  server.loseOffer = true;
  await assert.rejects(worker.tick(), /lost offer/);
  assert.equal(worker.journals.read().pending, true);
  assert.throws(() => worker.journals.legacy.read(), /worker journal is unreadable/);
  assert.ok(server.running.has(job.id));

  server.legacy = true;
  const rollback = await worker.connect();
  assert.equal(rollback.client.concurrent, false);
  await assert.rejects(worker.concurrent.tick(worker.journals, rollback.client, basicWork, rollback.snapshot), new TurnPaused('protocol'));
  assert.ok(server.paths.every((request) => request !== 'next'));
  assert.equal(worker.journals.read().pending, true);

  server.legacy = false;
  const negotiated = await worker.connect();
  server.legacy = true;
  await assert.rejects(negotiated.client.poll([]), { status: 404 }); // Rollback after config, before the poll.
  assert.equal(server.paths.at(-1), turnNext);
  await assert.rejects(negotiated.client.forTurn(job, false).report({ id: job.id, kind: 'dispatch' }), { status: 404 });
  assert.equal(server.paths.at(-1), turnReport);
  assert.equal(server.running.get(job.id)?.dispatchRecorded, false);
  server.legacy = false;
  server.loseDispatch = true;
  worker = lan(root, server, host);
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.deepEqual([...worker.journals.read().turns.keys()], [job.id]);
  assert.equal(worker.journals.turn(job.id).read()?.mode, 'claiming');
  assert.equal(worker.journals.read().pending, false);

  worker = lan(root, server, host);
  for (const status of ['paused', 'stale'] as const) {
    server.terminalStatus = status;
    await worker.tick();
    await settle(() => !worker.concurrent.busy);
    assert.equal(worker.journals.turn(job.id).read()?.mode, 'result');
    assert.ok(server.running.has(job.id));
  }
  server.terminalStatus = undefined;
  server.loseTerminal = true;
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.equal(worker.journals.turn(job.id).read()?.terminalAttempted, true);
  assert.ok(server.completed.has(job.id));

  worker = lan(root, server, host);
  await worker.tick();
  assert.equal(worker.journals.turn(job.id).read(), null);
  assert.equal(worker.journals.legacy.read(), null);
  assert.equal(server.reports.filter((report) => report.kind === 'dispatch').length, 1);
  assert.ok(server.reports.every((report) => report.id === job.id));
  assert.deepEqual(server.inventories, [[], [], [job.id], [job.id], [job.id], [job.id]]);

  server.legacy = true;
  await worker.legacyTick();
  assert.equal(server.paths.at(-1), 'next');
});

test('a negotiated dispatch record with no surviving session holds capacity across the deadline', async (t) => {
  const root = temp(t);
  const server = new MockGateway(snapshotFor(root));
  const first = { ...makeJob(1), dispatchRecorded: true };
  const second = makeJob(2);
  server.running.set(first.id, first);
  server.queue.push(second);
  let now = Date.now();
  const host: Sessions = {
    async start(input) {
      assert.ok(input.prompt.includes(second.id), 'never replay the recorded start');
      return { sessionId: 'ses_second', directory: input.directory! };
    },
    async send() { assert.fail('no existing session'); },
    async status(session) { assert.equal(session, 'ses_second'); return { status: 'idle' }; },
    async lastReply() { return { reply: outcome(second, 'blocked') }; },
  };
  let worker = lan(root, server, host, basicWork, () => now);
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  now += 4 * 60_000;
  worker = lan(root, server, host, basicWork, () => now);
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.deepEqual(worker.concurrent.attention, new TurnPaused('uncertain'));
  assert.equal(worker.journals.turn(first.id).read()?.session, null);
  assert.ok(server.running.has(first.id));
  assert.ok(server.reports.every((report) => report.id === second.id));
  assert.equal(server.completed.get(second.id)?.kind, 'blocked');
});

test('crash-safe singleton migration preserves the exact turn and rejects conflicting copies', (t) => {
  const root = temp(t);
  const journals = new TurnJournals(root, scope);
  const state = { ...newTurn(makeJob(7), 1), mode: 'claiming' as const, dispatched: 20 };
  journals.legacy.write(state);
  mkdirSync(path.join(root, 'turns-v1'), { mode: 0o700 });
  journals.turn(state.job.id).write(state); // Crash after copy, before switching the legacy slot to the fence.
  assert.deepEqual(journals.read().legacy, state);
  journals.turn(state.job.id).write({ ...state, dispatched: 21 });
  assert.throws(() => journals.migrate(), /conflicting legacy turn journal/);
  assert.deepEqual(journals.legacy.read(), state);
  journals.turn(state.job.id).write(state);
  const migrated = new TurnJournals(root, scope);
  assert.deepEqual([...migrated.migrate().values()], [state]);
  assert.deepEqual(migrated.turn(state.job.id).read(), state);
  assert.equal(migrated.read().legacy, null);
  assert.throws(() => migrated.legacy.read(), /worker journal is unreadable/);
  migrated.releaseEmptyFence();
  assert.equal(migrated.read().fenced, true);
});

test('legacy offer, host send and terminal ACK loss never replay the prompt', async (t) => {
  const root = temp(t);
  const server = new MockGateway(snapshotFor(root));
  server.legacy = true;
  const job: Job = { ...makeJob(7), session: 'ses_existing', worktree: '/fixture/issue-7', kind: 'revise', pull: 40 };
  server.queue.push(job);
  let sends = 0;
  let reply: string | null = null;
  let now = Date.now();
  const host: Sessions = {
    async start() { assert.fail('a follow-up must not start another session'); },
    async send(id) { assert.equal(id, job.session); sends++; throw new Error('send response lost'); },
    async status(id) { assert.equal(id, job.session); return { status: 'idle' }; },
    async lastReply() { return { reply }; },
  };
  let worker = lan(root, server, host, basicWork, () => now);
  worker.bindings.record(job, job.session!, job.worktree!);
  server.loseOffer = true;
  await assert.rejects(worker.legacyTick(), /lost offer/);
  assert.equal(worker.journals.legacy.read(), null);
  await worker.legacyTick();
  assert.equal(sends, 1);
  now += 25_000;
  worker = lan(root, server, host, basicWork, () => now);
  await worker.legacyTick();
  assert.ok(server.running.has(job.id));
  reply = outcome(job, 'blocked');
  server.loseTerminal = true;
  await assert.rejects(worker.legacyTick(), /lost terminal/);
  assert.equal(worker.journals.legacy.read()?.terminalAttempted, true);
  worker = lan(root, server, host, basicWork, () => now);
  await worker.legacyTick();
  assert.equal(sends, 1);
  assert.equal(worker.journals.legacy.read(), null);
  assert.deepEqual(server.completed.get(job.id), { id: job.id, kind: 'blocked', reason: 'agent-blocked' });
  assert.equal(server.reports.filter((report) => report.kind === 'dispatch').length, 1);
});

test('a follow-up that becomes busy after the dispatch ACK is never sent or released while busy', async (t) => {
  const root = temp(t);
  const server = new MockGateway(snapshotFor(root));
  const job: Job = { ...makeJob(7), session: 'ses_existing', worktree: '/fixture/issue-7', kind: 'revise', pull: 40 };
  server.queue.push(job);
  let afterAck: Awaited<ReturnType<Sessions['status']>>['status'] = 'busy';
  let sends = 0;
  let prepared = false;
  const work = {
    ...basicWork,
    async prepare() { prepared = true; return job.worktree!; },
  };
  const host: Sessions = {
    async start() { assert.fail('follow-ups must not start a new session'); },
    async send() { sends++; return { sent: true }; },
    async status(id) {
      assert.equal(id, job.session);
      if (!server.running.get(job.id)?.dispatchRecorded) return { status: 'idle' };
      assert.equal(prepared, true);
      return { status: afterAck };
    },
    async lastReply() { assert.fail('a prompt that never sent has no current reply'); },
  };
  let now = Date.now();
  let worker = lan(root, server, host, work, () => now);
  worker.bindings.record(job, job.session!, job.worktree!);
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.equal(sends, 0);
  assert.deepEqual(server.reports.map(({ kind }) => kind), ['dispatch']);
  assert.ok(server.running.has(job.id));

  worker = lan(root, server, host, work, () => now);
  now += 4 * 60_000;
  afterAck = 'waiting';
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.deepEqual(worker.concurrent.attention, new TurnPaused('local-input'));
  assert.ok(server.running.has(job.id));
  afterAck = 'idle';
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.equal(sends, 0);
  assert.deepEqual(server.completed.get(job.id), { id: job.id, kind: 'blocked', reason: 'dispatch-unconfirmed' });
  assert.equal(worker.journals.turn(job.id).read(), null);
});

test('only the SDK session-not-found response proves absence; generic 404 and transport errors keep the slot', async (t) => {
  const root = temp(t);
  const gateway = new MockGateway(snapshotFor(root));
  const job: Job = { ...makeJob(7), session: 'ses_existing', worktree: '/fixture/issue-7',
    kind: 'revise', pull: 40, dispatchRecorded: true };
  gateway.running.set(job.id, job);
  let reply: 'transport' | 'route' | 'other' | 'missing' = 'transport';
  const sdk = createServer((req, res) => {
    assert.equal(req.url, SERVICE_HOST_PATH);
    req.resume();
    if (reply === 'transport') { res.destroy(); return; }
    res.statusCode = 404;
    if (reply === 'route') { res.end('Not Found'); return; }
    res.end(JSON.stringify({ error: { code: 'SESSION_FAILED',
      message: reply === 'missing' ? 'Session not found' : 'Session service unavailable' } }));
  });
  sdk.listen(0, '127.0.0.1');
  await once(sdk, 'listening');
  t.after(() => { sdk.close(); sdk.closeAllConnections(); });
  const { sessions } = createServiceHost({ env: {
    OPENCHAMBER_SERVICE_TOKEN: 'synthetic-service-token',
    [OPENCHAMBER_HOST_CALLBACK_URL_ENV]: `http://127.0.0.1:${(sdk.address() as AddressInfo).port}`,
  } });
  const worker = lan(root, gateway, sessions);
  worker.bindings.record(job, job.session!, job.worktree!);
  for (const failure of ['transport', 'route', 'other'] as const) {
    reply = failure;
    await worker.tick();
    await settle(() => !worker.concurrent.busy);
    assert.ok(gateway.running.has(job.id), failure);
    assert.deepEqual(gateway.reports, []);
  }
  reply = 'missing';
  await worker.tick();
  await settle(() => !worker.concurrent.busy);
  assert.deepEqual(gateway.completed.get(job.id), { id: job.id, kind: 'blocked', reason: 'session-unavailable' });
  assert.equal(worker.journals.turn(job.id).read(), null);
});

test('saved successful results verify the latest turn outcome unless an exact receipt already exists', async (t) => {
  for (const [name, kind, retry] of [
    ['different nonce invalidates captured changes', 'ready', 'different'],
    ['changed question invalidates the saved question', 'question', 'different'],
    ['same question remains reportable', 'question', 'same'],
    ['committed result needs no second host read', 'ready', 'complete'],
  ] as const) await t.test(name, async (t) => {
    const root = temp(t);
    const server = new MockGateway(snapshotFor(root));
    const job = makeJob(7);
    server.queue.push(job);
    const question = 'Should the cabin be round?';
    const questionReply = (text: string) => `DEVBOT_OUTCOME ${JSON.stringify({ turn: job.id, state: 'question', question: text })}`;
    let reply = kind === 'ready' ? outcome(job, kind) : questionReply(question);
    let statusReads = 0;
    let replyReads = 0;
    let captures = 0;
    const changes = [{ path: 'file.txt', contents: Buffer.from('captured change\n').toString('base64') }];
    const work = { ...basicWork, async collectChanges() { captures++; return changes; } };
    const host: Sessions = {
      async start(input) { return { sessionId: 'ses_result', directory: input.directory! }; },
      async send() { assert.fail('start has no existing session'); },
      async status() { statusReads++; return { status: 'idle' }; },
      async lastReply() { replyReads++; return { reply }; },
    };
    let worker = lan(root, server, host, work);
    if (retry === 'complete') server.loseTerminal = true;
    else server.terminalStatus = 'paused';
    await worker.tick();
    await settle(() => !worker.concurrent.busy);
    const saved = worker.journals.turn(job.id).read();
    assert.equal(saved?.result?.kind, kind);
    assert.equal(replyReads, kind === 'ready' ? 2 : 1, 'fresh results already verified their reply');
    const reads = { statusReads, replyReads };
    if (retry === 'different') reply = kind === 'ready'
      ? outcome(makeJob(8), 'ready') : questionReply('Should the cabin have windows?');
    server.terminalStatus = undefined;
    worker = lan(root, server, host, work);
    await worker.tick();
    await settle(() => !worker.concurrent.busy);
    if (retry === 'complete') assert.deepEqual({ statusReads, replyReads }, reads);
    else assert.equal(replyReads, reads.replyReads + 1);
    assert.deepEqual(server.completed.get(job.id), retry === 'different'
      ? { id: job.id, kind: 'blocked', reason: 'turn-uncertain' } : saved?.result);
    assert.equal(captures, kind === 'ready' ? 1 : 0);
    assert.equal(worker.journals.turn(job.id).read(), null);
  });
});

test('a legacy stale report survives ambiguous retries, restart and an empty poll', async (t) => {
  for (const lostReceipt of [false, true]) {
    await t.test(lostReceipt ? 'committed retry lost its receipt' : 'retry failed before committing', async (t) => {
      const root = temp(t);
      const server = new MockGateway(snapshotFor(root));
      server.legacy = true;
      const job = makeJob(7);
      server.queue.push(job);
      server.terminalStatus = 'stale';
      let starts = 0;
      const host: Sessions = {
        async start(input) { starts++; return { sessionId: 'ses_stale', directory: input.directory! }; },
        async send() { assert.fail('unexpected send'); },
        async status() { return { status: 'idle' }; },
        async lastReply() { return { reply: outcome(job, 'blocked') }; },
      };
      let worker = lan(root, server, host);
      await assert.rejects(worker.legacyTick(), new TurnPaused('reservation'));
      const recorded = server.running.get(job.id)!;
      assert.equal(worker.journals.legacy.read()?.terminalRejected, true);

      server.terminalStatus = undefined;
      server.failTerminal = !lostReceipt;
      server.loseTerminal = lostReceipt;
      await assert.rejects(worker.legacyTick(), lostReceipt ? /lost terminal/ : /terminal request failed/);
      assert.equal(server.completed.has(job.id), lostReceipt);
      server.running.delete(job.id);
      worker = lan(root, server, host);
      await assert.rejects(worker.legacyTick(), new TurnPaused('reservation'));
      assert.equal(worker.journals.legacy.read()?.terminalRejected, true);
      assert.equal(starts, 1);

      if (lostReceipt) {
        server.legacy = false;
        await worker.tick(); // An exact negotiated completion can settle the lost receipt.
        assert.equal(worker.journals.read().turns.size, 0);
      } else {
        server.running.set(job.id, recorded);
        await worker.legacyTick(); // A later explicit acceptance can also settle it.
      }
      assert.equal(worker.journals.legacy.read(), null);
      assert.equal(starts, 1);
      assert.deepEqual(server.completed.get(job.id), { id: job.id, kind: 'blocked', reason: 'agent-blocked' });
    });
  }
});
