import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { createServiceHost, OPENCHAMBER_HOST_CALLBACK_URL_ENV, SERVICE_HOST_PATH } from '@openchamber/sdk';
import type { GuestSessionEventRequest } from '@openchamber/sdk';
import { serviceHostCallSchema } from '@openchamber/sdk/schemas';
import type { Cleanup, Job, Report } from '../src/common.ts';
import { Engine } from '../src/gateway/engine.ts';
import { gatewayServer } from '../src/gateway/http.ts';
import { Store } from '../src/gateway/store.ts';
import { takeEvent } from '../src/gateway/webhook.ts';
import { GitWork, normalizeOrigin, WorkError } from '../src/worker/git.ts';
import { FileJournal, RemoteGateway, Runner, SessionBindings, readOutcome } from '../src/worker/runner.ts';
import type { Gateway } from '../src/worker/runner.ts';
import { config, FakeGitHub, repo, rootSha, scope, temp, workerSecret } from './fixtures.ts';

const makeJob = (sha = rootSha): Job => ({
  id: randomUUID(), route: repo.route, repo: 'orion/rocket', issue: 7, branch: 'devbot/issue-7', base: 'staging', rootSha: sha,
  expected: sha, pull: null, session: null, worktree: null, kind: 'start', clean: true, text: 'Fix the cabin.',
});
const resultLine = (job: Job, state: string) => `DEVBOT_OUTCOME {"turn":"${job.id}","state":"${state}"}`;
const settings = { agent: 'devbot-builder', model: 'test/model', turnMinutes: 45 } as const;

test('GitHub HTTPS, SSH and SCP-style origin URLs are normalized, and other origins are rejected', () => {
  for (const [url, protocol] of [
    ['https://github.com/Orion/Rocket.git', 'https'],
    ['git@github.com:Orion/Rocket.git', 'ssh'],
    ['ssh://git@github.com/Orion/Rocket', 'ssh'],
  ] as const) {
    assert.deepEqual(normalizeOrigin(url), { name: 'orion/rocket', protocol });
  }
  for (const bad of [
    'https://github.com.bad.example/orion/rocket', 'https://user@github.com/orion/rocket',
    'ssh://git@github.com:2222/orion/rocket.git', 'https://github.com/orion/rocket.git?x',
    '/mnt/something/rocket.git', 'file:///home/code/rocket', 'git@github.com:/orion/rocket',
  ]) assert.equal(normalizeOrigin(bad), null);
});

