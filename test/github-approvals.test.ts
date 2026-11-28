import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createServiceHost, readSessionEventRequest, SERVICE_HOST_PATH } from '@openchamber/sdk';
import { approvalPath, approvalPolicyPins, approvalProtocolHeader } from '../src/approval-transport.ts';
import type { ApprovalRequest } from '../src/approval-transport.ts';
import type { Job } from '../src/common.ts';
import { parseGatewayToml } from '../src/gateway/config.ts';
import { Engine } from '../src/gateway/engine.ts';
import { GitHubApp } from '../src/gateway/github.ts';
import { gatewayServer } from '../src/gateway/http.ts';
import { Store } from '../src/gateway/store.ts';
import { approvalOptInSchema, RemoteApprovals, WorkerApprovals } from '../src/worker/approvals.ts';
import { ConcurrentWorker } from '../src/worker/concurrent.ts';
import { TurnJournals } from '../src/worker/journal.ts';
import { RemoteGateway, SessionBindings } from '../src/worker/runner.ts';
import { configToml, rootSha, temp, workerSecret } from './fixtures.ts';

const repository = { id: 45, full_name: 'Orion/Rocket' };
const installation = { id: 123 };
const writer = { id: 202, login: 'tool-operator', type: 'User' };
const maintainer = { id: 303, login: 'maintainer', type: 'User' };
const hookKey = 'synthetic-approval-webhook-key';
const hostToken = 'fixture-native-secret-bearer';
const callbackSecret = 'fixture-never-leaves-the-LAN';
const origin = 'https://approval-gateway.example.test';
const instance = 'openchamber';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const secondInstanceToken = Buffer.from('8e1250a14157c58d526135debd2fbaf63ab4633a2154f0594d09bacaf39a5a07', 'hex').toString('base64url');
const toml = (repo = true, worker = true, epoch?: string) =>
  configToml.replace('[repo.Orion.Rocket]', `maxConcurrentTurns = 2
githubApprovals = ${worker}
[instances.other]
token = "${secondInstanceToken}"
model = "test/model"
githubApprovals = true
[repo.Orion.Rocket]`) + `
githubApprovals = ${repo}
approvalOperatorIds = [${writer.id}]
actors = ["maintainer"] # approvals deliberately use an independent allowlist
${epoch ? `approvalEpoch = "${epoch}"` : ''}
`;
const issueIdentity = (number: number) => ({ number, id: 10_000 + number, node_id: `I_kw_fixture_${number}` });
const closeServer = (server: Server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
const listen = async (server: Server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

type Comment = {
  id: number; node_id: string; issue_url: string; user: typeof writer; body: string;
  performed_via_github_app?: unknown; created_at: string; updated_at: string;
};

async function fixture(t: TestContext, initial = toml()) {
  const root = temp('approval-e2e', t);
  const data = path.join(root, 'lan');
  mkdirSync(data, { mode: 0o700 });
  const db = path.join(root, 'gateway.sqlite');
  let time = Date.now();
  const now = () => time;
  const writes: { issue: number; body: string }[] = [];
  const githubTraffic: unknown[] = [];
  const gatewayTraffic: ApprovalRequest[] = [];
  const workerBodies: string[] = [];
  const nativeCalls: { sessionId: string; requestId: string; decision: string }[] = [];
  const sessions = new Map<string, { status: string; path: string; title: string; pending?: string }>();
  const issues = new Map<number, boolean>([[7, true], [8, true], [9, true]]);
  const comments = new Map<number, Comment>();
  const edited = new Set<number>();
  let access: unknown = { permission: 'read', user: writer };
  let graphChange: Record<string, unknown> = {};
  let lostReceipt = false;
  let lostClaim = false;
  let loseNative = false;
  let starts = 0;
  let nextComment = 5_000_000_000;

  const github = new GitHubApp(42, privateKey, 'my-devbot[bot]', async (input, init) => {
    const url = new URL(String(input));
    const hdr = new Headers(init?.headers);
    const content = init?.body ? JSON.parse(String(init.body)) : null;
    githubTraffic.push({ url: String(url), content });
    assert.equal(url.origin, 'https://api.github.com');
    const respond = (value: unknown) => Response.json(value);
    if (url.pathname === '/app/installations/123/access_tokens') {
      assert.match(hdr.get('authorization')!, /^Bearer ey/);
      assert.deepEqual(content.repository_ids, [45]);
      return respond({ token: 'mock-only-installation-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(hdr.get('authorization'), 'Bearer mock-only-installation-token');
    if (url.pathname === '/graphql') {
      assert.match(content.query, /IssueComment.*\{|lastEditedAt/s);
      assert.equal(hdr.get('x-github-next-global-id'), '1');
      const comment = [...comments.values()].find((c) => c.node_id === content.variables.id);
      if (!comment) return respond({ data: { node: null } });
      const number = Number(comment.issue_url.split('/').at(-1));
      return respond({ data: { node: { __typename: 'IssueComment', id: comment.node_id, body: comment.body,
        lastEditedAt: edited.has(comment.id) ? comment.created_at : null, includesCreatedEdit: edited.has(comment.id),
        issue: { id: issueIdentity(number).node_id, number, state: issues.get(number) ? 'OPEN' : 'CLOSED',
          repository: { nameWithOwner: repository.full_name } }, ...graphChange } } });
    }
    assert.ok(url.pathname.startsWith('/repos/orion/rocket'));
    const sub = url.pathname.replace('/repos/orion/rocket', '');
    if (!sub) return respond({ ...repository, default_branch: 'main' });
    if (sub === '/git/ref/heads/main') return respond({ ref: 'refs/heads/main', object: { type: 'commit', sha: rootSha } });
    if (sub === '/collaborators/maintainer/permission') return respond({ permission: 'admin', user: maintainer });
    if (sub === '/collaborators/tool-operator/permission') return respond(access);
    const cid = /^\/issues\/comments\/(\d+)$/.exec(sub);
    if (cid) return respond(comments.get(Number(cid[1])) ?? null);
    const issue = /^\/issues\/(\d+)(\/comments)?$/.exec(sub);
    if (issue && issue[2]) {
      const number = Number(issue[1]);
      if (init?.method === 'POST') {
        writes.push({ issue: number, body: content.body });
        return respond({});
      }
      return respond(writes.filter((x) => x.issue === number).map((x) => ({ body: x.body, user: { login: 'my-devbot[bot]' } })));
    }
    if (issue) {
      const number = Number(issue[1]);
      return respond({ ...issueIdentity(number), state: issues.get(number) ? 'open' : 'closed', labels: [{ name: 'devbot' }] });
    }
    assert.fail(`unexpected mock GitHub path ${sub}`);
  });

  let store: Store, engine: Engine, gateway: Server, gatewayOrigin: string;
  const restart = async (raw: string) => {
    if (gateway) { await closeServer(gateway); store.close(); }
    store = new Store(db);
    engine = new Engine(store, parseGatewayToml(raw), github, now, () => {});
    gateway = gatewayServer(engine, hookKey);
    gatewayOrigin = await listen(gateway);
  };
  await restart(initial);
  t.after(async () => { await closeServer(gateway); store.close(); });

  const host = createServer(async (req, res) => {
    assert.equal(req.url, SERVICE_HOST_PATH);
    assert.equal(req.headers.authorization, `Bearer ${hostToken}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { method, input } = JSON.parse(Buffer.concat(chunks).toString());
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (method === 'status.set') return send(200, { result: {} });
    if (method === 'sessions.start') {
      const sessionId = `ses_e2e_${++starts}`;
      sessions.set(sessionId, { status: 'waiting', path: input.directory, title: input.title });
      return send(200, { result: { sessionId, directory: input.directory } });
    }
    const session = sessions.get(input.sessionId);
    assert.ok(session);
    if (method === 'sessions.status') return send(200, { result: { status: session.status } });
    if (method === 'sessions.lastReply') return send(200, { result: { reply: null } });
    assert.equal(method, 'sessions.answerPermission');
    assert.deepEqual(Object.keys(input).sort(), ['decision', 'requestId', 'sessionId']);
    nativeCalls.push(input);
    if (session.pending !== input.requestId) return send(404, { error: { code: 'SESSION_FAILED', message: 'Permission request not found' } });
    session.pending = undefined;
    if (loseNative) { loseNative = false; return res.destroy(); }
    return send(200, { result: { answered: true } });
  });
  const hostOrigin = await listen(host);
  t.after(() => closeServer(host));
  const sdk = createServiceHost({ env: { OPENCHAMBER_SERVICE_TOKEN: hostToken, OPENCHAMBER_HOST_CALLBACK_URL: hostOrigin } });

  const bootstrap = { gateway: origin, instance, token: workerSecret, selection: { model: 'test/model', agent: 'devbot-builder' } };
  const fetcher: typeof fetch = async (url, init) => {
    const remote = new URL(String(url));
    assert.equal(remote.origin, origin);
    if (init?.body) workerBodies.push(String(init.body));
    const response = await fetch(`${gatewayOrigin}${remote.pathname}${remote.search}`, init);
    if (remote.pathname === approvalPath) {
      const request = JSON.parse(String(init?.body));
      gatewayTraffic.push(request);
      if (request.kind === 'receipt' && lostReceipt) {
        lostReceipt = false;
        await response.body?.cancel();
        throw new Error('simulated receipt response loss');
      }
      if (request.kind === 'check' && lostClaim && (await response.clone().json()).status === 'claimed') {
        lostClaim = false;
        await response.body?.cancel();
        throw new Error('simulated claim response loss');
      }
    }
    return response;
  };
  const journals = new TurnJournals(data, bootstrap);
  const connect = async () => {
    const remote = new RemoteGateway(bootstrap, new SessionBindings(data, bootstrap), fetcher);
    const snapshot = await remote.refresh();
    return { remote, snapshot };
  };
  const request = async (value: unknown, opts: { token?: string; instance?: string; version?: string; snapshot?: string } = {}) => {
    const id = opts.instance ?? instance;
    return await fetch(`${gatewayOrigin}${approvalPath}`, { method: 'POST', headers: {
      'content-type': 'application/json', authorization: `Bearer ${opts.token ?? workerSecret}`, 'x-devbot-instance': id,
      [approvalProtocolHeader]: opts.version ?? '1',
      'x-devbot-config': opts.snapshot ?? engine.config.instances.get(id)!.snapshot.revision,
    }, body: JSON.stringify(value) });
  };
  const pins = async () => approvalPolicyPins.parse(await (await request({ kind: 'policies' })).json()).repositories;
  const initialPins = await pins();
  const optIn = initialPins.length ? approvalOptInSchema.parse({ gateway: origin, instance, generation: randomUUID(),
    dedicatedSessions: true, repositories: initialPins }) : null;
  const boot = randomUUID();
  const worker = new ConcurrentWorker(sdk.sessions, now);
  const approvals = (revision?: string, bootId = boot, answers = true) => new WorkerApprovals(bootstrap, () => optIn,
    answers ? sdk.sessions.answerPermission : undefined, revision ? new RemoteApprovals(bootstrap, revision, fetcher).send : undefined,
    now, bootId);
  const tick = async (workerBoot = boot, answers = true) => {
    const { remote, snapshot } = await connect();
    await worker.tick(journals, remote, {
      async prepare(job: Job) { return `/mock-only/issue-${job.issue}`; },
      async collectChanges() { assert.fail('no agent file operations expected'); },
    }, snapshot, approvals(snapshot.revision, workerBoot, answers));
    for (let tries = 0; worker.busy && tries < 300; tries++) await setTimeout(5);
    assert.equal(worker.busy, false);
  };
  const tickGateway = async (n = 1) => {
    time = Math.max(time, Date.now());
    for (let i = 0; i < n; i++) await engine.tick();
  };
  const webhook = async (event: string, value: unknown, valid = true, delivery: string = randomUUID()) => {
    const raw = JSON.stringify(value);
    const signature = createHmac('sha256', valid ? hookKey : 'wrong-key').update(raw).digest('hex');
    return fetch(`${gatewayOrigin}/github/webhook`, { method: 'POST', headers: { 'content-type': 'application/json',
      'x-github-delivery': delivery, 'x-github-event': event, 'x-hub-signature-256': `sha256=${signature}` }, body: raw });
  };
  const label = async (number: number, identity = issueIdentity(number)) => {
    const res = await webhook('issues', { action: 'labeled', sender: maintainer, repository, installation,
      label: { name: 'devbot' }, issue: { ...identity, number, state: 'open', title: `Issue ${number}`, body: 'Fixture task.' } });
    assert.equal(res.status, 202);
    await tickGateway();
  };
  const states = () => new Map([...journals.read().turns.values()].map((s) => [s.job.issue, s]));
  const capture = (number: number, event: Record<string, unknown> = {}) => {
    const state = states().get(number)!;
    assert.ok(state.bound);
    const session = sessions.get(state.session!)!;
    session.pending = `perm_${callbackSecret}_${number}`;
    const callback = readSessionEventRequest(JSON.stringify({ v: 1, requestId: 'sdk-event', event: {
      type: 'permission-asked', id: randomUUID(), at: time, session: { id: state.session, parentId: null },
      project: { directory: session.path }, linked: [], permission: { requestId: session.pending }, ...event,
    }, content: { type: event.type ?? 'permission-asked', sessionTitle: session.title, action: callbackSecret,
      resources: [callbackSecret], message: callbackSecret } }))!;
    worker.observe(journals, callback, approvals());
  };
  const register = async (number = 7) => {
    await label(number);
    await tick();
    capture(number);
    await tick();
    await tickGateway(8);
    const state = states().get(number)!;
    assert.ok(state.approval?.outstanding?.offer);
    const offer = state.approval.outstanding.offer;
    assert.equal(writes.filter((w) => w.issue === number && w.body.includes(`${offer.ref}`)).length, 1);
    return offer;
  };
  const comment = (number: number, ref: string, decision = 'approve', author = writer) => {
    const id = nextComment++;
    const createdAt = new Date(Math.floor(time / 1000) * 1000).toISOString().replace('.000', '');
    const result: Comment = { id, node_id: `IC_kw_fixture_${id}`, user: author, body: `@my-devbot ${decision} ${ref}`,
      issue_url: `https://api.github.com/repos/${repository.full_name}/issues/${number}`,
      performed_via_github_app: null, created_at: createdAt, updated_at: createdAt };
    comments.set(id, result);
    return result;
  };
  const sendComment = (number: number, comment: Comment, fields: Record<string, unknown> = {}, valid = true, delivery?: string) =>
    webhook('issue_comment', { action: 'created', repository, installation, issue: issueIdentity(number), sender: comment.user,
      comment, ...fields }, valid, delivery);
  const row = (ref: string) => store.db.prepare('SELECT state,check_id,decision,outcome FROM permission_approvals WHERE ref=?').get(ref);
  return {
    request, pins, restart, label, register, capture, tick, tickGateway, states, row, webhook, sendComment, comment, edited,
    writes, nativeCalls, sessions, issues, githubTraffic, gatewayTraffic, workerBodies,
    currentStore: () => store, starts: () => starts,
    setAccess(value: unknown) { access = value; }, graph(value: Record<string, unknown>) { graphChange = value; },
    wait(ms: number) { time += ms; },
    loseReceipt() { lostReceipt = true; }, loseClaim() { lostClaim = true; }, loseNative() { loseNative = true; },
  };
}

test('signed original approval and deny flow through HTTP, SQLite and SDK without leaking native data or releasing slots', async (t) => {
  const f = await fixture(t);
  const a = await f.register(7);
  const b = await f.register(8);
  assert.notEqual(a.ref, b.ref);
  await f.label(9);
  await f.tick();
  assert.equal(f.starts(), 2);
  const allow = f.comment(7, a.ref);
  assert.equal((await f.sendComment(7, allow, {}, false)).status, 401);
  assert.equal(f.row(a.ref)?.state, 'open');
  assert.deepEqual(await (await f.sendComment(7, allow)).json(), { status: 'accepted' });
  for (const [offer, decision] of [[a, 'approve'], [b, 'deny']] as const) {
    if (decision === 'deny') assert.equal((await f.sendComment(8, f.comment(8, offer.ref, decision))).status, 202);
    await f.tickGateway();
    assert.equal(f.row(offer.ref)?.state, 'staged');
  }
  // The first independently verified decision wins. Another signed operator
  // comment is not allowed to swap the already staged reply.
  assert.deepEqual(await (await f.sendComment(7, f.comment(7, a.ref, 'deny'))).json(), { status: 'ignored' });
  await f.tick();
  assert.deepEqual(f.nativeCalls.sort((x, y) => x.sessionId.localeCompare(y.sessionId)), [
    { sessionId: a.session, requestId: `perm_${callbackSecret}_7`, decision: 'allow' },
    { sessionId: b.session, requestId: `perm_${callbackSecret}_8`, decision: 'deny' },
  ]);
  assert.equal(f.row(a.ref)?.outcome, 'answered');
  assert.equal(f.row(b.ref)?.outcome, 'answered');
  assert.equal(f.row(a.ref)?.decision, 'allow');
  assert.equal(f.row(b.ref)?.decision, 'deny');
  const duplicate = await f.sendComment(7, allow);
  assert.equal(duplicate.status, 202);
  await f.tickGateway();
  await f.tick();
  assert.equal(f.nativeCalls.length, 2);
  assert.equal(f.states().size, 2);
  assert.equal(f.currentStore().get('orion/rocket:9')?.stage, 'queued');
  assert.doesNotMatch(JSON.stringify({ github: f.githubTraffic, gateway: f.workerBodies }), new RegExp(callbackSecret));
  assert.doesNotMatch(JSON.stringify(f.gatewayTraffic), /\/mock-only\//);
  assert.doesNotMatch(JSON.stringify(f.writes), /ses_e2e_|fixture-native-secret-bearer/);
});

test('defaults, legacy negotiation and mismatched authority do not advertise or issue a claim', async (t) => {
  for (const config of [configToml, toml(false, true), toml(true, false)]) {
    const f = await fixture(t, config);
    assert.deepEqual(await f.pins(), []);
    await f.label(7);
    await f.tick();
    f.capture(7);
    await f.tick();
    assert.equal(f.states().get(7)?.approval, undefined);
    assert.equal(f.nativeCalls.length, 0);
    assert.equal(f.writes.some((w) => w.body.includes('allow once')), false);
    assert.equal((await f.request({ kind: 'policies' }, { version: '0' })).status, 404);
    assert.equal((await f.request({ kind: 'policies' }, { token: 'fake-bearer' })).status, 401);
    assert.equal((await f.request({ kind: 'policies' }, { snapshot: 'b'.repeat(64) })).status, 409);
  }
  const f = await fixture(t);
  const offer = await f.register();
  const check = { kind: 'check', offer, checkId: randomUUID(), claimBy: offer.expiresAt };
  assert.deepEqual(await (await f.request({ kind: 'policies' }, { instance: 'other', token: secondInstanceToken })).json(), { repositories: [] });
  assert.equal((await f.request(check, { instance: 'other', token: secondInstanceToken })).status, 409);
  assert.equal((await f.request({ ...check, offer: { ...offer, session: 'ses_other' } })).status, 409);
  const good = f.comment(7, offer.ref);
  const { performed_via_github_app, ...missing } = good;
  for (const [comment, fields] of [
    [good, { action: 'edited' }], [good, { repository: { ...repository, id: 46 } }], [good, { installation: { id: 456 } }],
    [good, { issue: { ...issueIdentity(7), id: 999 } }], [good, { issue: { ...issueIdentity(7), pull_request: {} } }],
    [good, { sender: { ...writer, id: 999 } }], [good, { sender: { ...writer, type: 'Bot' } }],
    [f.comment(7, offer.ref, 'approve', maintainer), {}], [f.comment(8, offer.ref), { issue: issueIdentity(8) }],
    [missing, {}], [{ ...good, performed_via_github_app: { id: 42 } }, {}], [{ ...good, body: `${good.body}\nextra` }, {}],
  ] as const) assert.deepEqual(await (await f.sendComment(7, comment, fields)).json(), { status: 'ignored' });
  await f.tickGateway();
  await f.tick();
  assert.equal(f.row(offer.ref)?.state, 'open');
  assert.deepEqual(f.nativeCalls, []);
});

test('unbound issue identity, unsupported native grant and form callbacks never advertise approvals', async (t) => {
  const f = await fixture(t);
  await f.label(7, { ...issueIdentity(7), id: 77 });
  await f.tick();
  f.capture(7);
  await f.tick();
  await f.label(8);
  await f.tick(undefined, false);
  f.capture(8);
  await f.tick(undefined, false);
  await f.tickGateway(8);
  assert.equal(f.writes.some((post) => post.body.includes('allow once')), false);
  assert.equal(f.states().get(8)?.approval, undefined);
  assert.deepEqual(f.nativeCalls, []);

  const g = await fixture(t);
  await g.label(7);
  await g.tick();
  g.capture(7, { type: 'question-asked', permission: undefined, question: { kind: 'form', id: 'form_fixture' } });
  await g.tick();
  await g.tickGateway();
  assert.equal(g.states().get(7)?.approval?.outstanding, undefined);
  assert.deepEqual(g.gatewayTraffic, []);
  assert.deepEqual(g.nativeCalls, []);
});

test('staging and claiming revalidate raw content, stable identity, stable access and edits through GitHub', async (t) => {
  const f = await fixture(t);
  const offer = await f.register();
  const edited = f.comment(7, offer.ref);
  f.edited.add(edited.id); // Same REST timestamps and body after a same-second edit.
  await f.sendComment(7, edited);
  await f.tickGateway();
  assert.equal(f.row(offer.ref)?.state, 'open');
  const wrongUser = f.comment(7, offer.ref);
  f.setAccess({ permission: 'admin', user: { ...writer, id: 999 } });
  await f.sendComment(7, wrongUser);
  await f.tickGateway();
  assert.equal(f.row(offer.ref)?.state, 'open');
  f.setAccess({ permission: 'read', user: writer });
  const changed = f.comment(7, offer.ref);
  await f.sendComment(7, { ...changed, body: changed.body.replace('approve', 'deny') });
  await f.tickGateway();
  assert.equal(f.row(offer.ref)?.state, 'open');
  const valid = f.comment(7, offer.ref);
  await f.sendComment(7, valid);
  await f.tickGateway();
  assert.equal(f.row(offer.ref)?.state, 'staged');
  f.graph({ lastEditedAt: valid.created_at });
  await f.tick();
  assert.equal(f.row(offer.ref)?.state, 'closed');
  assert.deepEqual(f.nativeCalls, []);
});

test('restart survives unchanged policy but disable/re-enable, expiry and signed issue closure retire prior references', async (t) => {
  const f = await fixture(t);
  const offer = await f.register();
  const comment = f.comment(7, offer.ref);
  await f.sendComment(7, comment);
  await f.tickGateway();
  const original = (await f.pins())[0];
  await f.restart(toml());
  assert.deepEqual((await f.pins())[0], original);
  assert.equal(f.row(offer.ref)?.state, 'staged');
  await f.restart(toml(false));
  assert.equal(f.row(offer.ref)?.state, 'closed');
  await f.restart(toml());
  const current = (await f.pins())[0];
  assert.equal(current.policyRevision, original.policyRevision);
  assert.notEqual(current.policyGeneration, original.policyGeneration);
  await f.tick();
  assert.deepEqual(f.nativeCalls, []);
  const other = await fixture(t);
  const [expiring, closing] = [await other.register(7), await other.register(8)];
  for (const item of [expiring, closing]) {
    await other.sendComment(item.issue, other.comment(item.issue, item.ref));
    await other.tickGateway();
    assert.equal(other.row(item.ref)?.state, 'staged');
  }
  const closedAt = new Date().toISOString();
  await other.webhook('issues', { action: 'closed', repository, installation,
    issue: { ...issueIdentity(8), state: 'closed', closed_at: closedAt } });
  assert.equal(other.row(closing.ref)?.state, 'closed');
  other.wait(301_000);
  await other.tick();
  assert.equal(other.row(expiring.ref)?.state, 'closed');
  assert.deepEqual(other.nativeCalls, []);
});

test('lost claim and receipts plus local races never invoke the native host twice', async (t) => {
  const f = await fixture(t);
  const a = await f.register(7);
  const b = await f.register(8);
  for (const item of [a, b]) {
    await f.sendComment(item.issue, f.comment(item.issue, item.ref));
    await f.tickGateway();
  }
  // Simulate a just-settled native prompt in one session, and a lost
  // native response in the other. Repeating the receipt is safe.
  f.sessions.get(a.session)!.pending = undefined;
  f.loseNative();
  f.loseReceipt();
  await f.tick();
  assert.equal(f.nativeCalls.length, 2);
  await f.restart(toml(true, true, randomUUID()));
  await f.tick(randomUUID(), false);
  assert.equal(f.nativeCalls.length, 2);
  assert.equal(f.row(a.ref)?.outcome, 'not-pending');
  assert.equal(f.row(b.ref)?.outcome, 'uncertain');
  assert.equal(f.states().size, 2);
  const g = await fixture(t);
  const c = await g.register();
  await g.sendComment(7, g.comment(7, c.ref));
  await g.tickGateway();
  g.loseClaim();
  await g.tick();
  assert.equal(g.row(c.ref)?.state, 'claimed');
  await g.tick();
  assert.equal(g.row(c.ref)?.state, 'closed');
  assert.deepEqual(g.nativeCalls, []);
});
