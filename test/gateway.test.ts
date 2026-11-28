import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Job, Report } from '../src/common.ts';
import { Engine as ScopedEngine } from '../src/gateway/engine.ts';
import { GitHubApp, GitHubError, IssueStatusError, ProjectStatusError } from '../src/gateway/github.ts';
import type { Pull } from '../src/gateway/github.ts';
import { Store } from '../src/gateway/store.ts';
import { gatewayServer } from '../src/gateway/http.ts';
import { takeEvent } from '../src/gateway/webhook.ts';
import { FileJournal as ScopedJournal, Runner } from '../src/worker/runner.ts';
import type { Gateway, Journal } from '../src/worker/runner.ts';
import { WorkError } from '../src/worker/git.ts';
import { FakeGitHub, config, repo, rootSha, stageSha, initialChanges, revisionChanges, scope, temp, workerSecret } from './fixtures.ts';

const signedSecret = 'test-only-webhook-secret-value';
class Engine extends ScopedEngine {
  override next() { return super.next(scope.instance); }
  override report(instance: string, value: Report): ReturnType<ScopedEngine['report']>;
  override report(value: Report): ReturnType<ScopedEngine['report']>;
  override report(instance: string | Report, value?: Report) {
    return typeof instance === 'string' ? super.report(instance, value!) : super.report(scope.instance, instance);
  }
}
class FileJournal extends ScopedJournal { constructor(dir: string) { super(dir, scope); } }
const workerHeaders = { authorization: `Bearer ${workerSecret}`, 'x-devbot-instance': scope.instance,
  'x-devbot-config': config.instances.get(scope.instance)!.snapshot.revision };
const origin = { repository: { full_name: 'Orion/Rocket', id: repo.id }, installation: { id: repo.installation } };
const human = (login = 'maintainer') => ({ login, type: 'User' });
const tag = (number = 7, actor = human()) => ({
  ...origin, action: 'labeled', sender: actor, label: { name: 'devbot' },
  issue: { number, title: 'Build a rocket', state: 'open', body: 'Choose a cabin shape.' },
});
const comment = (id: number, text: string, target: number, pull = false, actor = human()) => ({
  ...origin, action: 'created', sender: actor, issue: { number: target, ...(pull ? { pull_request: {} } : {}) },
  comment: { id, body: text, user: actor },
});
const key = 'orion/rocket:7';
const mergedHook = (p: Pull) => ({
  ...origin, action: 'closed', number: p.number, sender: { login: 'automation[bot]', type: 'Bot' },
  pull_request: { number: p.number, state: 'closed', merged: p.merged,
    head: { ref: p.branch, sha: p.head, repo: { id: p.headRepoId, full_name: p.headRepo } },
    base: { ref: p.base, repo: { id: p.baseRepoId, full_name: p.baseRepo } } },
});

function clock() {
  let time = Date.now() + 10_000;
  return { now: () => time, progress: (ms = 300_000) => { time += ms; } };
}
function intake(engine: Engine, event: string, payload: unknown, key: string) {
  return engine.store.accept(key, takeEvent(event, payload, engine.config, key), Date.now());
}
async function listening(engine: Engine) {
  const server = gatewayServer(engine, signedSecret);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, at };
}

test('webhook HMAC is over raw bytes; worker endpoints require separate bearer; permissions and labels are enforced', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const engine = new Engine(store, config, gh, clock().now);
  const { server, at } = await listening(engine);
  t.after(() => { server.close(); });
  const sign = (s: string) => `sha256=${createHmac('sha256', signedSecret).update(s).digest('hex')}`;
  const hook = (payload: string, signature: string, id: string) => fetch(`${at}/github/webhook`, {
    method: 'POST', body: payload,
    headers: { 'x-hub-signature-256': signature, 'x-github-event': 'issues', 'x-github-delivery': id },
  });
  const raw = JSON.stringify(tag());
  assert.equal((await hook(raw + ' ', sign(raw), 'd-tampered')).status, 401);
  assert.equal((await hook('bad', sign('bad'), 'bad-json')).status, 400);
  assert.equal((await fetch(`${at}/worker/v1/next`, { method: 'POST', headers: { ...workerHeaders, authorization: `Bearer ${signedSecret}` } })).status, 401);
  assert.equal((await fetch(`${at}/worker/v1/report`, { method: 'POST', headers: workerHeaders, body: '{}' })).status, 400);
  const other = JSON.stringify({ ...tag(), repository: { full_name: repo.name, id: 999 } });
  assert.deepEqual(await (await hook(other, sign(other), 'other-repo')).json(), { status: 'ignored' });
  const wrongLabel = JSON.stringify({ ...tag(), label: { name: 'help' } });
  assert.deepEqual(await (await hook(wrongLabel, sign(wrongLabel), 'other-label')).json(), { status: 'ignored' });
  const bot = JSON.stringify(tag(7, { login: 'my-devbot[bot]', type: 'Bot' }));
  assert.deepEqual(await (await hook(bot, sign(bot), 'bot')).json(), { status: 'ignored' });
  const writer = JSON.stringify(tag(7, human('writer')));
  assert.deepEqual(await (await hook(writer, sign(writer), 'writer')).json(), { status: 'accepted' });
  await engine.tick();
  assert.equal(await engine.next(), null);
  const wrongInstall = JSON.stringify({ ...tag(), installation: { id: 12 } });
  assert.deepEqual(await (await hook(wrongInstall, sign(wrongInstall), 'other-install')).json(), { status: 'ignored' });
  assert.deepEqual(await (await hook(raw, sign(raw), 'tag')).json(), { status: 'accepted' });
  assert.deepEqual(await (await hook(raw, sign(raw), 'tag')).json(), { status: 'duplicate' });
  await engine.tick();
  const next = async () => (await (await fetch(`${at}/worker/v1/next`, { method: 'POST',
    headers: workerHeaders })).json() as { job: Job }).job;
  const offered = await next();
  assert.equal(offered.base, 'main');
  assert.equal(offered.branch, 'devbot/issue-7');
  assert.equal((await next()).id, offered.id);
});