test('real Git worktree publishes exact allowed changes without a validator and preserves the checkout', async (t) => {
  const root = temp('worktree', t);
  const source = path.join(root, 'clone-with-unrelated-name');
  const data = path.join(root, 'state');
  mkdirSync(source);
  mkdirSync(data);
  const git = (cwd: string, args: string[], input?: string) => execFileSync('git', args, {
    cwd, input, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
  const g = (args: string[], input?: string) => git(source, args, input);
  g(['init', '--quiet', '--initial-branch=personal']);
  const synthesize = (contents: string, parent?: string) => {
    const blob = g(['hash-object', '-w', '--stdin'], contents);
    const tree = g(['mktree'], `100644 blob ${blob}\tresult.txt\n`);
    // Detached synthetic object in this temporary fixture only. No commit in a real repository.
    return g(['hash-object', '-w', '-t', 'commit', '--stdin'],
      `tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author Test Fixture <fixture@example.org> 1700000000 +0000\ncommitter Test Fixture <fixture@example.org> 1700000000 +0000\n\nTemporary fixture\n`);
  };
  const personal = synthesize('personal checkout\n');
  const intakePin = synthesize('staging at intake\n');
  const staging = synthesize('staging at first offer\n', intakePin);
  const later = synthesize('staging advanced after first offer\n', staging);
  g(['update-ref', 'refs/heads/personal', personal]);
  g(['read-tree', personal]);
  g(['checkout-index', '--all']);
  g(['remote', 'add', 'origin', 'git@github.com:Other/Rocket.git']);
  writeFileSync(path.join(source, 'result.txt'), 'maintainer edits left untouched\n');
  const mapping = { 'orion/rocket': { name: repo.name, route: repo.route,
    local: source, worktreeRoot: 'fixture', sshIdentity: 'deploy-key' } } as const;
  const gh = new FakeGitHub();
  gh.refs.set('staging', intakePin);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const engine = new Engine(store, { ...config, repositories: [{ ...repo, baseBranch: 'staging' }] }, gh);
  const intake = takeEvent('issues', {
    action: 'labeled', sender: { login: 'maintainer', type: 'User' }, label: { name: 'devbot' },
    repository: { full_name: repo.name, id: repo.id }, installation: { id: repo.installation },
    issue: { number: 7, title: 'Fixture', body: 'Fix it.', state: 'open' },
  }, engine.config, 'fixture-intake');
  assert.ok(intake);
  assert.equal(store.accept('fixture-intake', intake, 0), 'accepted');
  await engine.tick();
  assert.equal(store.get('orion/rocket:7')?.job.rootSha, intakePin);
  gh.refs.set('staging', staging);
  gh.comparisons.set(`${intakePin}...${staging}`, true);
  const job = (await engine.next(scope.instance))!;
  assert.equal(job.rootSha, staging);
  assert.equal(job.expected, staging);
  gh.refs.set('staging', later);
  let fetchedTip: string | undefined;
  let fetches = 0;
  const work = new GitWork(mapping, data, async (cwd, remote, refspec) => {
    fetches++;
    assert.equal(cwd, source);
    assert.equal(remote, 'git@github.com:orion/rocket.git');
    assert.match(refspec, /^\+refs\/heads\/(?:staging|devbot\/issue-7):refs\/devbot\/fetched\/7$/);
    if (!fetchedTip) throw Error('remote branch missing');
    g(['update-ref', 'refs/devbot/fetched/7', refspec.includes('/staging:') ? fetchedTip : published]);
  });
  await assert.rejects(work.prepare(job), new WorkError('worktree-unavailable'));
  assert.equal(fetches, 0);
  g(['remote', 'set-url', 'origin', 'ssh://git@github.com/Orion/Rocket.git']);
  await assert.rejects(work.prepare(job), new WorkError('worktree-unavailable'));
  const key = path.join(data, 'ssh/orion/rocket');
  mkdirSync(path.dirname(key), { recursive: true, mode: 0o700 });
  writeFileSync(key, 'fixture (never passed to ssh)', { mode: 0o600 });
  const status = g(['status', '--porcelain']);
  // A stale private ref must not mask a fetch failure; a moved remote must not be used either.
  g(['update-ref', 'refs/devbot/fetched/7', staging]);
  await assert.rejects(work.prepare(job), new WorkError('worktree-unavailable'));
  fetchedTip = personal;
  await assert.rejects(work.prepare(job), new WorkError('worktree-unavailable'));
  assert.equal(g(['worktree', 'list', '--porcelain']).includes('devbot/issue-7'), false);
  fetchedTip = later;
  const worktree = await work.prepare(job);
  assert.equal(path.dirname(worktree), path.join(data, 'worktrees/fixture'));
  assert.equal(fetches, 3);
  assert.equal(git(worktree, ['branch', '--show-current']), 'devbot/issue-7');
  assert.equal(git(worktree, ['rev-parse', 'HEAD']), staging);
  assert.equal(g(['branch', '--show-current']), 'personal');
  assert.equal(g(['rev-parse', 'HEAD']), personal);
  assert.equal(g(['status', '--porcelain']), status);
  assert.equal(readFileSync(path.join(source, 'result.txt'), 'utf8'), 'maintainer edits left untouched\n');
  assert.equal(readFileSync(path.join(worktree, 'result.txt'), 'utf8'), 'staging at first offer\n');
  await assert.rejects(work.collectChanges(job, worktree), new WorkError('no-changes'));
  writeFileSync(path.join(worktree, 'result.txt'), 'verified\n');
  const changes = await work.collectChanges(job, worktree);
  assert.deepEqual(changes, [
    { path: 'result.txt', contents: Buffer.from('verified\n').toString('base64') },
  ]);
  assert.equal(git(worktree, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(worktree, ['rev-parse', 'HEAD']), staging);
  assert.equal(engine.report(scope.instance, { id: job.id, kind: 'dispatch' }), 'accepted');
  assert.equal(engine.report(scope.instance, { id: job.id, kind: 'bound', session: 'ses_owned', worktree }), 'accepted');
  assert.equal(engine.report(scope.instance, { id: job.id, kind: 'ready', expected: job.expected, changes }), 'accepted');
  await engine.tick();
  assert.equal(gh.pullMap.get(100)?.base, 'staging');
  assert.equal([...gh.commits.values()][0]?.expected, staging);
  const published = synthesize('verified\n', staging);
  const revise: Job = { ...job, id: randomUUID(), kind: 'revise', expected: published, pull: 100, session: 'ses_owned', worktree };
  assert.equal(await work.prepare(revise), worktree);
  assert.equal(fetches, 4);
  await assert.rejects(work.collectChanges(revise, worktree), new WorkError('no-changes'));
  mkdirSync(path.join(worktree, '.github'));
  writeFileSync(path.join(worktree, '.github', 'automation.yml'), 'unsafe');
  await assert.rejects(work.collectChanges(job, worktree), new WorkError('unsafe-changes'));

  const pull = { ...gh.pullMap.get(100)!, open: false };
  const tree = g(['rev-parse', `${published}^{tree}`]);
  const cleanup: Cleanup = { id: randomUUID(), route: job.route, repo: job.repo, issue: job.issue,
    pull: pull.number, rootSha: job.rootSha, head: pull.head, tree, session: 'ses_owned', worktree };
  const unexpectedAuthorization = async (): Promise<never> => assert.fail('unsafe snapshots must not be authorized');
  assert.equal(await work.cleanup(cleanup, unexpectedAuthorization), 'local-snapshot-unverified');
  assert.equal(readFileSync(path.join(worktree, '.github', 'automation.yml'), 'utf8'), 'unsafe');
  rmSync(path.join(worktree, '.github', 'automation.yml'));
  rmdirSync(path.join(worktree, '.github'));
  g(['config', 'core.excludesFile', path.join(root, 'ignore')]);
  writeFileSync(path.join(root, 'ignore'), 'operator-notes.txt\n');
  writeFileSync(path.join(worktree, 'operator-notes.txt'), 'private\n');
  assert.equal(await work.cleanup(cleanup, unexpectedAuthorization), 'local-snapshot-unverified');
  assert.equal(readFileSync(path.join(worktree, 'operator-notes.txt'), 'utf8'), 'private\n');
  rmSync(path.join(worktree, 'operator-notes.txt'));
  git(worktree, ['add', 'result.txt']);
  assert.equal(await work.cleanup(cleanup, unexpectedAuthorization), 'local-snapshot-unverified');
  git(worktree, ['reset', 'HEAD', '--', 'result.txt']);
  g(['update-ref', `refs/heads/${job.branch}`, later, staging]);
  assert.equal(await work.cleanup(cleanup, unexpectedAuthorization), 'local-snapshot-unverified');
  assert.equal(g(['rev-parse', `refs/heads/${job.branch}`]), later);
  // Remove only our synthetic ref edits from the temporary fixture to restore the original reflog.
  g(['update-ref', `refs/heads/${job.branch}`, staging, later]);
  g(['reflog', 'delete', `${job.branch}@{0}`]);
  g(['reflog', 'delete', `${job.branch}@{0}`]);
  assert.equal(g(['reflog', 'show', '--format=%H%x09%gs', job.branch]), `${staging}\tbranch: Created from ${staging}`);

  let approvals = 0;
  assert.equal(await work.cleanup(cleanup, async () => ++approvals === 1), 'local-removal-rolled-back');
  assert.equal(approvals, 2);
  assert.equal(readFileSync(path.join(worktree, 'result.txt'), 'utf8'), 'verified\n');
  assert.equal(existsSync(`${worktree}.cleanup-${cleanup.id}`), false);

  gh.pullMap.set(pull.number, pull);
  gh.commitTree = async (_repo, head) => head === pull.head ? tree : null;
  const closed = takeEvent('pull_request', {
    action: 'closed', number: pull.number, repository: { full_name: repo.name, id: repo.id },
    installation: { id: repo.installation }, pull_request: { number: pull.number, state: 'closed', merged: false,
      head: { ref: pull.branch, sha: pull.head, repo: { full_name: repo.name, id: repo.id } },
      base: { ref: pull.base, repo: { full_name: repo.name, id: repo.id } } },
  }, engine.config, 'fixture-close');
  assert.ok(closed);
  store.accept('fixture-close', closed, 0);
  await engine.tick();

  const server = gatewayServer(engine, 'fixture-webhook-secret');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client: typeof fetch = (url, init) => fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}${new URL(String(url)).pathname}`, init);
  const bindings = new SessionBindings(data, scope);
  bindings.record(job, cleanup.session, worktree);
  const bootstrap = { ...scope, token: workerSecret, selection: { model: 'test/model', agent: 'devbot-builder' } };
  const gateway = new RemoteGateway(bootstrap, bindings, client);
  await gateway.refresh();
  const host = {
    async start(): Promise<never> { assert.fail('cleanup does not start a session'); },
    async send(): Promise<never> { assert.fail('cleanup does not send a prompt'); },
    async status(id: string) { assert.equal(id, cleanup.session); return { status: 'idle' as const }; },
    async lastReply(): Promise<never> { assert.fail('cleanup does not read replies'); },
  };
  const runner = new Runner(new FileJournal(data, scope), gateway, host, work, settings);
  await runner.tick();
  const offered = gateway.cleanupOffer();
  assert.ok(offered);
  assert.equal(store.cleanup(offered.id)?.result, 'removed');
  assert.equal(existsSync(worktree), false);
  assert.equal(g(['for-each-ref', '--format=%(refname)', `refs/heads/${job.branch}`]), '');
  assert.equal(g(['worktree', 'list', '--porcelain']).includes(worktree), false);
  assert.equal(g(['rev-parse', 'refs/devbot/fetched/7']), published);
  assert.equal(g(['status', '--porcelain']), status);
  assert.equal(readFileSync(path.join(source, 'result.txt'), 'utf8'), 'maintainer edits left untouched\n');
  assert.equal(gh.issues.get(7), true);
  assert.equal(gh.refs.get(job.branch), pull.head);
  assert.equal(bindings.matches(job, cleanup.session, worktree), true);
  assert.equal(await work.cleanup(offered, async () => true), 'removed');

  await work.prepare(job);
  writeFileSync(path.join(worktree, 'result.txt'), 'verified\n');
  const interrupted = { ...cleanup, id: randomUUID() };
  approvals = 0;
  assert.equal(await work.cleanup(interrupted, async () => {
    if (++approvals === 2) {
      // Simulate an interruption after worktree removal but before local ref removal.
      g(['worktree', 'remove', '--force', `${worktree}.cleanup-${interrupted.id}`]);
    }
    return true;
  }), 'local-removal-incomplete');
  assert.equal(g(['rev-parse', job.branch]), staging);
  assert.equal(await new GitWork(mapping, data).cleanup(interrupted, async () => true), 'removed');
  assert.equal(g(['for-each-ref', '--format=%(refname)', `refs/heads/${job.branch}`]), '');

  await work.prepare(job);
  writeFileSync(path.join(worktree, 'result.txt'), 'verified\n');
  const replaced = { ...cleanup, id: randomUUID() };
  approvals = 0;
  assert.equal(await work.cleanup(replaced, async () => {
    if (++approvals === 2) {
      g(['worktree', 'remove', '--force', `${worktree}.cleanup-${replaced.id}`]);
      g(['branch', '-D', job.branch]);
      g(['branch', job.branch, staging]);
    }
    return true;
  }), 'local-removal-incomplete');
  assert.equal(await work.cleanup(replaced, unexpectedAuthorization), 'local-snapshot-unverified');
  assert.equal(g(['rev-parse', job.branch]), staging, 'a replacement ref at the exact original SHA is preserved');
  g(['branch', '-D', job.branch]);

  g(['branch', job.branch, staging]);
  assert.equal(await work.cleanup({ ...cleanup, id: randomUUID() }, unexpectedAuthorization), 'local-snapshot-unverified');
  assert.equal(g(['rev-parse', job.branch]), staging, 'a branch without our owned worktree/checkpoint is preserved');
});

test('strict outcome parser rejects old nonce, extra text, unbounded findings and links', () => {
  const job = makeJob();
  assert.equal(readOutcome(resultLine(job, 'ready'), job.id)?.state, 'ready');
  assert.equal(readOutcome(resultLine(makeJob(), 'ready'), job.id), null);
  assert.equal(readOutcome(`The agent is ready.\n${resultLine(job, 'ready')}`, job.id), null);
  for (const question of ['See https://example.org and answer?', 'Which @team?', 'Is your API key correct?', `${'A'.repeat(501)}?`]) {
    const line = 'DEVBOT_OUTCOME ' + JSON.stringify({ turn: job.id, state: 'question', question });
    assert.equal(readOutcome(line, job.id), null);
  }
});

test('real 2.8.1 SDK wire keeps explicit selectors, omits only the default agent, and never replays an unconfirmed start', async (t) => {
  for (const [description, runtime, failure] of [
    ['named agent', { model: 'openai/gpt-6.2-sol-ultrafast', agent: 'Existing.build' }, undefined],
    ['host default agent', { model: 'test/model' }, undefined],
    ['unknown agent', { model: 'test/model', agent: 'missing' }, 'Unknown agent'],
    ['subagent', { model: 'test/model', agent: 'hidden-helper' }, 'Agent is a subagent'],
    ['unknown model', { model: 'test/missing', agent: 'devbot-builder' }, 'Unknown model'],
  ] as const) await t.test(description, async (t) => {
    const job = makeJob();
    const worktree = '/local/worktree';
    const wire: unknown[] = [];
    const seen: Report[] = [];
    const server = createServer(async (req, res) => {
      assert.equal(req.url, SERVICE_HOST_PATH);
      assert.equal(req.headers.authorization, 'Bearer synthetic-service-token');
      let raw = '';
      for await (const piece of req) raw += piece;
      const original = JSON.parse(raw);
      const call = serviceHostCallSchema.parse(original);
      switch (call.method) {
        case 'sessions.start':
          wire.push(original.input);
          if (failure) {
            res.writeHead(400).end(JSON.stringify({ error: { code: 'OPENCHAMBER_HOST_FAILED', message: failure } }));
          } else {
            // The 2.8.1 guest callback projects this response even when the internal
            // session creation result has promptDispatched: false.
            res.writeHead(200).end(JSON.stringify({ result: { sessionId: 'ses_created', directory: worktree } }));
          }
          break;
        case 'sessions.status': res.end(JSON.stringify({ result: { status: 'idle' } })); break;
        case 'sessions.lastReply': res.end(JSON.stringify({ result: { reply: resultLine(makeJob(), 'ready') } })); break;
        default: assert.fail(`unexpected SDK call ${call.method}`);
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const host = createServiceHost({ env: {
      [OPENCHAMBER_HOST_CALLBACK_URL_ENV]: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      OPENCHAMBER_SERVICE_TOKEN: 'synthetic-service-token',
    } });
    const gateway: Gateway = {
      async next() { return { ...job, dispatchRecorded: seen.length > 0 }; },
      async report(value) { seen.push(value); return 'accepted'; },
    };
    const work = {
      async prepare() { return worktree; },
      async collectChanges(): Promise<never> { assert.fail('a session ID alone cannot authorize change collection'); },
    };
    const journal = new FileJournal(temp('sdk-selection', t), scope);
    let now = Date.now();
    const createRunner = () => new Runner(journal, gateway, host.sessions, work, { ...runtime, turnMinutes: 45 }, () => now);
    await createRunner().tick();
    now += 65_000;
    await createRunner().tick();
    assert.deepEqual(wire, [{
      ...runtime, directory: worktree, title: `Devbot ${job.repo} #${job.issue} [${job.id}]`,
      prompt: (wire[0] as { prompt: string }).prompt,
    }]);
    assert.deepEqual(seen.map((r) => r.kind), failure ? ['dispatch', 'blocked'] : ['dispatch', 'bound', 'blocked']);
    assert.deepEqual(seen.at(-1), {
      id: job.id, kind: 'blocked', reason: failure ? 'host-start-uncertain' : 'turn-uncertain',
    });
  });
});

