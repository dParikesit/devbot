import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createServiceHost, readSessionEventRequest, SERVICE_HOST_PATH, ServiceHostError } from '@openchamber/sdk';
import { approvalPath, approvalProtocolHeader, approvalRequest } from '../src/approval-transport.ts';
import type { ApprovalRequest } from '../src/approval-transport.ts';
import { branchFor, parseJson } from '../src/common.ts';
import type { Job, Report } from '../src/common.ts';
import { digest } from '../src/control.ts';
import type { WorkerSnapshot } from '../src/control.ts';
import { turnNext, turnProtocolHeader, turnReport } from '../src/turn-protocol.ts';
import { approvalOptInSchema, loadApprovalOptIn, RemoteApprovals, WorkerApprovals } from '../src/worker/approvals.ts';
import { ConcurrentWorker } from '../src/worker/concurrent.ts';
import { newTurn, TurnJournals } from '../src/worker/journal.ts';
import type { State } from '../src/worker/journal.ts';
import { observeTurn, RemoteGateway, Runner, SessionBindings } from '../src/worker/runner.ts';
import type { Sessions } from '../src/worker/runner.ts';

const scope = { gateway: 'https://gateway.example.test', instance: 'lan' };
const bootstrap = { ...scope, token: 'fixture-token', selection: { model: 'fixture/model' } };
const repo = 'fixture/rocket';
const route = '1'.repeat(64);
const revision = '2'.repeat(64);
const priv = 'perm_lan_private';
const dispatched = 1_780_000_000_000;
const now = dispatched + 1_000;
const turnEnd = dispatched + 180_000;
const boot = randomUUID();
const consent = approvalOptInSchema.parse({ ...scope, generation: randomUUID(), dedicatedSessions: true,
  repositories: [{ repo, route, policyRevision: revision, policyGeneration: randomUUID() }] });
const job = (issue: number): Job => ({
  id: randomUUID(), repo, issue, route, branch: branchFor(issue), base: 'main',
  rootSha: 'a'.repeat(40), expected: 'a'.repeat(40), pull: null, session: null, worktree: null,
  kind: 'start', text: 'untrusted task secret', clean: true,
});
const active = (job: Job): State => ({
  ...newTurn(job, now), mode: 'active', dispatched, bound: true, dispatchConfirmed: true,
  session: `ses_${job.issue}`, worktree: `/lan/private/${job.issue}`,
});
const enroll = (worker: WorkerApprovals, state: State) => {
  const beforeBound: State = { ...state, mode: 'dispatching', bound: false, session: null };
  worker.enroll(beforeBound, turnEnd);
  if (beforeBound.approval) state.approval = beforeBound.approval;
};
const temp = (t: TestContext) => {
  const root = mkdtempSync('/tmp/opencode/devbot-approval-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const callback = (s: State, fields: Record<string, unknown> = {}, content: Record<string, unknown> = {}) => readSessionEventRequest(JSON.stringify({
  v: 1, requestId: 'delivery_id',
  event: { type: 'permission-asked', id: randomUUID(), at: now, session: { id: s.session, parentId: null },
    project: { directory: s.worktree }, linked: [], permission: { requestId: priv }, ...fields },
  content: { type: fields.type ?? 'permission-asked', sessionTitle: `Devbot ${s.job.repo} #${s.job.issue} [${s.job.id}]`,
    action: 'untrusted tool', resources: ['untrusted arguments'], message: 'untrusted details', ...content },
}))!;
const claimed = (request: Extract<ApprovalRequest, { kind: 'check' }>, decision = 'allow') => ({
  status: 'claimed', checkId: request.checkId, claimExpiresAt: request.claimBy, answer: { ...request.offer, decision },
});
const record = (requests: ApprovalRequest[], result: (request: Extract<ApprovalRequest, { kind: 'check' }>) => unknown) =>
  async (request: ApprovalRequest) => {
    requests.push(approvalRequest.parse(request));
    return request.kind === 'check' ? result(request) : { status: 'recorded' };
  };
const noWork = {
  async prepare() { assert.fail('must not start another turn'); },
  async collectChanges() { assert.fail('must not capture changes'); },
};