test('one SQLite-backed session survives a clarification restart, reconciles ambiguous commit/PR writes, and revises in place', async (t) => {
  const dir = temp('flow', t);
  const database = path.join(dir, 'gateway.sqlite');
  const gh = new FakeGitHub();
  gh.ambiguousCommit = gh.ambiguousPull = true;
  const time = clock();
  let store = new Store(database);
  t.after(() => store.close());
  let engine = new Engine(store, config, gh, time.now);
  const gateway: Gateway = {
    async next() { return engine.next(); },
    async report(value) { const result = engine.report(value); assert.notEqual(result, 'invalid'); return result as 'accepted' | 'stale'; },
  };
  const prompts: string[] = [];
  let mood: 'busy' | 'idle' = 'idle';
  let reply: string | null = null;
  let starts = 0;
  const host = {
    async start(value: { prompt: string; directory?: string }) {
      starts++;
      prompts.push(value.prompt);
      return { sessionId: 'ses_rocket', directory: value.directory! };
    },
    async send(id: string, prompt: string) {
      assert.equal(id, 'ses_rocket');
      prompts.push(prompt);
      return { sent: true as const };
    },
    async status(id: string) { assert.equal(id, 'ses_rocket'); return { status: mood }; },
    async lastReply() { return { reply }; },
  };
  const work = {
    async prepare(j: Job) { assert.equal(j.repo, 'orion/rocket'); return '/local/owned-worktrees/issue-7'; },
    async collectChanges(j: Job) {
      return j.kind === 'revise' ? revisionChanges : initialChanges;
    },
  };
  const settings = { agent: 'devbot-builder', model: 'test/model', turnMinutes: 45 } as const;
  let runner = new Runner(new FileJournal(dir), gateway, host, work, settings, time.now);
  assert.equal(intake(engine, 'issues', tag(), 'initial'), 'accepted');
  assert.equal(intake(engine, 'issues', tag(), 'label-duplicate-delivery-id'), 'accepted');
  await engine.tick();
  await runner.tick();
  assert.equal(starts, 1);
  assert.equal(store.get(key)?.session, 'ses_rocket');
  const first = store.get(key)!.job;
  assert.match(prompts[0], /https:\/\/github\.com\/orion\/rocket\/issues\/7/);
  mood = 'busy';
  reply = `DEVBOT_OUTCOME {"turn":"${first.id}","state":"question","question":"Should the cabin be round?"}`;
  await runner.tick();
  assert.equal(store.get(key)?.stage, 'running');
  mood = 'idle';
  await runner.tick();
  await engine.tick();
  await engine.tick();
  assert.equal(store.get(key)?.stage, 'question');
  assert.ok([...gh.comments.values()].some((s) => s.includes('Should the cabin be round?') && s.includes(first.id)));
  assert.equal(gh.pullMap.size, 0);
  assert.equal(gh.issues.get(7), true);
  store.close();
  store = new Store(database);
  engine = new Engine(store, config, gh, time.now);
  runner = new Runner(new FileJournal(dir), gateway, host, work, settings, time.now);
  const answer = `@my-devbot answer ${first.id} Make it round.`;
  intake(engine, 'issue_comment', comment(8, answer, 7, false, human('reader')), 'not-writer');
  intake(engine, 'issue_comment', comment(9, answer, 999), 'wrong-thread');
  intake(engine, 'issue_comment', comment(10, answer, 7, true), 'unknown-pr');
  for (let n = 0; n < 3; n++) await engine.tick();
  assert.equal(store.get(key)?.stage, 'question');
  assert.equal(intake(engine, 'issue_comment', comment(11, answer, 7), 'answer'), 'accepted');
  assert.equal(intake(engine, 'issue_comment', comment(11, answer, 7), 'answer-second-id'), 'duplicate');
  await engine.tick();
  await runner.tick(); // lastReply is still from the old turn; cannot be used.
  const second = store.get(key)!.job;
  assert.notEqual(second.id, first.id);
  assert.equal(second.kind, 'answer');
  assert.equal(gh.commits.size, 0);
  assert.match(prompts[1], /Make it round/);
  // Restart while working, with no at-most-once session events delivered.
  runner = new Runner(new FileJournal(dir), gateway, host, work, settings, time.now);
  reply = `DEVBOT_OUTCOME {"turn":"${second.id}","state":"ready"}`;
  await runner.tick();
  assert.equal(prompts.length, 2);
  assert.equal(store.get(key)?.stage, 'publishing');
  await engine.tick();
  assert.equal(gh.commits.size, 1);
  assert.equal(gh.pullMap.size, 0);
  assert.equal(gh.issues.get(7), true);
  time.progress();
  await engine.tick();
  assert.equal(gh.pullMap.size, 1);
  assert.equal(gh.issues.get(7), true);
  time.progress();
  await engine.tick();
  assert.equal(store.get(key)?.stage, 'published');
  assert.equal(gh.issues.get(7), true);
  await engine.tickIssueEffects();
  assert.deepEqual([...gh.developmentLinks], [`${repo.name}#7:100`], 'recovered PR creation gets the native link');
  assert.ok(gh.writes.indexOf('create-pull') < gh.writes.indexOf('link-7'));
  assert.ok(!gh.writes.includes('close-7'));
  intake(engine, 'issue_comment', comment(12, '@my-devbot[bot] revise Add a second seat.', 100, true, human('writer')), 'revision');
  await engine.tick();
  await runner.tick();
  const third = store.get(key)!.job;
  assert.equal(third.kind, 'revise');
  assert.equal(third.pull, 100);
  assert.equal(third.session, 'ses_rocket');
  assert.equal(third.branch, first.branch);
  assert.match(prompts[2], /Add a second seat/);
  reply = `DEVBOT_OUTCOME {"turn":"${third.id}","state":"ready"}`;
  await runner.tick();
  await engine.tick();
  assert.equal(store.get(key)?.stage, 'published');
  assert.equal(gh.pullMap.size, 1);
  assert.equal(gh.commits.size, 2);
  assert.equal(gh.writes.filter((s) => s === 'close-7').length, 0);
  assert.equal(starts, 1);
  for (const [prompt, turn] of [[prompts[0], first], [prompts[1], second], [prompts[2], third]] as const) {
    assert.ok(prompt.includes('The automation runs its own publishing.'));
    assert.ok(prompt.includes('Before replying with ready, run the relevant repository checks (tests, lint, type checks, and build as applicable) and make sure they pass. If a required check fails or cannot be run, use blocked.'));
    assert.ok(prompt.includes('Do not request tool permission remotely; only the OpenChamber operator can grant it.'));
    assert.ok(prompt.includes(`DEVBOT_OUTCOME {"turn":"${turn.id}","state":"ready"}`));
    assert.ok(prompt.includes(`DEVBOT_OUTCOME {"turn":"${turn.id}","state":"blocked"}`));
    assert.ok(prompt.includes(`DEVBOT_OUTCOME {"turn":"${turn.id}","state":"question","question":"One short question here?"}`));
    assert.ok(!prompt.includes('its own validation'));
  }
  // The same issue accepts revisions after being manually closed and does not reopen.
  gh.issues.set(7, false);
  intake(engine, 'issue_comment', comment(13, '@my-devbot revise Make it blue.', 7), 'closed-issue-command');
  await engine.tick();
  assert.equal(store.get(key)?.stage, 'queued');
  assert.equal((await engine.next())?.session, 'ses_rocket');
});

function quickReady(engine: Engine, job: Job) {
  assert.equal(engine.report({ id: job.id, kind: 'dispatch' }), 'accepted');
  assert.equal(engine.report({ id: job.id, kind: 'bound', worktree: '/local/worktree', session: 'ses_owned' }), 'accepted');
  assert.equal(engine.report({ id: job.id, kind: 'ready', expected: job.expected, changes: initialChanges }), 'accepted');
}

async function interruptedTurn(t: TestContext, kind: 'answer' | 'revise') {
  const dir = temp('dispatch-window', t);
  const store = new Store(path.join(dir, 'gateway.sqlite'));
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const time = clock();
  const engine = new Engine(store, config, gh, time.now);
  intake(engine, 'issues', tag(), 'initial-before-interruption');
  await engine.tick();
  const previous = (await engine.next())!;
  if (kind === 'answer') {
    assert.equal(engine.report({ id: previous.id, kind: 'dispatch' }), 'accepted');
    assert.equal(engine.report({ id: previous.id, kind: 'bound', worktree: '/local/worktree', session: 'ses_owned' }), 'accepted');
    assert.equal(engine.report({ id: previous.id, kind: 'question', question: 'Should the cabin be round?' }), 'accepted');
    intake(engine, 'issue_comment', comment(1, `@my-devbot answer ${previous.id} Make it round.`, 7), 'answer-before-interruption');
  } else {
    quickReady(engine, previous);
    await engine.tick();
    intake(engine, 'issue_comment', comment(1, '@my-devbot revise Add a seat.', 100, true), 'revision-before-interruption');
  }
  await engine.tick();
  const job = (await engine.next())!;
  assert.equal(job.kind, kind);
  assert.equal(job.dispatchRecorded, false);
  assert.equal(job.session, 'ses_owned');
  intake(engine, 'issues', tag(8), 'next-issue');
  await engine.tick();
  assert.equal(store.get('orion/rocket:8')?.stage, 'queued');
  const journal = new FileJournal(dir);
  const reports: Report[] = [];
  const gateway: Gateway = {
    async next() { return engine.next(); },
    async report(value) {
      reports.push(value);
      const result = engine.report(value);
      if (result === 'invalid') throw Error('gateway rejected report (409)');
      return result;
    },
  };
  const observed = { starts: 0, sends: 0, statusReads: 0, replyReads: 0, validations: 0 };
  let reply = `DEVBOT_OUTCOME {"turn":"${previous.id}","state":"ready"}`;
  let failSend = false;
  const host = {
    async start(input: { directory?: string; prompt: string }) {
      observed.starts++;
      assert.equal(input.directory, '/local/worktree-8');
      const id = store.get('orion/rocket:8')!.job.id;
      assert.ok(input.prompt.includes(id));
      reply = `DEVBOT_OUTCOME {"turn":"${id}","state":"blocked"}`;
      return { sessionId: 'ses_following', directory: '/local/worktree-8' };
    },
    async send(session: string, prompt: string) {
      observed.sends++;
      assert.equal(session, 'ses_owned');
      assert.ok(prompt.includes(job.id));
      if (failSend) throw Error('SDK send reply lost');
      return { sent: true as const };
    },
    async status() { observed.statusReads++; return { status: 'idle' as const }; },
    async lastReply() { observed.replyReads++; return { reply }; },
  };
  const work = {
    async prepare(value: Job) { return value.issue === 7 ? '/local/worktree' : '/local/worktree-8'; },
    async collectChanges() { observed.validations++; return revisionChanges; },
  };
  const settings = { agent: 'devbot-builder', model: 'test/model', turnMinutes: 45 } as const;
  const worker = (client: Gateway = gateway, local: Journal = journal) =>
    new Runner(local, client, host, work, settings, time.now);
  const followingRuns = async (runner = worker()) => {
    assert.equal(observed.starts, 0); // No second session for the interrupted issue.
    await runner.tick();
    assert.equal(observed.starts, 1);
    assert.equal(store.get('orion/rocket:8')?.session, 'ses_following');
    assert.equal(store.get('orion/rocket:8')?.reason, 'agent-blocked');
    await runner.tick();
    assert.equal(observed.starts, 1);
    assert.equal(await engine.next(), null);
  };
  return { engine, store, gh, time, job, journal, gateway, reports, observed, worker, followingRuns,
    loseSendResponse() { failSend = true; },
    currentReady() { reply = `DEVBOT_OUTCOME {"turn":"${job.id}","state":"ready"}`; },
  };
}

test('a legacy dispatching journal before the VPS claim cannot wedge the clarification or the following issue', async (t) => {
  const f = await interruptedTurn(t, 'answer');
  // Exact old on-disk state: local write occurred; dispatch POST never reached the VPS.
  f.journal.write({ job: f.job, mode: 'dispatching', session: 'ses_owned', worktree: '/local/worktree',
    bound: false, dispatched: f.time.now() });
  f.time.progress(46 * 60_000);
  const runner = f.worker();
  await runner.tick();
  assert.equal(f.store.get(key)?.reason, 'dispatch-unconfirmed');
  assert.deepEqual(f.reports.map((r) => r.kind), ['blocked']);
  assert.equal(f.engine.report(f.reports[0]), 'stale');
  assert.deepEqual(f.observed, { starts: 0, sends: 0, statusReads: 0, replyReads: 0, validations: 0 });
  assert.equal(f.gh.pullMap.size, 0);
  assert.equal(f.gh.issues.get(7), true);
  await f.followingRuns(runner);
});