test('restart after ambiguous SDK start never creates a second session; unrelated callbacks are ignored', async (t) => {
  const dir = temp('ambiguous-start', t);
  const job = makeJob();
  let at = Date.now();
  let starts = 0;
  const reports: Report[] = [];
  let active: Job | null = job;
  const gateway: Gateway = {
    async next() { return active; },
    async report(value) {
      if (value.kind === 'dispatch') active = { ...job, dispatchRecorded: true };
      else {
        reports.push(value);
        if (value.kind !== 'bound') active = null;
      }
      return 'accepted';
    },
  };
  let title: string | undefined;
  const host = {
    async start(input: { title?: string }): Promise<never> {
      starts++;
      title = input.title;
      throw Error('timeout after host may have created session');
    },
    async send(): Promise<never> { throw Error('unexpected send'); },
    async status() { return { status: 'idle' as const }; },
    async lastReply() { return { reply: resultLine(job, 'blocked') }; },
  };
  const work = {
    async prepare() { return '/local/worktree'; },
    async collectChanges(): Promise<never> { throw Error('must not collect changes'); },
  };
  let runner = new Runner(new FileJournal(dir, scope), gateway, host, work, settings, () => at);
  await runner.tick();
  const event: GuestSessionEventRequest = {
    v: 1, requestId: 'request', event: { id: 'event', type: 'session-created', at, session: { id: 'ses_other', parentId: null },
      project: { directory: '/wrong/tree' }, linked: [] },
    content: { type: 'session-created', sessionTitle: title! },
  };
  runner.observe(event);
  runner = new Runner(new FileJournal(dir, scope), gateway, host, work, settings, () => at);
  at += 65_000;
  await runner.tick();
  assert.equal(starts, 1);
  assert.deepEqual(reports, [{ kind: 'blocked', id: job.id, reason: 'host-start-uncertain' }]);
});

