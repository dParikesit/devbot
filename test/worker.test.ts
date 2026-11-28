import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createServiceHost, OPENCHAMBER_HOST_CALLBACK_URL_ENV, SERVICE_HOST_PATH } from '@openchamber/sdk';
import type { GuestSessionEventRequest } from '@openchamber/sdk';
import { serviceHostCallSchema } from '@openchamber/sdk/schemas';
import type { Cleanup, Job, Report } from '../src/common.ts';
import { Engine } from '../src/gateway/engine.ts';
import { gatewayServer } from '../src/gateway/http.ts';
import { Store } from '../src/gateway/store.ts';
import { takeEvent } from '../src/gateway/webhook.ts';
import { turnProtocolHeader } from '../src/turn-protocol.ts';
import { GitWork, normalizeOrigin, WorkError } from '../src/worker/git.ts';
import { FileJournal, RemoteGateway, Runner, SessionBindings, readOutcome, TurnPaused } from '../src/worker/runner.ts';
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
  let now = Date.now();
  const engine = new Engine(store, { ...config, repositories: [{ ...repo, baseBranch: 'staging' }] }, gh, () => now);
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
  const cleanup: Cleanup = { id: randomUUID(), creator: job.id, route: job.route, repo: job.repo, issue: job.issue,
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
  const admin = git(worktree, ['rev-parse', '--absolute-git-dir']);
  const backlink = path.join(admin, 'gitdir');
  const originalBacklink = readFileSync(backlink, 'utf8');
  const originalIndex = readFileSync(path.join(admin, 'index'));
  let claims = 0;
  let interrupt: 'forward' | 'rollback' | undefined = 'forward';
  const client: typeof fetch = async (url, init) => {
    const report = JSON.parse(String(init?.body));
    if (report.kind === 'cleanup-claim' && ++claims === 2 && interrupt === 'forward') {
      // Model a legacy Git move interrupted immediately after truncating gitdir.
      const parked = `${worktree}.cleanup-${report.id}`;
      assert.equal(readFileSync(backlink, 'utf8'), `${path.join(parked, '.git')}\n`);
      assert.match(readFileSync(path.join(admin, 'locked'), 'utf8'), /Devbot cleanup/);
      writeFileSync(backlink, '');
      throw new Error('fixture worker loses connection after a torn forward move');
    }
    if (report.result === 'local-removal-rolled-back' && interrupt === 'rollback') {
      // Recreate a crash after the rollback rename and a partial legacy
      // backlink write, before the worker acknowledged restoration.
      const checkpoint = path.join(data, `cleanup-v2-${report.id}.json`);
      writeFileSync(checkpoint, readFileSync(checkpoint, 'utf8').replace(/^rolled-back\n/, 'restoring\n'));
      const savedLock = path.join(source, '.git', 'devbot-recovery', `${report.id}.move-lock`);
      assert.equal(existsSync(savedLock), false);
      writeFileSync(backlink, `${path.join(worktree, '.g')}`);
      throw new Error('fixture worker loses connection after a torn rollback');
    }
    const headers = new Headers(init?.headers);
    headers.delete(turnProtocolHeader);
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${new URL(String(url)).pathname}`, { ...init, headers });
  };
  const bindings = new SessionBindings(data, scope);
  bindings.record(job, cleanup.session, worktree);
  const bootstrap = { ...scope, token: workerSecret, selection: { model: 'test/model', agent: 'devbot-builder' } };
  const host = {
    async start(): Promise<never> { assert.fail('cleanup does not start a session'); },
    async send(): Promise<never> { assert.fail('cleanup does not send a prompt'); },
    async status(id: string) { assert.equal(id, cleanup.session); return { status: 'idle' as const }; },
    async lastReply(): Promise<never> { assert.fail('cleanup does not read replies'); },
  };
  const tickWorker = async () => {
    const gateway = new RemoteGateway(bootstrap, bindings, client);
    await gateway.refresh();
    await new Runner(new FileJournal(data, scope), gateway, host, new GitWork(mapping, data), settings).tick();
    return gateway.cleanupOffer();
  };
  for (const old of [true, 2, 3, 4]) {
    const oldPoll = await client(`${scope.gateway}/worker/v1/next`, { method: 'POST', body: JSON.stringify({ cleanup: old }),
      headers: { authorization: `Bearer ${workerSecret}`, 'x-devbot-instance': scope.instance,
        'x-devbot-config': config.instances.get(scope.instance)!.snapshot.revision } });
    assert.deepEqual(await oldPoll.json(), { job: null }, 'an old worker protocol cannot receive a cleanup offer');
  }
  const parkedOffer = (await tickWorker())!;
  const parked = `${worktree}.cleanup-${parkedOffer.id}`;
  assert.equal(store.cleanup(parkedOffer.id)?.result, 'local-removal-incomplete');
  assert.equal(store.cleanupClaimed('orion/rocket:7'), true);
  assert.equal(existsSync(worktree), false);
  assert.equal(readFileSync(path.join(parked, 'result.txt'), 'utf8'), 'verified\n');
  assert.equal(readFileSync(backlink, 'utf8'), '');
  g(['worktree', 'prune', '--expire=now']);
  assert.deepEqual(readFileSync(path.join(admin, 'index')), originalIndex);
  assert.equal(existsSync(path.join(admin, 'locked')), true);

  gh.pullMap.set(pull.number, { ...pull, open: true });
  interrupt = 'rollback';
  now += 61_000;
  await assert.rejects(tickWorker(), /torn rollback/);
  assert.equal(store.cleanupClaimed('orion/rocket:7'), true);
  assert.equal(readFileSync(backlink, 'utf8'), path.join(worktree, '.g'));
  interrupt = undefined;
  now += 61_000;
  assert.equal((await tickWorker())?.id, parkedOffer.id);
  assert.equal(readFileSync(path.join(worktree, 'result.txt'), 'utf8'), 'verified\n');
  assert.equal(readFileSync(backlink, 'utf8'), originalBacklink);
  assert.doesNotMatch(g(['worktree', 'list', '--porcelain']), /prunable/);
  assert.equal(existsSync(parked), false);
  assert.equal(existsSync(path.join(admin, 'locked')), false);
  assert.deepEqual(readFileSync(path.join(admin, 'index')), originalIndex);
  assert.equal(store.cleanupClaimed('orion/rocket:7'), false, 'restart rollback releases the revision fence');
  assert.equal(engine.reportCleanup(scope.instance, parkedOffer.id, 'local-removal-rolled-back'), 'stale');
  const writer = { login: 'maintainer', type: 'User' };
  const reviseAgain = takeEvent('issue_comment', {
    action: 'created', sender: writer, repository: { full_name: repo.name, id: repo.id }, installation: { id: repo.installation },
    issue: { number: 7 }, comment: { id: 1, user: writer, body: '@my-devbot revise Keep this open.' },
  }, engine.config, 'revise-after-cleanup-rollback');
  assert.ok(reviseAgain);
  store.accept('fixture-revise', reviseAgain, 0);
  await engine.tick();
  const reopenedTurn = (await engine.next(scope.instance))!;
  assert.equal(reopenedTurn.kind, 'revise');
  assert.equal(engine.report(scope.instance, { id: reopenedTurn.id, kind: 'blocked', reason: 'agent-blocked' }), 'accepted');

  gh.pullMap.set(pull.number, pull);
  now += 61_000;
  const offered = await tickWorker();
  assert.ok(offered);
  assert.notEqual(parkedOffer.id, offered.id);
  assert.equal(store.cleanup(offered.id)?.result, 'local-archived');
  assert.equal(existsSync(worktree), false);
  assert.equal(existsSync(admin), false);
  const archivedAdmin = path.join(source, '.git', 'devbot-recovery', offered.id);
  assert.equal(g(['rev-parse', `refs/devbot/recovery/${offered.id}`]), staging);
  assert.deepEqual(readFileSync(path.join(archivedAdmin, 'index')), originalIndex);
  assert.equal(existsSync(path.join(archivedAdmin, 'index.lock')), false);
  assert.equal(existsSync(path.join(archivedAdmin, 'locked')), false);
  assert.equal(readFileSync(path.join(`${worktree}.cleanup-${offered.id}`, 'result.txt'), 'utf8'), 'verified\n');
  assert.equal(g(['for-each-ref', '--format=%(refname)', `refs/heads/${job.branch}`]), '');
  assert.equal(g(['worktree', 'list', '--porcelain']).includes(worktree), false);
  assert.equal(g(['rev-parse', 'refs/devbot/fetched/7']), published);
  assert.equal(g(['status', '--porcelain']), status);
  assert.equal(readFileSync(path.join(source, 'result.txt'), 'utf8'), 'maintainer edits left untouched\n');
  assert.equal(gh.issues.get(7), true);
  assert.equal(gh.refs.get(job.branch), pull.head);
  assert.equal(bindings.matches(job, cleanup.session, worktree), true);
  g(['gc', '--prune=now']);
  assert.equal(g([`--git-dir=${archivedAdmin}`, 'show', ':result.txt']), 'staging at first offer');
  assert.equal(await work.cleanup(offered, unexpectedAuthorization), 'local-archived');
});

async function cleanupFixture(t: TestContext, adopt = false) {
  const root = temp('cleanup-safety', t);
  const source = path.join(root, 'source');
  const data = path.join(root, 'state');
  mkdirSync(source);
  mkdirSync(data, { mode: 0o700 });
  const git = (cwd: string, args: string[], input?: string) => execFileSync('git', args, {
    cwd, input, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
  const g = (args: string[], input?: string) => git(source, args, input);
  const tree = (value: string) => {
    const blob = g(['hash-object', '-w', '--stdin'], value);
    return g(['mktree'], `100644 blob ${blob}\tresult.txt\n`);
  };
  g(['init', '--quiet', '--initial-branch=personal']);
  const baseTree = tree('base\n');
  const sha = g(['hash-object', '-w', '-t', 'commit', '--stdin'],
    `tree ${baseTree}\nauthor Test Fixture <fixture@example.org> 1700000000 +0000\ncommitter Test Fixture <fixture@example.org> 1700000000 +0000\n\nFixture\n`);
  g(['update-ref', 'refs/heads/personal', sha]);
  g(['read-tree', sha]);
  g(['checkout-index', '--all']);
  g(['remote', 'add', 'origin', 'https://github.com/Orion/Rocket.git']);
  const job = makeJob(sha);
  const mapping = { [repo.name]: { name: repo.name, route: repo.route,
    local: source, worktreeRoot: 'fixture', sshIdentity: 'none' } } as const;
  const makeWork = () => new GitWork(mapping, data, async () => { g(['update-ref', 'refs/devbot/fetched/7', sha]); });
  if (adopt) {
    const bucket = path.join(data, 'worktrees/fixture');
    mkdirSync(bucket, { mode: 0o700, recursive: true });
    // This is exactly the worker's reserved path, not just a different checkout.
    g(['worktree', 'add', '-b', job.branch, path.join(bucket, '167daf0e83ca1e8e7a90-issue-7'), sha]);
  }
  const worktree = await makeWork().prepare(job);
  const published = 'published bytes\n';
  writeFileSync(path.join(worktree, 'result.txt'), published);
  const cleanup: Cleanup = { id: randomUUID(), creator: job.id, route: repo.route, repo: repo.name, issue: 7, pull: 100,
    rootSha: sha, head: rootSha, tree: tree(published), session: 'ses_owned', worktree };
  const parked = `${worktree}.cleanup-${cleanup.id}`;
  const ref = `refs/heads/${job.branch}`;
  const admin = git(worktree, ['rev-parse', '--absolute-git-dir']);
  const archivedAdmin = path.join(source, '.git', 'devbot-recovery', cleanup.id);
  let unwantedAuthorizations = 0;
  const noAuthorization = async () => { unwantedAuthorizations++; return false; };
  t.after(() => assert.equal(unwantedAuthorizations, 0, 'unsafe artifact must not reach authorization'));
  let calls = 0;
  const onPark = (action: () => void) => makeWork().cleanup(cleanup, async () => {
    if (++calls === 2) action();
    return true;
  });
  return { root, source, data, sha, job, git, g, worktree, published, makeWork, cleanup,
    parked, ref, admin, archivedAdmin, noAuthorization, onPark };
}

test('cleanup refuses adopted or replaced checkout, admin and branch artifacts', async (t) => {
  await t.test('ordinary prepare adopts the exact canonical path without acquiring deletion provenance', async (t) => {
    const f = await cleanupFixture(t, true);
    assert.equal(await f.makeWork().cleanup(f.cleanup, f.noAuthorization), 'local-provenance-unavailable');
    assert.equal(readFileSync(path.join(f.worktree, 'result.txt'), 'utf8'), f.published);
    assert.equal(f.g(['rev-parse', f.ref]), f.sha);
  });
  for (const replacement of ['checkout', 'admin', 'ref', 'symref'] as const) await t.test(replacement, async (t) => {
    const f = await cleanupFixture(t);
    const original = replacement === 'checkout' ? f.parked : f.admin;
    const saved = `${original}.original`;
    assert.equal(await f.onPark(() => {
      if (replacement === 'ref') {
        f.g(['update-ref', '--no-deref', '-d', f.ref, f.sha]);
        f.g(['branch', f.job.branch, f.sha]);
      } else if (replacement === 'symref') {
        f.g(['symbolic-ref', f.ref, 'refs/heads/personal']);
      } else {
        renameSync(original, saved);
        cpSync(saved, original, { recursive: true });
      }
    }), 'local-removal-incomplete');
    assert.equal(await f.makeWork().cleanup(f.cleanup, f.noAuthorization), 'local-removal-incomplete');
    assert.equal(readFileSync(path.join(f.parked, 'result.txt'), 'utf8'), f.published);
    assert.equal(f.g(['rev-parse', f.ref]), f.sha);
    assert.equal(existsSync(f.archivedAdmin), false);
    if (replacement === 'checkout' || replacement === 'admin') assert.equal(existsSync(saved), true);
    if (replacement === 'symref') assert.equal(f.g(['symbolic-ref', f.ref]), 'refs/heads/personal');
    assert.equal(f.g(['rev-parse', 'refs/heads/personal']), f.sha);
  });
});

test('cleanup never prunes a missing registered worktree or its reappearing replacement', async (t) => {
  const f = await cleanupFixture(t);
  const displaced = `${f.parked}.displaced`;
  assert.equal(await f.onPark(() => renameSync(f.parked, displaced)), 'local-removal-incomplete');
  const originalIndex = readFileSync(path.join(f.admin, 'index'));
  assert.equal(await f.makeWork().cleanup(f.cleanup, f.noAuthorization), 'local-removal-incomplete');
  cpSync(displaced, f.parked, { recursive: true });
  writeFileSync(path.join(f.parked, 'owner.txt'), 'foreign bytes');
  assert.equal(await f.makeWork().cleanup(f.cleanup, f.noAuthorization), 'local-removal-incomplete');
  assert.equal(readFileSync(path.join(f.parked, 'owner.txt'), 'utf8'), 'foreign bytes');
  assert.deepEqual(readFileSync(path.join(f.admin, 'index')), originalIndex);
  assert.ok(f.g(['worktree', 'list', '--porcelain']).includes(f.parked));
  assert.equal(f.g(['rev-parse', f.ref]), f.sha);
});

test('move-split repair leaves foreign paths, registrations, and Git locks untouched', async (t) => {
  for (const foreign of ['checkout', 'registration', 'lock'] as const) await t.test(foreign, async (t) => {
    const f = await cleanupFixture(t);
    const backlink = path.join(f.admin, 'gitdir');
    const stale = `${path.join(f.worktree, '.git')}\n`;
    assert.equal(await f.onPark(() => {
      writeFileSync(backlink, stale);
      throw new Error('fixture interruption after moving');
    }), 'local-removal-incomplete');
    if (foreign === 'checkout') {
      mkdirSync(f.worktree);
      writeFileSync(path.join(f.worktree, 'foreign.txt'), 'operator data');
    } else if (foreign === 'registration') {
      const otherWorktree = path.join(f.root, 'other');
      f.g(['worktree', 'add', '--detach', otherWorktree, f.sha]);
      const otherAdmin = f.git(otherWorktree, ['rev-parse', '--absolute-git-dir']);
      writeFileSync(path.join(otherAdmin, 'gitdir'), `${path.join(f.parked, '.git')}\n`);
    } else {
      const marker = path.join(f.admin, 'locked');
      const old = readFileSync(marker, 'utf8');
      rmSync(marker);
      writeFileSync(marker, old, { flag: 'wx' });
    }
    assert.equal(await f.makeWork().cleanup(f.cleanup, f.noAuthorization), 'local-removal-incomplete');
    assert.equal(readFileSync(backlink, 'utf8'), stale);
    assert.equal(readFileSync(path.join(f.parked, 'result.txt'), 'utf8'), f.published);
    if (foreign === 'checkout') assert.equal(readFileSync(path.join(f.worktree, 'foreign.txt'), 'utf8'), 'operator data');
    assert.equal(existsSync(path.join(f.admin, 'locked')), true);
  });
});

test('late staged and ignored edits survive rollback; a checked-out branch survives an archived retry', async (t) => {
  for (const change of ['staged', 'ignored'] as const) await t.test(change, async (t) => {
    const f = await cleanupFixture(t);
    writeFileSync(path.join(f.source, '.git', 'info', 'exclude'), 'notes.local\n');
    const stagedOnly = 'late staged bytes absent from the worktree and every commit\n';
    assert.equal(await f.onPark(() => {
      if (change === 'staged') {
        const file = path.join(f.parked, 'result.txt');
        writeFileSync(file, stagedOnly);
        f.git(f.parked, ['add', 'result.txt']);
        writeFileSync(file, f.published);
      } else writeFileSync(path.join(f.parked, 'notes.local'), 'unpublished');
    }), 'local-removal-rolled-back');
    if (change === 'staged') {
      const staged = f.git(f.worktree, ['rev-parse', ':result.txt']);
      const control = f.g(['hash-object', '-w', '--stdin'], 'no references, not even from an index\n');
      const old = new Date('2000-01-01T00:00:00Z');
      for (const oid of [staged, control]) {
        utimesSync(path.join(f.source, '.git', 'objects', oid.slice(0, 2), oid.slice(2)), old, old);
      }
      assert.ok(!f.g(['rev-list', '--objects', '--all']).includes(staged));
      f.g(['gc', '--prune=now']);
      assert.equal(f.g(['cat-file', '--batch-check'], `${control}\n`), `${control} missing`);
      assert.equal(f.g(['cat-file', 'blob', staged]), stagedOnly.trim());
      assert.equal(f.git(f.worktree, ['show', ':result.txt']), stagedOnly.trim());
      assert.equal(readFileSync(path.join(f.worktree, 'result.txt'), 'utf8'), f.published);
    } else assert.equal(readFileSync(path.join(f.worktree, 'notes.local'), 'utf8'), 'unpublished');
    assert.equal(existsSync(path.join(f.admin, 'index.lock')), false);
    assert.equal(existsSync(f.archivedAdmin), false);
    assert.equal(existsSync(f.parked), false);
    assert.equal(f.g(['rev-parse', f.ref]), f.sha);
  });
  await t.test('resolve-undo entries stop archival even with the base at stage zero', async (t) => {
    const f = await cleanupFixture(t);
    const conflict = f.g(['hash-object', '-w', '--stdin'], 'only in the resolve-undo extension\n');
    const base = f.g(['rev-parse', `${f.sha}:result.txt`]);
    assert.equal(await f.onPark(() => {
      f.git(f.parked, ['update-index', '--index-info'],
        `0 ${'0'.repeat(40)}\tresult.txt\n100644 ${conflict} 2\tresult.txt\n100644 ${base} 3\tresult.txt\n`);
      const file = path.join(f.parked, 'result.txt');
      writeFileSync(file, 'base\n');
      f.git(f.parked, ['add', 'result.txt']);
      writeFileSync(file, f.published);
      assert.equal(f.git(f.parked, ['rev-parse', ':result.txt']), base);
      assert.ok(f.git(f.parked, ['ls-files', '--resolve-undo']).includes(conflict));
    }), 'local-removal-rolled-back');
    assert.ok(f.git(f.worktree, ['ls-files', '--resolve-undo']).includes(conflict));
    assert.equal(existsSync(f.archivedAdmin), false);
    assert.equal(existsSync(path.join(f.admin, 'index.lock')), false);
  });
  await t.test('a competing index lock is kept intact', async (t) => {
    const f = await cleanupFixture(t);
    const lock = path.join(f.admin, 'index.lock');
    assert.equal(await f.onPark(() => writeFileSync(lock, 'Git owns this lock', { flag: 'wx' })), 'local-removal-rolled-back');
    assert.equal(readFileSync(lock, 'utf8'), 'Git owns this lock');
    assert.equal(existsSync(f.archivedAdmin), false);
    assert.ok(f.g(['worktree', 'list', '--porcelain']).includes(f.worktree));
  });
  await t.test('a split index stays registered with its shared index', async (t) => {
    const f = await cleanupFixture(t);
    f.git(f.worktree, ['update-index', '--split-index']);
    const shared = f.git(f.worktree, ['rev-parse', '--shared-index-path']);
    assert.ok(shared);
    assert.equal(await f.makeWork().cleanup(f.cleanup, f.noAuthorization), 'local-snapshot-unverified');
    assert.equal(f.git(f.worktree, ['rev-parse', '--shared-index-path']), shared);
    assert.equal(f.git(f.worktree, ['show', ':result.txt']), 'base');
    assert.equal(existsSync(f.archivedAdmin), false);
  });
  await t.test('retired registration with Git ref lock, then checkout elsewhere and safe retry', async (t) => {
    const f = await cleanupFixture(t);
    const lock = path.join(f.source, '.git', `${f.ref}.lock`);
    assert.equal(await f.onPark(() => writeFileSync(lock, '', { flag: 'wx' })), 'local-removal-incomplete');
    rmSync(lock);
    assert.equal(existsSync(path.join(f.archivedAdmin, 'index')), true);
    assert.equal(existsSync(path.join(f.archivedAdmin, 'index.lock')), true);
    assert.equal(f.g(['rev-parse', `refs/devbot/recovery/${f.cleanup.id}`]), f.sha);
    const other = path.join(f.root, 'owner-worktree');
    f.g(['worktree', 'add', other, f.job.branch]);
    assert.equal(await f.makeWork().cleanup(f.cleanup, f.noAuthorization), 'local-removal-incomplete');
    assert.equal(f.git(other, ['symbolic-ref', 'HEAD']), f.ref);
    assert.equal(f.g(['rev-parse', f.ref]), f.sha);
    f.g(['worktree', 'remove', other]);
    assert.equal(await f.makeWork().cleanup(f.cleanup, async () => true), 'local-archived');
    assert.equal(f.g(['for-each-ref', '--format=%(refname)', f.ref]), '');
    assert.equal(existsSync(path.join(f.archivedAdmin, 'index.lock')), false);
  });
  await t.test('an older partially archived index is re-registered before maintenance', async (t) => {
    const f = await cleanupFixture(t);
    const lock = path.join(f.source, '.git', `${f.ref}.lock`);
    assert.equal(await f.onPark(() => writeFileSync(lock, '', { flag: 'wx' })), 'local-removal-incomplete');
    rmSync(lock);
    // Emulate the old checkpoint after detach: no held index lock or recovery pin.
    rmSync(path.join(f.archivedAdmin, 'index.lock'));
    rmSync(`${f.archivedAdmin}.index-lock`);
    f.g(['update-ref', '-d', `refs/devbot/recovery/${f.cleanup.id}`]);
    const checkpoint = path.join(f.data, `cleanup-v2-${f.cleanup.id}.json`);
    const saved = readFileSync(checkpoint, 'utf8');
    assert.match(saved, /^protected-archive\n/);
    writeFileSync(checkpoint, saved.replace(/^protected-archive\n/, 'archiving\n'));
    const stagedOnly = 'staged-only bytes in the old archive\n';
    const file = path.join(f.parked, 'result.txt');
    writeFileSync(file, stagedOnly);
    f.g([`--git-dir=${f.archivedAdmin}`, `--work-tree=${f.parked}`, 'add', 'result.txt']);
    writeFileSync(file, f.published);
    assert.equal(await f.makeWork().cleanup(f.cleanup, f.noAuthorization), 'local-removal-rolled-back');
    const staged = f.git(f.worktree, ['rev-parse', ':result.txt']);
    assert.ok(!f.g(['rev-list', '--objects', '--all']).includes(staged));
    f.g(['gc', '--prune=now']);
    assert.equal(f.git(f.worktree, ['show', ':result.txt']), stagedOnly.trim());
    assert.equal(readFileSync(path.join(f.worktree, 'result.txt'), 'utf8'), f.published);
  });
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
    if (failure) await assert.rejects(createRunner().tick(), new TurnPaused('uncertain'));
    else await createRunner().tick();
    assert.deepEqual(wire, [{
      ...runtime, directory: worktree, title: `Devbot ${job.repo} #${job.issue} [${job.id}]`,
      prompt: (wire[0] as { prompt: string }).prompt,
    }]);
    assert.deepEqual(seen.map((r) => r.kind), failure ? ['dispatch'] : ['dispatch', 'bound', 'blocked']);
    if (failure) assert.equal(journal.read()?.mode, 'dispatching');
    else assert.deepEqual(seen.at(-1), { id: job.id, kind: 'blocked', reason: 'turn-uncertain' });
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
  await assert.rejects(runner.tick(), new TurnPaused('uncertain'));
  assert.equal(starts, 1);
  assert.deepEqual(reports, []);
  assert.equal(new FileJournal(dir, scope).read()?.mode, 'dispatching');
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
  let status: 'waiting' | 'idle' = 'waiting';
  const host = {
    async start(input: { title?: string }): Promise<never> { title = input.title; throw Error('connection lost'); },
    async send(): Promise<never> { throw Error('must not send'); },
    async status() { return { status }; },
    async lastReply() { return { reply: resultLine(job, 'blocked') }; },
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
  await assert.rejects(runner.tick(), new TurnPaused('local-input'));
  assert.deepEqual(reports.map((r) => r.kind), ['dispatch', 'bound']);
  assert.equal(reports[1].kind === 'bound' && reports[1].session, 'ses_real');
  status = 'idle';
  await runner.tick();
  assert.equal(reports[2].kind === 'blocked' && reports[2].reason, 'agent-blocked');
});