test('crash just after journaling a revision claim, before reporting it, releases the queue without sending', async (t) => {
  const f = await interruptedTurn(t, 'revise');
  const crashAfterWrite = {
    read: () => f.journal.read(),
    write(state: Parameters<FileJournal['write']>[0]) {
      f.journal.write(state);
      if (state?.mode === 'claiming') throw Error('simulated crash before dispatch POST');
    },
  };
  await assert.rejects(f.worker(f.gateway, crashAfterWrite).tick(), /before dispatch POST/);
  assert.equal(f.journal.read()?.mode, 'claiming');
  assert.equal((await f.engine.next())?.dispatchRecorded, false);
  assert.deepEqual(f.reports, []);
  const restarted = f.worker();
  await restarted.tick();
  assert.equal(f.store.get(key)?.reason, 'dispatch-unconfirmed');
  assert.equal(f.observed.sends, 0);
  assert.equal(f.observed.replyReads, 0);
  assert.equal(f.gh.commits.size, 1);
  await f.followingRuns(restarted);
});

test('crash after the VPS records the claim but before its ACK never sends or binds the saved session', async (t) => {
  const f = await interruptedTurn(t, 'answer');
  const loseAck: Gateway = { ...f.gateway, async report(value) {
    const result = await f.gateway.report(value);
    if (value.kind === 'dispatch') throw Error('simulated crash after commit but before ACK');
    return result;
  } };
  await assert.rejects(f.worker(loseAck).tick(), /after commit but before ACK/);
  assert.equal(f.journal.read()?.mode, 'claiming');
  assert.equal((await f.engine.next())?.dispatchRecorded, true);
  assert.equal(f.engine.report({ id: f.job.id, kind: 'dispatch' }), 'stale');
  const restarted = f.worker();
  await restarted.tick();
  assert.deepEqual(f.reports.map((r) => r.kind), ['dispatch', 'blocked']);
  assert.equal(f.store.get(key)?.reason, 'dispatch-unconfirmed');
  assert.equal(f.observed.sends, 0);
  assert.equal(f.observed.statusReads, 1); // Only the preflight before claiming.
  assert.equal(f.observed.replyReads, 0);
  await f.followingRuns(restarted);
});

test('crash after saving the claim ACK but before SDK send blocks without replay if no current outcome arrives', async (t) => {
  const f = await interruptedTurn(t, 'answer');
  const crashAfterAck: Journal = {
    read: () => f.journal.read(),
    write(state) {
      f.journal.write(state);
      if (state?.mode === 'dispatching') throw Error('simulated crash after ACK and before SDK send');
    },
  };
  await assert.rejects(f.worker(f.gateway, crashAfterAck).tick(), /after ACK and before SDK send/);
  assert.equal((await f.engine.next())?.dispatchRecorded, true);
  const restarted = f.worker();
  await restarted.tick();
  assert.equal(f.store.get(key)?.stage, 'running');
  assert.deepEqual(f.reports.map((r) => r.kind), ['dispatch']);
  f.time.progress(31_000);
  await restarted.tick();
  assert.deepEqual(f.reports.map((r) => r.kind), ['dispatch', 'blocked']);
  assert.equal(f.store.get(key)?.reason, 'turn-uncertain');
  assert.equal(f.observed.sends, 0);
  assert.equal(f.observed.validations, 0);
  assert.equal(f.gh.commits.size, 0);
  assert.equal(f.gh.issues.get(7), true);
  await f.followingRuns(restarted);
});

test('an ambiguous SDK send is never replayed and cannot use the prior reply; a current reply reconciles once', async (t) => {
  const f = await interruptedTurn(t, 'revise');
  f.loseSendResponse();
  await f.worker().tick();
  assert.equal(f.journal.read()?.mode, 'dispatching');
  assert.deepEqual(f.reports.map((r) => r.kind), ['dispatch']);
  assert.equal(f.observed.sends, 1);
  assert.equal(f.observed.validations, 0);
  const restarted = f.worker();
  await restarted.tick();
  assert.equal(f.store.get(key)?.stage, 'running');
  assert.equal(f.observed.sends, 1);
  assert.equal(f.observed.validations, 0);
  f.currentReady();
  await restarted.tick();
  assert.deepEqual(f.reports.map((r) => r.kind), ['dispatch', 'bound', 'ready']);
  assert.equal(f.engine.report(f.reports[2]), 'stale');
  assert.equal(f.observed.sends, 1);
  assert.equal(f.observed.validations, 1);
  assert.equal(f.store.get(key)?.stage, 'publishing');
  await f.engine.tick();
  assert.equal(f.gh.commits.size, 2);
  assert.equal(f.gh.pullMap.size, 1);
  await f.followingRuns(restarted);
});

test('failed binding cannot run past the turn deadline or stall the following issue', async (t) => {
  const f = await interruptedTurn(t, 'revise');
  let binds = 0;
  const rejectBound: Gateway = { ...f.gateway, async report(value) {
    if (value.id === f.job.id && value.kind === 'bound') {
      binds++;
      throw Error('simulated repeated binding failure');
    }
    return f.gateway.report(value);
  } };
  await assert.rejects(f.worker(rejectBound).tick(), /binding failure/);
  const restarted = f.worker(rejectBound);
  await assert.rejects(restarted.tick(), /binding failure/);
  assert.equal(binds, 2);
  f.time.progress(46 * 60_000);
  await restarted.tick();
  assert.equal(binds, 2);
  assert.equal(f.store.get(key)?.reason, 'turn-uncertain');
  assert.equal(f.observed.sends, 1);
  assert.equal(f.observed.replyReads, 0);
  assert.equal(f.observed.validations, 0);
  await f.followingRuns(restarted);
});

test('first offer pins a staging fast-forward across concurrent polls and restart; publication and revisions use that pin', async (t) => {
  const database = path.join(temp('first-offer', t), 'state.sqlite');
  let store = new Store(database);
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const time = clock();
  const staging = { ...config, repositories: [{ ...repo, baseBranch: 'staging' }] };
  let engine = new Engine(store, staging, gh, time.now);
  intake(engine, 'issues', tag(), 'missing-staging');
  await engine.tick();
  assert.equal(await engine.next(), null);
  assert.equal(store.get(key)?.reason, 'base-branch-missing');
  assert.ok([...gh.comments.values()].some((s) => s.includes('configured GitHub base branch was not found')));
  assert.deepEqual([...gh.refs.keys()], ['main']);
  gh.refs.set('staging', rootSha);
  intake(engine, 'issues', tag(), 'new-staging-label');
  await engine.tick();
  assert.equal(store.get(key)?.job.rootSha, rootSha);
  gh.refs.set('staging', stageSha);
  const comparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let comparisons = 0;
  gh.isAncestor = async (actualRepo, base, tip) => {
    assert.equal(actualRepo.name, repo.name);
    assert.deepEqual([base, tip], [rootSha, stageSha]);
    comparisons++;
    comparing.resolve();
    await release.promise;
    return true;
  };
  const first = engine.next(), duplicate = engine.next();
  await comparing.promise;
  assert.equal(store.get(key)?.stage, 'queued');
  assert.equal(store.get(key)?.job.rootSha, rootSha);
  assert.equal(store.get(key)?.job.expected, rootSha);
  release.resolve();
  const [job, sameJob] = await Promise.all([first, duplicate]);
  assert.ok(job);
  assert.deepEqual(job, sameJob);
  assert.equal(comparisons, 1);
  assert.equal(job.base, 'staging');
  assert.equal(job.rootSha, stageSha);
  assert.equal(job.expected, stageSha);
  assert.equal(store.get(key)?.stage, 'running');
  assert.equal(store.get(key)?.job.expected, stageSha);
  gh.refs.set('staging', 'c'.repeat(40));
  store.close();
  store = new Store(database);
  engine = new Engine(store, config, gh, time.now); // drop override; the selected branch and offered pin are unchanged
  assert.deepEqual(await engine.next(), job);
  quickReady(engine, job);
  await engine.tick();
  assert.deepEqual([...gh.commits.values()].map((commit) => commit.expected), [stageSha]);
  assert.equal(gh.pullMap.get(100)?.base, 'staging');
  assert.match(gh.pullMap.get(100)!.body, /https:\/\/github\.com\/orion\/rocket\/issues\/7/);
  assert.equal(gh.issues.get(7), true);
  const beforeRevision = gh.ref.bind(gh);
  gh.ref = async (repo, branch) => {
    assert.notEqual(branch, 'staging', 'a revision must not refresh the selected GitHub base');
    return beforeRevision(repo, branch);
  };
  intake(engine, 'issue_comment', comment(90, '@my-devbot revise Add another seat.', 100, true), 'staging-revision');
  await engine.tick();
  const revision = (await engine.next())!;
  assert.equal(revision.kind, 'revise');
  assert.equal(revision.rootSha, stageSha);
  assert.equal(revision.expected, gh.pullMap.get(100)?.head);
  assert.equal(revision.session, 'ses_owned');
  assert.equal(engine.report({ id: revision.id, kind: 'blocked', reason: 'agent-blocked' }), 'accepted');
  intake(engine, 'issues', tag(8), 'new-default-label');
  await engine.tick();
  assert.equal((await engine.next())?.base, 'main');
});