test('a correlated callback is durably recorded, but a permission wait never captures changes or answers', async (t) => {
  const dir = temp('service-event', t);
  const job = makeJob();
  const at = Date.now();
  const reports: Report[] = [];
  const journal = new FileJournal(dir, scope);
  const gateway: Gateway = {
    async next() { return { ...job, dispatchRecorded: reports.some((r) => r.kind === 'dispatch') }; },
    async report(value) { reports.push(value); return 'accepted'; },
  };
  let title: string | undefined;
  const host = {
    async start(input: { title?: string }): Promise<never> { title = input.title; throw Error('connection lost'); },
    async send(): Promise<never> { throw Error('must not send'); },
    async status() { return { status: 'waiting' as const }; },
    async lastReply() { return { reply: resultLine(job, 'ready') }; },
  };
  const work = { async prepare() { return '/local/worktree'; }, async collectChanges(): Promise<never> { throw Error('must not collect changes'); } };
  let runner = new Runner(journal, gateway, host, work, settings, () => at);
  await runner.tick();
  runner.observe({ v: 1, requestId: 'r1',
    event: { id: 'e1', type: 'session-created', at, session: { id: 'ses_real', parentId: null },
      project: { directory: '/local/worktree' }, linked: [] },
    content: { type: 'session-created', sessionTitle: title! } });
  runner.observe({ v: 1, requestId: 'r2', event: { id: 'e2', type: 'permission-asked', at,
    session: { id: 'ses_real', parentId: null }, project: { directory: '/local/worktree' }, linked: [],
    permission: { requestId: 'p1' } },
    content: { type: 'permission-asked', sessionTitle: title!, action: 'shell',
      resources: ['untrusted command'], message: 'never persist raw text' } });
  assert.doesNotMatch(readFileSync(path.join(dir, 'active-turn.json'), 'utf8'), /untrusted command|never persist raw text/);
  runner = new Runner(journal, gateway, host, work, settings, () => at);
  await runner.tick();
  assert.deepEqual(reports.map((r) => r.kind), ['dispatch', 'bound', 'blocked']);
  assert.equal(reports[1].kind === 'bound' && reports[1].session, 'ses_real');
  assert.equal(reports[2].kind === 'blocked' && reports[2].reason, 'needs-local-input');
});