test('missing local consent or answers grant stays off; consent is private and tied to the exact scope', (t) => {
  const root = temp(t);
  const file = path.join(root, 'github-approvals-v1.json');
  assert.equal(loadApprovalOptIn(root, scope), null);
  writeFileSync(file, JSON.stringify(consent), { mode: 0o600 });
  assert.deepEqual(loadApprovalOptIn(root, scope), consent);
  assert.equal(loadApprovalOptIn(root, { ...scope, gateway: 'https://other.example.test' }), null);
  assert.equal(loadApprovalOptIn(root, { ...scope, instance: 'other' }), null);
  assert.equal(approvalOptInSchema.safeParse({ ...consent, dedicatedSessions: false }).success, false);
  chmodSync(file, 0o644);
  assert.equal(loadApprovalOptIn(root, scope), null);
  const s = active(job(1));
  const host = async () => { assert.fail('must not answer'); };
  const gateway = async () => { assert.fail('must not poll approvals'); };
  for (const worker of [
    new WorkerApprovals(scope, () => consent, undefined, gateway),
    new WorkerApprovals(scope, () => null, host, gateway),
    new WorkerApprovals(scope, () => ({ ...consent, repositories: [{ ...consent.repositories[0], route: 'b'.repeat(64) }] }), host, gateway),
  ]) {
    enroll(worker, s);
    assert.equal(worker.observe(s, callback(s)), false);
    assert.equal(s.approval, undefined);
  }
});

test('legacy runner keeps normal input waiting and does not enroll or poll approvals', async (t) => {
  const root = temp(t);
  const j = job(1);
  const journal = new TurnJournals(root, scope).legacy;
  const reports: Report[] = [];
  const host: Sessions = {
    async start() { return { sessionId: 'ses_1', directory: '/lan/private/1' }; },
    async send() { assert.fail('no send'); },
    async status() { return { status: 'waiting' }; },
    async lastReply() { assert.fail('no reply while waiting'); },
  };
  const worker = new WorkerApprovals(scope, () => consent, async () => assert.fail('no answer'),
    async () => assert.fail('no approval transport'), () => now);
  const runner = new Runner(journal, {
    async next() { return { ...j, dispatchRecorded: reports.some((r) => r.kind === 'dispatch') }; },
    async report(report) { reports.push(report); return 'accepted'; },
  }, host, { ...noWork, async prepare() { return '/lan/private/1'; } }, { model: 'fixture/model', turnMinutes: 3 }, () => now, worker);
  await runner.tick();
  const state = journal.read()!;
  assert.equal(state.approval, undefined);
  runner.observe(callback(state));
  await assert.rejects(runner.tick(), /turn-local-input/);
  assert.deepEqual(reports.map((r) => r.kind), ['dispatch', 'bound']);
});