test('a deleted, rewritten or temporarily unavailable base fails closed without wedging the next queued issue', async (t) => {
  for (const failure of ['deleted', 'rewritten', 'read error', 'compare error']) await t.test(failure, async (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gh = new FakeGitHub();
    const time = clock();
    const staging = { ...config, repositories: [{ ...repo, baseBranch: 'staging' }] };
    let engine = new Engine(store, staging, gh, time.now);
    gh.refs.set('staging', stageSha);
    intake(engine, 'issues', tag(), `base-${failure}`);
    await engine.tick();
    time.progress();
    engine = new Engine(store, config, gh, time.now); // Allow issue 8 on a different, healthy base.
    intake(engine, 'issues', tag(8), 'unrelated');
    await engine.tick();
    const read = gh.ref.bind(gh);
    gh.ref = async (repo, branch) => {
      if (branch !== 'staging') return read(repo, branch);
      if (failure === 'deleted') return null;
      if (failure === 'read error') throw Error('unavailable');
      return 'c'.repeat(40);
    };
    if (failure === 'compare error') gh.isAncestor = async () => { throw Error('unavailable'); };
    assert.equal(await engine.next(), null);
    const blocked = store.get(key);
    assert.equal(blocked?.stage, 'blocked');
    assert.equal(blocked?.reason, 'base-refresh-failed');
    assert.equal(blocked?.job.rootSha, stageSha);
    assert.equal(blocked?.dispatchRecorded, undefined);
    assert.equal(blocked?.session, null);
    const following = (await engine.next())!;
    assert.equal(following.issue, 8);
    assert.equal(gh.commits.size, 0);
    await engine.tick();
    assert.ok([...gh.comments.values()].some((body) => body.includes('Reapply the trigger label')));
    assert.equal(engine.report({ id: following.id, kind: 'blocked', reason: 'agent-blocked' }), 'accepted');
    gh.ref = read;
    engine = new Engine(store, staging, gh, time.now);
    intake(engine, 'issues', tag(), 'operator-relabel');
    await engine.tick();
    const retried = (await engine.next())!;
    assert.notEqual(retried.id, blocked?.job.id);
    assert.equal(retried.rootSha, stageSha);
  });
});

test('a closed, missing, moved, or pre-existing foreign PR is never replaced or used to close an issue', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const engine = new Engine(store, config, gh, clock().now);
  intake(engine, 'issues', tag(), 'stale');
  await engine.tick();
  const job = (await engine.next())!;
  quickReady(engine, job);
  gh.pullMap.set(200, { number: 200, open: false, merged: false, branch: job.branch, base: job.base, headRepo: repo.name,
    baseRepo: repo.name, headRepoId: repo.id, baseRepoId: repo.id, head: rootSha, author: 'human', body: '' });
  await engine.tick();
  assert.equal(store.get(key)?.reason, 'stale-pull');
  assert.equal(gh.issues.get(7), true);
  assert.equal(gh.refs.has(job.branch), false);

  intake(engine, 'issues', tag(8), 'known');
  await engine.tick();
  const known = (await engine.next())!;
  quickReady(engine, known);
  await engine.tick();
  assert.equal(store.get('orion/rocket:8')?.pull, 101);
  const prior = gh.pullMap.get(101)!;
  gh.pullMap.delete(101);
  intake(engine, 'issue_comment', comment(51, '@my-devbot revise Fix it.', 101, true), 'missing');
  await engine.tick();
  assert.equal(await engine.next(), null);
  gh.pullMap.set(101, { ...prior, open: false });
  intake(engine, 'issue_comment', comment(52, '@my-devbot revise Fix it.', 8), 'closed');
  await engine.tick();
  assert.equal(await engine.next(), null);
  gh.pullMap.set(101, { ...prior, head: rootSha });
  intake(engine, 'issue_comment', comment(53, '@my-devbot revise Fix it.', 101, true), 'moved');
  await engine.tick();
  assert.equal(await engine.next(), null);
  assert.equal(gh.commits.size, 1);
  assert.equal(gh.writes.filter((item) => item === 'create-pull').length, 1);
});

test('unsafe changes and no changes cannot publish, reach review, or close', async (t) => {
  const dir = temp('change-checks', t);
  for (const reason of ['unsafe-changes', 'no-changes'] as const) {
    const store = new Store(':memory:');
    const gh = new FakeGitHub();
    const time = clock();
    const engine = new Engine(store, config, gh, time.now);
    intake(engine, 'issues', tag(), reason);
    await engine.tick();
    const id = store.get(key)!.job.id;
    const runner = new Runner(new FileJournal(dir), {
      async next() { return engine.next(); },
      async report(value: Report) { assert.equal(engine.report(value), 'accepted'); return 'accepted'; },
    }, {
      async start() { return { sessionId: 'ses_test', directory: '/tree' }; },
      async send() { throw Error('unexpected send'); },
      async status() { return { status: 'idle' }; },
      async lastReply() { return { reply: `DEVBOT_OUTCOME {"turn":"${id}","state":"ready"}` }; },
    }, {
      async prepare() { return '/tree'; },
      async collectChanges() { throw new WorkError(reason); },
    }, { agent: 'devbot-builder', model: 'test/model', turnMinutes: 45 }, time.now);
    await runner.tick();
    await engine.tick();
    assert.equal(store.get(key)?.reason, reason);
    assert.equal(gh.refs.size, 1);
    assert.equal(gh.pullMap.size, 0);
    assert.equal(gh.issues.get(7), true);
    await engine.tickIssueEffects();
    assert.deepEqual(gh.statuses, [[repo.name, 7, 'inProgress']]);
    store.close();
  }
});

test('the VPS dispatch marker survives loss of the LAN journal and prevents a second session', async (t) => {
  const dir = temp('lost-lan-journal', t);
  const gh = new FakeGitHub();
  const time = clock();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const engine = new Engine(store, config, gh, time.now);
  intake(engine, 'issues', tag(), 'lost-journal');
  await engine.tick();
  const job = (await engine.next())!;
  assert.equal(engine.report({ id: job.id, kind: 'dispatch' }), 'accepted');
  assert.equal(engine.report({ id: job.id, kind: 'dispatch' }), 'stale');
  const runner = new Runner(new FileJournal(dir), {
    async next() { return engine.next(); },
    async report(value) { assert.equal(value.kind, 'blocked'); assert.equal(engine.report(value), 'accepted'); return 'accepted'; },
  }, {
    async start(): Promise<never> { assert.fail('must not duplicate an unknown session'); },
    async send(): Promise<never> { assert.fail('must not send to an unknown session'); },
    async status(): Promise<never> { assert.fail('must not inspect an unknown session'); },
    async lastReply(): Promise<never> { assert.fail('must not inspect an unknown session'); },
  }, {
    async prepare(): Promise<never> { assert.fail('must not prepare a second worktree'); },
    async collectChanges(): Promise<never> { assert.fail('must not collect changes'); },
  }, { agent: 'devbot-builder', model: 'test/model', turnMinutes: 45 }, time.now);
  await runner.tick();
  time.progress();
  await runner.tick();
  assert.equal(store.get(key)?.reason, 'host-start-uncertain');
  assert.equal(await engine.next(), null);
  assert.equal(gh.commits.size, 0);
});

test('exhausted publication can be retried by a writer without recutting a branch, commit or PR', async (t) => {
  const gh = new FakeGitHub();
  const time = clock();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const engine = new Engine(store, config, gh, time.now);
  intake(engine, 'issues', tag(), 'close-retry');
  await engine.tick();
  const job = (await engine.next())!;
  const readPull = gh.pull.bind(gh);
  gh.pull = async () => { throw new GitHubError(403); };
  quickReady(engine, job);
  for (let i = 0; i < 8; i++) { await engine.tick(); time.progress(); }
  assert.equal(store.get(key)?.reason, 'publish-failed');
  assert.equal(gh.issues.get(7), true);
  assert.equal([...gh.comments.values()].filter((s) => s.includes('still retrying publication')).length, 1);
  assert.equal([...gh.comments.values()].filter((s) => s.includes('stopped retrying') && s.includes('GitHub denied the request')).length, 1);
  assert.ok(![...gh.comments.values()].some((s) => /\bpassed\b/i.test(s)));
  gh.pull = readPull;
  intake(engine, 'issue_comment', comment(61, '@my-devbot retry', 100, true, human('writer')), 'retry');
  await engine.tick();
  assert.equal(store.get(key)?.stage, 'published');
  assert.equal(gh.issues.get(7), true);
  assert.deepEqual(gh.writes.filter((w) => ['create-ref', 'commit', 'create-pull', 'link-7'].includes(w)),
    ['create-ref', 'commit', 'create-pull', 'link-7']);
});

test('App uses signed JWT and a per-repository installation token with explicitly narrowed permissions', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let tokenCalls = 0;
  let compare: unknown = { status: 'ahead', base_commit: { sha: rootSha }, merge_base_commit: { sha: rootSha } };
  const fetcher: typeof fetch = async (input, init) => {
    assert.ok(typeof input === 'string' && input.startsWith('https://api.github.com/'));
    const bearer = new Headers(init?.headers).get('authorization')!;
    assert.equal(init?.redirect, 'error');
    if (input.endsWith('/access_tokens')) {
      tokenCalls++;
      assert.match(input, /installations\/123/);
      const parts = bearer.slice(7).split('.');
      assert.equal(parts.length, 3);
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      assert.equal(payload.iss, '42');
      assert.ok(payload.exp - payload.iat < 600);
      assert.deepEqual(JSON.parse(String(init?.body)), { repository_ids: [45], permissions: {
        contents: 'write', issues: 'write', pull_requests: 'write',
      } });
      return Response.json({ token: 'test-fixture-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(bearer, 'Bearer test-fixture-token');
    if (input.includes('/compare/')) {
      assert.equal(input, `https://api.github.com/repos/orion/rocket/compare/${rootSha}...${stageSha}?per_page=1`);
      assert.equal(init?.method, 'GET');
      return compare ? Response.json(compare) : new Response(null, { status: 404 });
    }
    return Response.json({ permission: 'write', role_name: input.includes('/writer/') ? 'write' : 'maintain' });
  };
  const app = new GitHubApp(config.appId, privateKey, config.botLogin, fetcher);
  assert.deepEqual(await app.permission(repo, 'writer'), { write: true, maintain: false });
  assert.deepEqual(await app.permission(repo, 'maintainer'), { write: true, maintain: true });
  assert.equal(await app.isAncestor(repo, rootSha, stageSha), true);
  for (const result of [null, { status: 'diverged', base_commit: { sha: rootSha }, merge_base_commit: { sha: rootSha } },
    { status: 'ahead', base_commit: { sha: rootSha }, merge_base_commit: { sha: stageSha } }]) {
    compare = result;
    assert.equal(await app.isAncestor(repo, rootSha, stageSha), false);
  }
  assert.equal(tokenCalls, 1);
});

test('native and Project status follow queue, binding and verified PR across clarification and revision', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const engine = new Engine(store, config, gh, clock().now);
  const observed = () => gh.statuses.map(([, , stage]) => stage);
  gh.commentError = true;
  intake(engine, 'issues', { ...tag(), issue: { ...tag().issue, title: 'Fixes #8', body: 'Closes #9' } }, 'status-start');
  await engine.tick();
  await engine.tickIssueEffects();
  assert.deepEqual(observed(), ['todo']);
  const job = (await engine.next())!;
  assert.equal(engine.report({ id: job.id, kind: 'dispatch' }), 'accepted');
  await engine.tickIssueEffects();
  assert.deepEqual(observed(), ['todo'], 'neither offering nor claiming proves a session started');
  const binding = { worktree: '/local/worktree', session: 'ses_owned' };
  engine.report({ id: job.id, kind: 'bound', ...binding });
  await engine.tickIssueEffects();
  engine.report({ id: job.id, kind: 'question', question: 'What color?' });
  intake(engine, 'issue_comment', comment(100, `@my-devbot answer ${job.id} Blue.`, 7), 'status-answer');
  await engine.tick();
  await engine.tickIssueEffects();
  const answer = (await engine.next())!;
  engine.report({ id: answer.id, kind: 'dispatch' });
  engine.report({ id: answer.id, kind: 'bound', ...binding });
  await engine.tickIssueEffects();
  engine.report({ id: answer.id, kind: 'ready', expected: answer.expected, changes: initialChanges });
  await engine.tickIssueEffects();
  assert.deepEqual(observed(), ['todo', 'inProgress', 'todo', 'inProgress']);
  await engine.tick();
  assert.equal(gh.issues.get(7), true);
  assert.equal(store.get(key)?.stage, 'published', 'issue notifications do not gate publication');
  assert.equal(gh.pullTitles.get(100), 'Devbot: work for issue #7');
  assert.match(gh.pullMap.get(100)!.body, /https:\/\/github\.com\/orion\/rocket\/issues\/7/);
  assert.doesNotMatch(gh.pullMap.get(100)!.body, /(?:fixes|closes)/i);
  await engine.tickIssueEffects();
  assert.deepEqual([...gh.developmentLinks], [`${repo.name}#7:100`], 'title/body references did not choose the issue');
  const pr = gh.pullMap.get(100)!;
  pr.body += '\n\nHuman review notes mentioning #9.\r\n';
  const annotated = pr.body;
  gh.developmentLinks.clear(); // existing PR without the link (e.g. a pre-upgrade publication)
  assert.deepEqual(observed(), ['todo', 'inProgress', 'todo', 'inProgress', 'inReview']);
  intake(engine, 'issue_comment', comment(101, '@my-devbot revise Change it.', 100, true), 'status-revision');
  await engine.tick();
  await engine.tickIssueEffects();
  const revision = (await engine.next())!;
  engine.report({ id: revision.id, kind: 'dispatch' });
  engine.report({ id: revision.id, kind: 'bound', ...binding });
  await engine.tickIssueEffects();
  engine.report({ id: revision.id, kind: 'blocked', reason: 'agent-blocked' });
  await engine.tickIssueEffects();
  assert.deepEqual(observed().slice(-3), ['inReview', 'todo', 'inProgress']);
  intake(engine, 'issue_comment', comment(102, '@my-devbot revise Try again.', 100, true), 'status-rerun');
  await engine.tick();
  quickReady(engine, (await engine.next())!);
  await engine.tick();
  await engine.tickIssueEffects();
  assert.deepEqual(gh.statuses.at(-1), [repo.name, 7, 'inReview']);
  assert.deepEqual(gh.projectStatuses, gh.statuses);
  assert.equal(gh.pullMap.size, 1);
  assert.deepEqual([...gh.developmentLinks], [`${repo.name}#7:100`]);
  assert.equal(gh.pullMap.get(100)!.body, annotated);
  assert.equal(gh.issues.get(7), true);
});

test('Development link retries survive restart, stay scoped to the verified PR and do not block publication or status', async (t) => {
  const db = path.join(temp('development', t), 'gateway.sqlite'), gh = new FakeGitHub(), time = clock();
  let store = new Store(db);
  t.after(() => store.close());
  const make = () => new Engine(store, config, gh, time.now, () => {});
  let engine = make();
  intake(engine, 'issues', tag(8), 'link-8');
  await engine.tick();
  quickReady(engine, (await engine.next())!);
  await engine.tick();
  const published = gh.pullMap.get(100)!;
  gh.pullMap.set(100, { ...published, body: 'Human PR, no ownership marker' });
  await engine.tickIssueEffects();
  assert.equal(store.get(`${repo.name}:8`)?.stage, 'published');
  assert.deepEqual(gh.statuses, [[repo.name, 8, 'inReview']]);
  assert.deepEqual(gh.projectStatuses, gh.statuses);
  assert.equal(gh.developmentLinks.size, 0);
  store.close(); store = new Store(db); engine = make();
  for (const wrong of [{ number: 101 }, { headRepoId: repo.id + 1 }, { head: rootSha }, { base: 'other' }]) {
    gh.pullMap.set(100, { ...published, ...wrong });
    time.progress(); await engine.tickIssueEffects();
    assert.equal(gh.developmentLinks.size, 0);
  }
  gh.pullMap.set(100, published);
  time.progress(); await engine.tickIssueEffects();
  assert.deepEqual([...gh.developmentLinks], [`${repo.name}#8:100`]);
  assert.equal(gh.commits.size, 1);
});

test('an unmerged close of a natively linked PR never completes its issue or Project', async (t) => {
  const store = new Store(':memory:'), gh = new FakeGitHub();
  t.after(() => store.close());
  const engine = new Engine(store, config, gh, clock().now);
  intake(engine, 'issues', tag(), 'link-before-close');
  await engine.tick(); quickReady(engine, (await engine.next())!); await engine.tick();
  await engine.tickIssueEffects();
  assert.deepEqual([...gh.developmentLinks], [`${repo.name}#7:100`]);
  const pr = gh.pullMap.get(100)!;
  pr.open = false;
  intake(engine, 'pull_request', mergedHook(pr), 'closed-not-merged');
  await engine.tick(); await engine.tickIssueEffects();
  assert.equal(gh.issues.get(7), true);
  assert.ok(!gh.writes.includes('close-7'));
  assert.ok(!gh.projectStatuses.some(([, , status]) => status === 'done'));
});

test('status retries survive restart; an old in-flight read cannot regress review or block publication', async (t) => {
  const database = path.join(temp('statuses', t), 'gateway.sqlite');
  let store = new Store(database);
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const time = clock();
  const notes: string[] = [];
  const create = () => new Engine(store, config, gh, time.now, (message) => notes.push(message));
  let engine = create();
  const original = gh.setIssueStatus.bind(gh);
  let attempts = 0;
  gh.setIssueStatus = async () => { attempts++; throw new GitHubError(429, 40_000); };
  intake(engine, 'issues', tag(), 'status-restart');
  await engine.tick();
  await engine.tickIssueEffects();
  assert.deepEqual(gh.projectStatuses, [[repo.name, 7, 'todo']], 'native retry does not hold the Project update');
  store.close();
  store = new Store(database);
  engine = create();
  time.progress(39_999);
  await engine.tickIssueEffects();
  assert.equal(attempts, 1);
  assert.match(notes.join(), /HTTP 429/);
  time.progress(1);
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  gh.setIssueStatus = async (...args) => {
    if (args[2] === 'todo') {
      reading.resolve();
      await release.promise;
    }
    return original(...args);
  };
  const delayed = engine.tickIssueEffects();
  await reading.promise;
  quickReady(engine, (await engine.next())!);
  await engine.tick();
  assert.equal(store.get(key)?.stage, 'published');
  await engine.tickIssueEffects(); // The effects lane is still busy; the main queue was not blocked.
  release.resolve();
  await delayed;
  assert.deepEqual(gh.statuses, []);
  store.close();
  store = new Store(database);
  engine = create();
  await engine.tickIssueEffects();
  assert.deepEqual(gh.statuses, [[repo.name, 7, 'inReview']]);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM status_writes WHERE target='issue'").get()?.n, 1);
});

test('an authorized issue command reapplies only its latest Project intent after exhausted credentials', async (t) => {
  const db = path.join(temp('project-reapply', t), 'gateway.sqlite');
  let store = new Store(db);
  t.after(() => store.close());
  const gh = new FakeGitHub(), time = clock(), notes: string[] = [];
  const make = () => new Engine(store, config, gh, time.now, (message) => notes.push(message));
  let engine = make();
  const send = (id: number, issue = 7, actor = 'writer', pull = false, text = '@my-devbot sync-project') =>
    intake(engine, 'issue_comment', comment(id, text, issue, pull, human(actor)), `sync-${id}`);
  intake(engine, 'issues', tag(), 'before-project-failure');
  await engine.tick();
  await engine.tickIssueEffects();
  const job = (await engine.next())!;
  const binding = { id: job.id, kind: 'bound' as const, session: 'ses_owned', worktree: '/local/worktree' };
  assert.equal(engine.report({ id: job.id, kind: 'dispatch' }), 'accepted');
  assert.equal(engine.report(binding), 'accepted');
  const original = gh.setProjectStatus.bind(gh);
  let attempts = 0;
  gh.setProjectStatus = async () => {
    attempts++;
    throw new ProjectStatusError('project-token-unavailable', undefined, new GitHubError(403));
  };
  for (let n = 0; n < 8; n++) { await engine.tickIssueEffects(); time.progress(); }
  assert.equal(engine.report(binding), 'accepted');
  await engine.tickIssueEffects();
  assert.equal(attempts, 8);
  assert.deepEqual(gh.projectStatuses, [[repo.name, 7, 'todo']]);
  assert.deepEqual(gh.statuses, [[repo.name, 7, 'todo'], [repo.name, 7, 'inProgress']]);
  assert.match(notes.at(-1)!, /project status orion\/rocket:7 inProgress: project-token-unavailable: GitHub HTTP 403 \(retries exhausted\)/);
  const before = store.get(key);
  store.close();
  store = new Store(db);
  engine = make();
  gh.setProjectStatus = original;
  send(401, 7, 'reader');
  send(402, 8);
  send(403, 7, 'writer', true);
  send(404, 7, 'writer', false, '@my-devbot sync-project Ready');
  for (let n = 0; n < 4; n++) { await engine.tick(); await engine.tickIssueEffects(); }
  assert.equal(gh.projectStatuses.length, 1);

  gh.setProjectStatus = async () => 'no-visible-items';
  send(405);
  await engine.tick();
  await engine.tickIssueEffects();
  assert.match(notes.at(-1)!, /orion\/rocket:7 inProgress: no visible Project items/);
  gh.setProjectStatus = original;
  send(406);
  await engine.tick();
  await engine.tickIssueEffects();
  assert.deepEqual(gh.projectStatuses.at(-1), [repo.name, 7, 'inProgress']);
  assert.deepEqual(store.get(key), before, 'the job, dispatch, session and label path are untouched');
  assert.equal(gh.statuses.length, 2);
  assert.equal(gh.commits.size, 0);

  const read = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  gh.setProjectStatus = async (...args) => {
    read.resolve();
    await release.promise;
    return original(...args);
  };
  send(407);
  await engine.tick();
  const pending = engine.tickIssueEffects();
  await read.promise;
  assert.equal(engine.report({ id: job.id, kind: 'ready', expected: job.expected, changes: initialChanges }), 'accepted');
  await engine.tick();
  send(408);
  await engine.tick();
  release.resolve();
  await pending;
  assert.equal(gh.projectStatuses.length, 2, 'the in-flight older status did not write');
  await engine.tickIssueEffects();
  assert.deepEqual(gh.projectStatuses.at(-1), [repo.name, 7, 'inReview']);
  assert.deepEqual(gh.statuses.at(-1), [repo.name, 7, 'inReview']);
});

test('default and staging issues close only for an authorized, verified merge and never on replay', async (t) => {
  for (const base of ['main', 'staging']) await t.test(base, async (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gh = new FakeGitHub();
    gh.refs.set('staging', rootSha);
    const time = clock();
    const scoped = { ...config, repositories: [{ ...repo, actors: ['maintainer'], ...(base === 'staging' ? { baseBranch: base } : {}) }] };
    const engine = new Engine(store, scoped, gh, time.now);
    intake(engine, 'issues', tag(), 'merge-start');
    await engine.tick();
    quickReady(engine, (await engine.next())!);
    await engine.tick();
    await engine.tickIssueEffects();
    assert.deepEqual([...gh.developmentLinks], [`${repo.name}#7:100`]);
    assert.equal(gh.pullMap.get(100)?.base, base);
    assert.equal(gh.issues.get(7), true);
    const { server, at } = await listening(engine);
    t.after(() => server.close());
    const hook = async (payload: ReturnType<typeof mergedHook>, delivery: string, signature?: string) => {
      const body = JSON.stringify(payload);
      return fetch(`${at}/github/webhook`, { method: 'POST', body, headers: {
        'x-hub-signature-256': signature ?? `sha256=${createHmac('sha256', signedSecret).update(body).digest('hex')}`,
        'x-github-event': 'pull_request', 'x-github-delivery': delivery,
      } });
    };
    const exact = { ...gh.pullMap.get(100)!, merged: true, open: false };
    const valid = mergedHook(exact);
    assert.equal((await hook(valid, 'forged', `sha256=${'0'.repeat(64)}`)).status, 401);
    assert.deepEqual(await (await hook(mergedHook({ ...exact, merged: false }), 'unmerged')).json(), { status: 'accepted' });
    await engine.tick();
    assert.equal(await engine.nextCleanup(scope.instance), null, 'still open at GitHub');
    assert.deepEqual(await (await hook(mergedHook({ ...exact, headRepoId: 46 }), 'fork')).json(), { status: 'ignored' });
    assert.deepEqual(await (await hook({ ...valid, installation: { id: 999 } }, 'wrong-app')).json(), { status: 'ignored' });
    for (const wrong of [{ number: 999 }, { base: 'wrong-base' }, { head: stageSha }]) {
      await hook(mergedHook({ ...exact, ...wrong }), `wrong-${Object.keys(wrong)[0]}`);
      await engine.tick();
      await engine.tickIssueEffects();
      assert.equal(gh.issues.get(7), true);
      assert.equal(await engine.nextCleanup(scope.instance), null);
    }
    // Even a correctly signed trigger alone cannot authorize a close.
    const invalids = [{ merged: false }, { base: 'wrong-base' }, { headRepoId: 46 },
      { body: 'Closes #7\nCloses #8' }, { author: 'somebody' }, { head: stageSha }, { number: 999 }];
    for (const [n, invalid] of invalids.entries()) {
      gh.pullMap.set(100, { ...exact, ...invalid });
      await hook(valid, `auth-wrong-${n}`);
      await engine.tick();
      await engine.tickIssueEffects();
      assert.equal(gh.issues.get(7), true);
      assert.equal(await engine.nextCleanup(scope.instance), null);
    }
    gh.pullMap.set(100, exact);
    gh.refs.delete(exact.branch); // Valid merge with GitHub's deleted head branch.
    const otherRoute = new Engine(store, { ...scoped, repositories: [{ ...scoped.repositories[0], route: 'stale' }] }, gh, time.now);
    assert.deepEqual(await (await hook(valid, 'real')).json(), { status: 'accepted' });
    await otherRoute.tick();
    await otherRoute.tickIssueEffects();
    assert.equal(gh.issues.get(7), true);
    if (base === 'main') gh.issues.set(7, false); // GitHub already auto-closed the linked issue.
    await engine.tick();
    await engine.tickIssueEffects();
    assert.equal(gh.issues.get(7), false);
    assert.equal(gh.issues.get(8), true);
    gh.issues.set(7, true); // A human reopening after completion must not trigger another close.
    assert.deepEqual(await (await hook(valid, 'real')).json(), { status: 'duplicate' });
    await hook(valid, 'semantic-replay');
    await engine.tick();
    await engine.tickIssueEffects();
    assert.equal(gh.issues.get(7), true);
    assert.equal(gh.writes.filter((x) => x === 'close-7').length, base === 'main' ? 0 : 1);
    assert.deepEqual(gh.projectStatuses.filter(([, , status]) => status === 'done'), [[repo.name, 7, 'done']]);
  });
});

test('rapid merge during ambiguous creation is reconciled, and transient closure retries after restart', async (t) => {
  const database = path.join(temp('rapid-merge', t), 'gateway.sqlite');
  let store = new Store(database);
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const time = clock();
  const make = () => new Engine(store, config, gh, time.now, () => {});
  let engine = make();
  const create = gh.createPull.bind(gh);
  gh.createPull = async (...args) => {
    await create(...args);
    const p = gh.pullMap.get(100)!;
    gh.pullMap.set(100, { ...p, open: false, merged: true });
    gh.refs.delete(p.branch);
    throw new Error('response lost');
  };
  intake(engine, 'issues', tag(), 'fast-merge');
  await engine.tick();
  quickReady(engine, (await engine.next())!);
  await engine.tick();
  assert.equal(store.get(key)?.pull, null);
  time.progress();
  await engine.tick();
  assert.equal(store.get(key)?.stage, 'published');
  assert.equal(store.get(key)?.pull, 100);
  gh.closeError = true;
  await engine.tickIssueEffects();
  assert.deepEqual(gh.statuses, [], 'do not write an open status after finding a merge');
  assert.deepEqual(gh.projectStatuses, [], 'Done must wait for closure to succeed');
  assert.equal(gh.issues.get(7), true);
  const cleanup = await engine.nextCleanup(scope.instance);
  assert.equal(cleanup?.head, gh.pullMap.get(100)?.head, 'failed issue closure does not hold local cleanup');
  assert.equal(await engine.claimCleanup(scope.instance, cleanup!.id, cleanup!.tree), 'accepted');
  assert.equal(engine.reportCleanup(scope.instance, cleanup!.id, 'local-archived'), 'accepted');
  store.close();
  store = new Store(database);
  engine = make();
  gh.closeError = false;
  time.progress();
  await engine.tickIssueEffects();
  assert.equal(gh.issues.get(7), false);
  assert.equal(gh.writes.filter((w) => w === 'create-pull').length, 1);
  assert.deepEqual(gh.projectStatuses, [[repo.name, 7, 'done']]);
});

test('a rapid unmerged close after an ambiguous PR create persists worker cleanup without changing issue state', async (t) => {
  const database = path.join(temp('rapid-close', t), 'gateway.sqlite');
  let store = new Store(database);
  t.after(() => store.close());
  const gh = new FakeGitHub(), time = clock();
  const make = () => new Engine(store, config, gh, time.now, () => {});
  let engine = make();
  gh.ambiguousPull = true;
  const verify = gh.verifyCommit.bind(gh);
  gh.verifyCommit = async (...args) => await verify(...args) ? { tree: stageSha } : null;
  intake(engine, 'issues', tag(), 'fast-close-start');
  await engine.tick();
  quickReady(engine, (await engine.next())!);
  await engine.tick();
  assert.equal(store.get(key)?.pull, null);
  const pull = { ...gh.pullMap.get(100)!, open: false };
  gh.pullMap.set(pull.number, pull);
  intake(engine, 'pull_request', mergedHook(pull), 'fast-close');
  await engine.tick();
  assert.equal(store.get(key)?.pull, 100);
  store.close();
  store = new Store(database);
  engine = make();
  gh.commitTree = async (): Promise<never> => assert.fail('cleanup should reuse the durable published tree');
  const offer = (await engine.nextCleanup(scope.instance))!;
  assert.equal(offer.head, pull.head);
  assert.equal(await engine.nextCleanup('other-instance'), null);
  assert.equal(await engine.claimCleanup('other-instance', offer.id, offer.tree), 'stale');
  assert.equal(engine.reportCleanup(scope.instance, offer.id, 'local-archived'), 'stale', 'a completion must follow authorization');
  assert.equal(engine.reportCleanup(scope.instance, offer.id, 'session-busy'), 'accepted');
  assert.equal(await engine.nextCleanup(scope.instance), null);
  time.progress();
  assert.equal((await engine.nextCleanup(scope.instance))?.id, offer.id);

  gh.pullMap.set(pull.number, { ...pull, open: true });
  assert.equal(await engine.claimCleanup(scope.instance, offer.id, offer.tree), 'stale', 'reopened PR cannot authorize deletion');
  assert.equal(store.cleanup(offer.id)?.claimed, 0);
  intake(engine, 'issue_comment', comment(501, '@my-devbot revise Keep working.', 100, true), 'revise-after-reopen');
  await engine.tick();
  const revision = (await engine.next())!;
  assert.equal(revision.kind, 'revise');
  gh.pullMap.set(pull.number, pull);
  intake(engine, 'pull_request', mergedHook(pull), 'close-during-revision');
  await engine.tick();
  time.progress();
  assert.equal(await engine.nextCleanup(scope.instance), null);
  assert.equal(await engine.claimCleanup(scope.instance, offer.id, offer.tree), 'stale', 'active revision cannot be cleaned');
  assert.equal(engine.report({ id: revision.id, kind: 'blocked', reason: 'agent-blocked' }), 'accepted');
  assert.equal(await engine.claimCleanup(scope.instance, offer.id, offer.tree), 'accepted');
  gh.pullMap.set(pull.number, { ...pull, open: true });
  intake(engine, 'issue_comment', comment(502, '@my-devbot revise Do not race cleanup.', 100, true), 'revise-after-claim');
  await engine.tick();
  assert.equal(await engine.next(), null, 'no revision is offered after the LAN received deletion authorization');
  assert.equal(await engine.claimCleanup(scope.instance, offer.id, offer.tree), 'stale');
  gh.pullMap.set(pull.number, pull);
  assert.equal(await engine.claimCleanup(scope.instance, offer.id, offer.tree), 'accepted');
  assert.equal(engine.reportCleanup(scope.instance, offer.id, 'local-archived'), 'accepted');
  assert.equal(engine.reportCleanup(scope.instance, offer.id, 'local-removal-rolled-back'), 'stale');
  assert.equal(engine.reportCleanup(scope.instance, offer.id, 'local-archived'), 'stale');
  intake(engine, 'pull_request', mergedHook(pull), 'close-replay');
  await engine.tick();
  assert.equal(await engine.nextCleanup(scope.instance), null);
  assert.equal(gh.issues.get(7), true);
  assert.ok(!gh.projectStatuses.some(([, , status]) => status === 'done'));
  assert.equal(gh.refs.get(pull.branch), pull.head);
  assert.equal(gh.writes.filter((w) => w === 'create-pull').length, 1);
});

test('a matching close signal does not authorize cleanup when the saved PR ownership no longer verifies', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gh = new FakeGitHub(), notes: string[] = [];
  const engine = new Engine(store, config, gh, clock().now, (text) => notes.push(text));
  intake(engine, 'issues', tag(), 'cleanup-pr-check');
  await engine.tick();
  quickReady(engine, (await engine.next())!);
  await engine.tick();
  const pull = { ...gh.pullMap.get(100)!, open: false };
  gh.pullMap.set(pull.number, pull);
  intake(engine, 'pull_request', mergedHook(pull), 'cleanup-unverified-close');
  await engine.tick();
  const offer = (await engine.nextCleanup(scope.instance))!;
  gh.pullMap.set(pull.number, { ...pull, body: 'no longer marked' }); // ownership changed between offer and claim
  assert.equal(await engine.claimCleanup(scope.instance, offer.id, rootSha), 'stale', 'tree cannot be substituted');
  assert.equal(await engine.claimCleanup(scope.instance, offer.id, offer.tree), 'stale');
  assert.equal(store.cleanup(offer.id)?.done, 1);
  assert.equal(store.cleanup(offer.id)?.claimed, 0);
  assert.match(notes.at(-1)!, /closed PR does not match the saved publication/);
  assert.equal(await engine.nextCleanup(scope.instance), null);
  assert.equal(gh.issues.get(7), true);
});