test('only a genuine parsed callback for the exact active, bound fresh turn is captured, with private fields in the journal', (t) => {
  const root = temp(t);
  const state = active(job(1));
  const worker = new WorkerApprovals(scope, () => consent, async () => assert.fail('no answer'), undefined, () => now, boot);
  enroll(worker, state);
  const journals = new TurnJournals(root, scope);
  journals.migrate();
  const journal = journals.turn(state.job.id);
  for (const event of [
    callback(state, { at: now + 1 }), callback(state, { at: dispatched - 1 }), callback(state, { permission: undefined }),
    callback(state, { session: { id: state.session, parentId: 'ses_parent' } }),
    callback(state, { session: { id: 'ses_other', parentId: null } }),
    callback(state, { project: { directory: '/lan/private/other' } }),
    callback(state, { type: 'question-asked', question: { kind: 'form', id: 'form_fake' } }),
    callback(state, {}, { sessionTitle: 'wrong turn' }),
  ]) assert.equal(worker.observe(state, event), false);
  assert.equal(worker.observe({ ...state, bound: false }, callback(state)), false);
  assert.equal(worker.observe({ ...state, mode: 'dispatching' }, callback(state)), false);
  assert.equal(worker.observe({ ...state, dispatchConfirmed: false }, callback(state)), false);
  journal.write(state);
  observeTurn(journal, callback(state), worker);
  const saved = journal.read()!.approval!.outstanding!;
  assert.deepEqual(saved.pending, { phase: 'open', requestId: priv });
  assert.match(saved.offer.ref, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(saved.offer.expiresAt, turnEnd);
  assert.equal(statSync(path.join(root, 'turns-v1', `${state.job.id}.json`)).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(path.join(root, 'turns-v1', `${state.job.id}.json`), 'utf8'), /untrusted (tool|details|arguments)/);
  observeTurn(journal, callback(state), worker);
  assert.equal(journal.read()?.approval?.outstanding?.offer.ref, saved.offer.ref);
});

test('an in-memory runner cannot offer a callback whose durable journal write failed', async () => {
  const s = active(job(1));
  const worker = new WorkerApprovals(scope, () => consent, async () => assert.fail('no native answer'),
    async () => assert.fail('unpersisted approval must not reach the gateway'), () => now, boot);
  enroll(worker, s);
  const runner = new Runner({
    read: () => structuredClone(s),
    write: () => { throw new Error('journal write failed'); },
  }, { async report() { assert.fail('waiting turn must not report'); } }, {
    async start() { assert.fail('no replay'); }, async send() { assert.fail('no replay'); },
    async status() { return { status: 'waiting' }; }, async lastReply() { assert.fail('no reply while waiting'); },
  }, noWork, { model: 'fixture/model', turnMinutes: 3 }, () => now, worker);
  assert.throws(() => runner.observe(callback(s)), /journal write failed/);
  await runner.advance(true);
});

test('only exact fresh claims reach the native SDK, with allow once and deny and no text or private ID on transport', async (t) => {
  const root = temp(t);
  const native: unknown[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    native.push({ path: req.url, auth: req.headers.authorization, payload: parseJson(Buffer.concat(chunks)) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: { answered: true } }));
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sdk = createServiceHost({ env: { OPENCHAMBER_SERVICE_TOKEN: 'mock-host-token',
    OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } });
  const journals = new TurnJournals(root, scope);
  journals.migrate();
  for (const [index, decision] of ['allow', 'deny'].entries()) {
    const requests: ApprovalRequest[] = [];
    const s = active(job(index + 1));
    const journal = journals.turn(s.job.id);
    let mutate = (request: Extract<ApprovalRequest, { kind: 'check' }>) => claimed(request, decision);
    const worker = new WorkerApprovals(scope, () => consent, async (...input) => {
      assert.equal(journal.read()?.approval?.outstanding?.pending.phase, 'attempted');
      return sdk.sessions.answerPermission(...input);
    }, record(requests, (r) => mutate(r)), () => now, boot);
    enroll(worker, s);
    assert.equal(worker.observe(s, callback(s)), true);
    const save = () => journal.write(s);
    save();
    for (const fields of [
      { ref: 'a'.repeat(32) }, { session: 'ses_wrong' }, { issue: 99 }, { id: randomUUID() }, { route: 'f'.repeat(64) },
      { policyRevision: 'f'.repeat(64) }, { policyGeneration: randomUUID() }, { instance: 'other' }, { expiresAt: turnEnd - 1 },
    ]) {
      mutate = (r) => ({ ...claimed(r), answer: { ...r.offer, decision, ...fields } });
      await worker.check(s, save);
    }
    for (const fields of [{ checkId: randomUUID() }, { claimExpiresAt: now }, { claimExpiresAt: now + 10_001 }]) {
      mutate = (r) => ({ ...claimed(r, decision), ...fields });
      await worker.check(s, save);
    }
    assert.equal(native.length, index);
    mutate = (r) => claimed(r, decision);
    await worker.check(s, save);
    assert.deepEqual(native[index], { path: SERVICE_HOST_PATH, auth: 'Bearer mock-host-token',
      payload: { method: 'sessions.answerPermission', input: { sessionId: s.session, requestId: priv, decision } } });
    assert.equal(journal.read()?.approval?.lastReceipt?.outcome, 'answered');
    assert.equal(worker.observe(s, callback(s)), false);
    assert.doesNotMatch(JSON.stringify(requests), /perm_lan_private|\/lan\/private|untrusted|mock-host-token/);
  }
});

test('local revocation during a pending claim and process restart cancel unattempted offers durably', async (t) => {
  const root = temp(t);
  const journals = new TurnJournals(root, scope);
  journals.migrate();
  const requests: ApprovalRequest[] = [];
  let enabled: typeof consent | null = consent;
  const answer = async () => assert.fail('no native call after revocation or restart');
  const s = active(job(1));
  const channel = record(requests, (r) => { enabled = null; return claimed(r); });
  const worker = new WorkerApprovals(scope, () => enabled, answer, channel, () => now, boot);
  const journal = journals.turn(s.job.id);
  enroll(worker, s);
  worker.observe(s, callback(s));
  await worker.check(s, () => journal.write(s));
  assert.equal(journal.read()?.approval?.closed, true);
  enabled = consent;
  assert.equal(worker.observe(s, callback(s, { permission: { requestId: 'perm_new' } })), false);
  assert.deepEqual(requests.map((r) => r.kind), ['check', 'cancel']);
  const second = active(job(2));
  enroll(worker, second);
  worker.observe(second, callback(second));
  const secondJournal = journals.turn(second.job.id);
  secondJournal.write(second);
  const resumed = secondJournal.read()!;
  const restarted = new WorkerApprovals(scope, () => consent, answer, channel, () => now, randomUUID());
  await restarted.flush(resumed, () => secondJournal.write(resumed));
  assert.equal(secondJournal.read()?.approval?.closed, true);
  assert.equal(requests.at(-1)?.kind, 'cancel');
  assert.equal(restarted.observe(resumed, callback(resumed)), false);
});

test('a lost claim response or a finished session does not authorize a later native answer', async () => {
  for (const race of ['lost', 'finished']) {
    const s = active(job(1));
    let checks = 0;
    const requests: ApprovalRequest[] = [];
    const worker = new WorkerApprovals(scope, () => consent, async () => assert.fail('no native answer'), async (r) => {
      requests.push(r);
      if (r.kind !== 'check') return { status: 'recorded' };
      if (race === 'finished') {
        worker.observe(s, callback(s, { type: 'turn-finished', permission: undefined }));
        return claimed(r);
      }
      if (checks++ === 0) throw new Error('lost claim response');
      return { status: 'closed' };
    }, () => now, boot);
    enroll(worker, s);
    worker.observe(s, callback(s));
    if (race === 'lost') await assert.rejects(worker.check(s, () => undefined), /lost claim response/);
    await worker.check(s, () => undefined);
    assert.equal(s.approval?.outstanding, undefined);
    assert.deepEqual(requests.map((r) => r.kind), race === 'lost' ? ['check', 'check', 'cancel'] : ['check', 'cancel']);
  }
});

test('lost native and gateway receipts are recoverable without a second host call; crash at attempted is ambiguous', async (t) => {
  const root = temp(t);
  const journals = new TurnJournals(root, scope);
  journals.migrate();
  const requests: ApprovalRequest[] = [];
  const s = active(job(1));
  const journal = journals.turn(s.job.id);
  let calls = 0;
  const worker = new WorkerApprovals(scope, () => consent, async () => { calls++; throw new ServiceHostError('lost reply', 'HOST_UNAVAILABLE', 0); },
    async (r) => {
      requests.push(r);
      if (r.kind === 'check') return claimed(r);
      throw new Error('lost gateway ACK');
    }, () => now, boot);
  enroll(worker, s);
  worker.observe(s, callback(s));
  const save = () => journal.write(s);
  await assert.rejects(worker.check(s, save), /lost gateway ACK/);
  assert.equal(journal.read()?.approval?.uncertain, true);
  assert.equal(journal.read()?.approval?.outstanding?.pending.phase, 'receipt');
  const resumed = journal.read()!;
  const restarted = new WorkerApprovals(scope, () => null, undefined, record(requests, () => assert.fail('no further check')),
    () => now, randomUUID());
  await restarted.flush(resumed, () => journal.write(resumed));
  assert.equal(calls, 1);
  assert.deepEqual(requests.slice(1), [requests[1], requests[1]]);
  assert.equal(journal.read()?.approval?.lastReceipt?.outcome, 'uncertain');
  const crashed = active(job(2));
  enroll(worker, crashed);
  worker.observe(crashed, callback(crashed));
  crashed.approval!.outstanding!.pending = { phase: 'attempted', checkId: randomUUID() };
  await restarted.flush(crashed, () => undefined);
  assert.equal(crashed.approval?.lastReceipt?.outcome, 'uncertain');
  assert.equal(calls, 1);
});

test('a local race and missing native permission produce distinct fixed receipts without retry', async () => {
  for (const [status, code, outcome] of [
    [404, 'SESSION_FAILED', 'not-pending'], [403, 'HOST_FORBIDDEN', 'refused'], [404, 'HOST_UNAVAILABLE', 'uncertain'],
  ] as const) {
    const s = active(job(1));
    let calls = 0;
    const worker = new WorkerApprovals(scope, () => consent, async () => { calls++; throw new ServiceHostError('private details', code, status); },
      record([], (r) => claimed(r)), () => now, boot);
    enroll(worker, s);
    worker.observe(s, callback(s));
    await worker.check(s, () => undefined);
    await worker.check(s, () => undefined);
    assert.equal(calls, 1);
    assert.equal(s.approval?.lastReceipt?.outcome, outcome);
  }
});

test('the isolated HTTP channel uses the authenticated scope, snapshot and version; old gateway and altered replies fail closed', async () => {
  const s = active(job(1));
  const requests: ApprovalRequest[] = [];
  let response = (r: ApprovalRequest) => Response.json(r.kind === 'check' ? claimed(r) : { status: 'recorded' },
    { headers: { [approvalProtocolHeader]: '1' } });
  const gateway = new RemoteApprovals(bootstrap, revision, async (url, init) => {
    assert.equal(String(url), `${scope.gateway}${approvalPath}`);
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-store');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${bootstrap.token}`);
    assert.equal(headers.get('x-devbot-instance'), scope.instance);
    assert.equal(headers.get('x-devbot-config'), revision);
    assert.equal(headers.get(approvalProtocolHeader), '1');
    assert.equal(headers.get(turnProtocolHeader), null);
    const request = approvalRequest.parse(parseJson(String(init?.body)));
    requests.push(request);
    return response(request);
  });
  const worker = new WorkerApprovals(scope, () => consent, async () => assert.fail('no native call'), gateway.send, () => now, boot);
  enroll(worker, s);
  worker.observe(s, callback(s));
  response = () => Response.json({ status: 'waiting' }); // no protocol echo
  await assert.rejects(worker.check(s, () => undefined), /approval-channel-unavailable/);
  response = () => new Response(null, { status: 404 });
  await worker.check(s, () => undefined);
  assert.equal(s.approval?.outstanding, undefined);
  assert.deepEqual(requests.map((r) => r.kind), ['check', 'check', 'cancel']);
});

test('concurrent waiting and ambiguous turns keep their reservations without redispatch or publication', async (t) => {
  const root = temp(t);
  const journals = new TurnJournals(root, scope);
  const jobs = [job(1), job(2)];
  const offered = jobs.map((value) => ({ ...value, dispatchRecorded: false }));
  const dispatched = new Set<string>();
  const started: string[] = [];
  const reservations: string[][] = [];
  const checks = new Set<string>();
  const native: string[] = [];
  const receipts: string[] = [];
  const workerApprovals = new WorkerApprovals(scope, () => consent, async (session) => {
    native.push(session);
    throw new ServiceHostError('lost reply', 'HOST_UNAVAILABLE', 0);
  }, async (r) => {
    if (r.kind === 'check') {
      checks.add(r.offer.id);
      return r.offer.id === jobs[0].id ? { status: 'waiting' } : claimed(r);
    }
    if (r.kind === 'receipt') receipts.push(r.outcome);
    return { status: 'recorded' };
  }, () => now, boot);
  const snapshot: WorkerSnapshot = { version: 2, instance: scope.instance, revision: '', ...bootstrap.selection, turnMinutes: 3,
    pollSeconds: 3, repositories: [{ name: repo, route, local: '/lan/nobody', worktreeRoot: 'default', sshIdentity: 'none' }] };
  snapshot.revision = digest(snapshot);
  const gateway = new RemoteGateway(bootstrap, new SessionBindings(root, scope), async (url, init) => {
    const respond = (body: unknown) => Response.json(body, { headers: { [turnProtocolHeader]: '1' } });
    if (String(url).endsWith('/config')) return respond(snapshot);
    if (String(url).endsWith(turnReport)) {
      const report = JSON.parse(String(init?.body)) as Report;
      assert.ok(report.kind === 'dispatch' || report.kind === 'bound', 'waiting must not report a terminal result');
      if (report.kind === 'dispatch') dispatched.add(report.id);
      return respond({ status: 'accepted' });
    }
    assert.ok(String(url).endsWith(turnNext));
    const { owned } = JSON.parse(String(init?.body)) as { owned: string[] };
    reservations.push(owned);
    return respond({ turns: owned.map((id) => ({ id, status: 'running', dispatchRecorded: dispatched.has(id) })),
      job: offered.shift() ?? null, cleanup: null });
  });
  await gateway.refresh();
  const worker = new ConcurrentWorker({
    async start(input) {
      assert.ok(input.title);
      assert.ok(!started.includes(input.title), 'no replay');
      started.push(input.title);
      return { sessionId: `ses_${started.length}`, directory: input.directory! };
    },
    async send() { assert.fail('no replay'); },
    async status() { return { status: 'waiting' }; }, async lastReply() { assert.fail('no reply while waiting'); },
  }, () => now);
  const work = { ...noWork, async prepare(job: Job) { return `/lan/private/${job.issue}`; } };
  const tick = async () => {
    await worker.tick(journals, gateway, work, snapshot, workerApprovals);
    for (let tries = 0; worker.busy && tries < 100; tries++) await setTimeout(5);
    assert.equal(worker.busy, false);
  };
  await tick();
  await tick();
  for (const state of journals.read().turns.values()) {
    assert.equal(state.bound, true);
    assert.ok(state.approval);
    worker.observe(journals, callback(state), workerApprovals);
  }
  await tick();
  await tick();
  assert.equal(checks.size, 2);
  assert.deepEqual(native, ['ses_2']);
  assert.deepEqual(receipts, ['uncertain']);
  assert.equal(journals.read().turns.size, 2);
  assert.deepEqual(reservations.map((inventory) => inventory.length), [0, 1, 2, 2]);
});