test('ambiguous PR create plus an early unmerged close waits for the exact REST closure', async (t) => {
  const store = new Store(':memory:'), gh = new FakeGitHub(), time = clock();
  t.after(() => store.close());
  gh.ambiguousPull = true;
  const engine = new Engine(store, config, gh, time.now, () => {});
  intake(engine, 'issues', tag(), 'early-start');
  await engine.tick(); quickReady(engine, (await engine.next())!); await engine.tick();
  assert.equal(store.get(key)?.pull, null);
  const pr = gh.pullMap.get(100)!;
  intake(engine, 'pull_request', mergedHook({ ...pr, open: false }), 'early-close');
  await engine.tick();
  assert.equal(store.get(key)?.pull, pr.number);
  assert.equal(await engine.nextCleanup(scope.instance), null);
  pr.open = false; time.progress();
  const offer = (await engine.nextCleanup(scope.instance))!;
  assert.equal(offer.pull, pr.number);
  assert.equal(await engine.claimCleanup(scope.instance, offer.id, offer.tree), 'accepted');
  await engine.tickIssueEffects();
  assert.equal(gh.issues.get(7), true);
  assert.ok(!gh.projectStatuses.some(([, , status]) => status === 'done'));
});

test('a merge cancels an in-flight review intent before its mutation and serializes closing', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const engine = new Engine(store, config, gh, clock().now);
  intake(engine, 'issues', tag(), 'merge-order');
  await engine.tick();
  quickReady(engine, (await engine.next())!);
  await engine.tick();
  const read = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = gh.setIssueStatus.bind(gh);
  gh.setIssueStatus = async (...args) => {
    assert.equal(args[2], 'inReview');
    read.resolve();
    await release.promise;
    return write(...args);
  };
  const status = engine.tickIssueEffects();
  await read.promise;
  const merged = { ...gh.pullMap.get(100)!, open: false, merged: true };
  gh.pullMap.set(100, merged);
  assert.equal(intake(engine, 'pull_request', mergedHook(merged), 'merged-while-checking-status'), 'accepted');
  await engine.tick();
  await engine.tickIssueEffects();
  assert.equal(gh.issues.get(7), true, 'do not close while a status request could still write');
  release.resolve();
  await status;
  await engine.tickIssueEffects();
  await engine.tickIssueEffects();
  assert.equal(gh.issues.get(7), false);
  assert.deepEqual(gh.statuses, []);
});

test('Project retries are independent of native preview and completed closure, survive restart, and respect throttling', async (t) => {
  const db = path.join(temp('project-retries', t), 'gateway.sqlite');
  let store = new Store(db);
  t.after(() => store.close());
  const gh = new FakeGitHub(), time = clock(), notes: string[] = [];
  const make = () => new Engine(store, config, gh, time.now, (message) => notes.push(message));
  let engine = make();
  let projectAttempts = 0, limited = false;
  const projectWrite = gh.setProjectStatus.bind(gh);
  gh.setIssueStatus = async () => 'preview-unavailable';
  gh.setProjectStatus = async (...args) => {
    projectAttempts++;
    if (limited) throw new ProjectStatusError('project-update-failed', 5, new GitHubError(429, 40_000));
    return projectWrite(...args);
  };
  intake(engine, 'issues', tag(), 'project-start');
  await engine.tick();
  await engine.tickIssueEffects();
  assert.deepEqual(gh.projectStatuses, [[repo.name, 7, 'todo']]);
  assert.ok(notes.some((n) => n.includes('issue status') && n.includes('preview unavailable')));
  quickReady(engine, (await engine.next())!);
  await engine.tick();
  const merged = { ...gh.pullMap.get(100)!, merged: true, open: false };
  gh.pullMap.set(100, merged);
  intake(engine, 'pull_request', mergedHook(merged), 'close-despite-project-failure');
  await engine.tick();
  limited = true;
  await engine.tickIssueEffects();
  assert.equal(gh.issues.get(7), false);
  assert.deepEqual(notes.at(-1), 'project status orion/rocket:7 done: project-update-failed (project #5): GitHub HTTP 429');
  store.close();
  store = new Store(db);
  engine = make();
  limited = false;
  time.progress(39_999);
  await engine.tickIssueEffects();
  assert.equal(projectAttempts, 2);
  time.progress(1);
  await engine.tickIssueEffects();
  assert.deepEqual(gh.projectStatuses, [[repo.name, 7, 'todo'], [repo.name, 7, 'done']]);
  assert.equal(gh.writes.filter((w) => w === 'close-7').length, 1);
  intake(engine, 'issue_comment', comment(701, '@my-devbot sync-project', 7), 'sync-completed');
  await engine.tick();
  await engine.tickIssueEffects();
  assert.deepEqual(gh.projectStatuses.at(-1), [repo.name, 7, 'done']);
  assert.equal(projectAttempts, 4);
  assert.equal(gh.writes.filter((w) => w === 'close-7').length, 1);
});

test('native status wire uses exact documented names, existing scope, and never knowingly reopens', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let before: unknown = { number: 7, state: 'open', status: null };
  let after: unknown;
  const patch: unknown[] = [];
  let current = true;
  let afterRead: (() => void) | undefined;
  let tokenCalls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-github-api-version'), '2026-03-10');
    if (String(input).endsWith('/installations/123/access_tokens')) {
      tokenCalls++;
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init?.body)), { repository_ids: [45], permissions: {
        contents: 'write', issues: 'write', pull_requests: 'write',
      } });
      return Response.json({ token: 'fake-issue-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.equal(input, 'https://api.github.com/repos/orion/rocket/issues/7');
    assert.equal(headers.get('authorization'), 'Bearer fake-issue-token');
    if (init?.method === 'GET') {
      afterRead?.();
      return Response.json(before);
    }
    assert.equal(init?.method, 'PATCH');
    patch.push(JSON.parse(String(init?.body)));
    return Response.json(after);
  };
  const app = new GitHubApp(config.appId, privateKey, config.botLogin, fetcher);
  const isCurrent = () => current;
  for (const [stage, name, category] of [['todo', 'Todo', 'planned'], ['inProgress', 'In progress', 'started'],
    ['inReview', 'In review', 'started']] as const) {
    after = { number: 7, state: 'open', status: { id: 515, name, category } };
    assert.equal(await app.setIssueStatus(repo, 7, stage, isCurrent), 'applied');
    assert.deepEqual(patch.at(-1), { status: name });
  }
  after = { number: 7, state: 'open' };
  assert.equal(await app.setIssueStatus(repo, 7, 'todo', isCurrent), 'preview-unavailable');
  after = { number: 7, state: 'open', status: { id: 50, name: 'Todo', category: 'started' } };
  await assert.rejects(app.setIssueStatus(repo, 7, 'todo', isCurrent), new IssueStatusError('status-not-applied'));
  const prior = patch.length;
  before = { number: 7, state: 'open', status: { id: 51, name: 'Todo', category: 'planned' } };
  assert.equal(await app.setIssueStatus(repo, 7, 'todo', isCurrent), 'applied');
  before = { number: 7, state: 'closed' };
  assert.equal(await app.setIssueStatus(repo, 7, 'todo', isCurrent), 'closed');
  before = { number: 7, state: 'open', pull_request: {} };
  await assert.rejects(app.setIssueStatus(repo, 7, 'todo', isCurrent), new IssueStatusError('issue-unavailable'));
  before = { number: 7, state: 'open' };
  afterRead = () => { current = false; };
  assert.equal(await app.setIssueStatus(repo, 7, 'todo', isCurrent), 'superseded');
  assert.equal(patch.length, prior);
  after = { number: 7, state: 'closed', status: { id: 52, name: 'Done', category: 'completed' } };
  await app.closeIssue(repo, 7);
  assert.deepEqual(patch.at(-1), { state: 'closed', state_reason: 'completed' });
  assert.equal(tokenCalls, 1);
});

test('agent failure comments are actionable and redact malformed causes, with no PR', async (t) => {
  for (const [name, reason, message] of [
    ['typed', { cause: 'typecheck-failed' }, 'Type checks failed.'],
    ['legacy', {}, 'reported a blocker without a recognized cause'],
    ['malformed', { cause: '/home/private/key TOKEN=do_not_show' }, 'did not return a current, recognized outcome'],
    ['permission', { cause: 'tool-permission' }, 'cannot approve it from GitHub'],
  ] as const) await t.test(name, async (t) => {
    const gh = new FakeGitHub();
    const time = clock();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const engine = new Engine(store, config, gh, time.now);
    const dir = temp('failure-comment', t);
    const gateway: Gateway = {
      next: () => engine.next(),
      async report(value) { assert.equal(engine.report(value), 'accepted'); return 'accepted'; },
    };
    intake(engine, 'issues', tag(), 'report-failure');
    await engine.tick();
    const id = store.get(key)!.job.id;
    const runner = new Runner(new FileJournal(dir), gateway, {
      async start() { return { sessionId: 'ses_test', directory: '/tree' }; },
      async send() { throw Error('unused'); },
      async status() { return { status: 'idle' }; },
      async lastReply() { return { reply: `DEVBOT_OUTCOME ${JSON.stringify({ turn: id, state: 'blocked', ...reason })}` }; },
    }, {
      async prepare() { return '/tree'; },
      async collectChanges() { assert.fail('a blocked outcome must never capture or publish a diff'); },
    }, { agent: 'devbot-builder', model: 'test/model', turnMinutes: 45 }, time.now);
    await runner.tick();
    time.progress(31_000);
    await runner.tick();
    for (let i = 0; i < 4; i++) await engine.tick();
    const comments = [...gh.comments.values()];
    assert.equal(comments.filter((s) => s.includes(message)).length, 1);
    assert.ok(comments.every((s) => !/TOKEN|\/home\/private|\bpassed\b/i.test(s)));
    assert.equal(store.get(key)?.stage, 'blocked');
    assert.equal(gh.pullMap.size, 0);
    assert.equal(gh.issues.get(7), true);
  });
});

test('gateway intake failure is durable and comments only on an authenticated, authorized issue', async (t) => {
  const db = path.join(temp('intake-failure', t), 'state.sqlite');
  let store = new Store(db);
  t.after(() => store.close());
  const gh = new FakeGitHub();
  const time = clock();
  const notes: string[] = [];
  const make = () => new Engine(store, config, gh, time.now, (message) => notes.push(message));
  let engine = make();
  gh.defaultBranch = async () => { throw new GitHubError(403); };
  const permission = gh.permission.bind(gh);
  gh.permission = async (repo, actor) => {
    if (actor === 'unknown') throw Error('private /path raw exception');
    return permission(repo, actor);
  };
  gh.commentError = true;
  intake(engine, 'issues', tag(), 'authorized');
  intake(engine, 'issues', tag(8, human('unknown')), 'unconfirmed');
  intake(engine, 'issues', tag(9, human('writer')), 'unauthorized');
  for (let i = 0; i < 20; i++) { await engine.tick(); time.progress(); }
  assert.deepEqual([...gh.comments.values()], []);
  store.close();
  store = new Store(db);
  engine = make();
  gh.commentError = false;
  await engine.tick();
  assert.equal(gh.comments.size, 1);
  assert.match([...gh.comments.values()][0], /stopped retrying.*GitHub denied.*Reapply/);
  assert.deepEqual(gh.writes, ['notice-7']);
  assert.equal(store.get(key), undefined);
  assert.ok(notes.every((s) => !s.includes('/path')));
});
