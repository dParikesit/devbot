import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Engine } from '../src/gateway/engine.ts';
import { parseGatewayToml } from '../src/gateway/config.ts';
import { gatewayServer } from '../src/gateway/http.ts';
import { Store } from '../src/gateway/store.ts';
import { takeEvent } from '../src/gateway/webhook.ts';
import { turnProtocolHeader } from '../src/turn-protocol.ts';
import { GitWork } from '../src/worker/git.ts';
import { FileJournal, RemoteGateway, Runner, SessionBindings } from '../src/worker/runner.ts';
import { FakeGitHub, configToml, scope, temp, workerSecret } from './fixtures.ts';

async function published(t: TestContext, precreated = false, extra: Record<string, string> = {}) {
  const fixture = temp('cleanup', t), source = path.join(fixture, 'clone'), data = path.join(fixture, 'service');
  mkdirSync(source); mkdirSync(data);
  const git = (args: string[], input?: string, cwd = source) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, input, stdio: 'pipe', encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trimEnd();
  git(['init', '-q', '-b', 'main']);
  const commit = (files: Record<string, string>, parent?: string) => {
    const tree = git(['mktree'], Object.entries(files).map(([p, s]) => `100644 blob ${git(['hash-object', '-w', '--stdin'], s)}\t${p}\n`).join(''));
    return git(['hash-object', '-w', '-t', 'commit', '--stdin'], `tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author T <t@example.test> 1234567890 +0000\ncommitter T <t@example.test> 1234567890 +0000\n\nFixture\n`);
  };
  const files: Record<string, string> = { '.gitignore': '*.ignored\n', change: 'before\n', remove: 'deleted by publication\n', ...extra };
  const root = commit(files);
  git(['update-ref', 'refs/heads/main', root]); git(['read-tree', root]); git(['checkout-index', '-a']);
  writeFileSync(path.join(source, 'change'), 'original clone has local work\n');
  git(['remote', 'add', 'origin', 'https://github.com/orion/rocket.git']);
  const gh = new FakeGitHub();
  gh.commitTree = async (_, sha) => git(['rev-parse', `${sha}^{tree}`]);
  const original = gh.createCommit.bind(gh);
  gh.createCommit = async (...args) => {
    await original(...args);
    const [, branch, expected, , changes] = args;
    for (const c of changes) {
      if (c.contents === null) delete files[c.path];
      else files[c.path] = Buffer.from(c.contents, 'base64').toString();
    }
    const synthetic = gh.refs.get(branch)!, head = commit(files, expected);
    gh.commits.set(head, gh.commits.get(synthetic)!); gh.refs.set(branch, head);
    for (const p of gh.pullMap.values()) if (p.branch === branch) p.head = head;
  };
  gh.refs.set('main', root);
  const config = parseGatewayToml(configToml.replace('/lan/rocket', source));
  const repo = config.repositories[0], identity = config.instances.get(scope.instance)!;
  const database = path.join(fixture, 'gateway.sqlite');
  let store = new Store(database), now = Date.now();
  let engine = new Engine(store, config, gh, () => now, () => {});
  t.after(() => store.close());
  const hook = (type: string, payload: object) => {
    const id = randomUUID();
    const intake = takeEvent(type, { ...payload, repository: { id: repo.id, full_name: repo.name }, installation: { id: repo.installation } }, config, id);
    assert.ok(intake); store.accept(id, intake, now);
  };
  hook('issues', { action: 'labeled', sender: { login: 'maintainer', type: 'User' }, label: { name: 'devbot' },
    issue: { number: 7, title: 'Fixture', state: 'open', body: 'edit' } });
  await engine.tick();
  const job = (await engine.next(scope.instance))!;
  const map = { [repo.name]: identity.snapshot.repositories[0] };
  const newWork = (probe?: ConstructorParameters<typeof GitWork>[3]) => new GitWork(map, data, async (_, _remote, refspec) => {
    const [from, to] = refspec.replace(/^\+/, '').split(':');
    const value = gh.refs.get(from.replace('refs/heads/', ''));
    assert.ok(value); git(['update-ref', to, value]);
  }, probe);
  if (precreated) {
    const dir = path.join(data, 'worktrees/default'); mkdirSync(dir, { mode: 0o700, recursive: true });
    const wt = path.join(dir, `${createHash('sha256').update(repo.name).digest('hex').slice(0, 20)}-issue-7`);
    git(['worktree', 'add', '-q', '-b', job.branch, wt, root]);
  }
  const work = newWork(), wt = await work.prepare(job);
  const bindings = new SessionBindings(data, scope), session = 'ses_fixture';
  bindings.record(job, session, wt);
  const publish = async (turn: typeof job) => {
    assert.equal(engine.report(scope.instance, { id: turn.id, kind: 'dispatch' }), 'accepted');
    assert.equal(engine.report(scope.instance, { id: turn.id, kind: 'bound', session, worktree: wt }), 'accepted');
    const changes = await work.collectChanges(turn, wt);
    assert.equal(engine.report(scope.instance, { id: turn.id, kind: 'ready', expected: turn.expected, changes }), 'accepted');
    await engine.tick();
    assert.equal(store.byPull(repo.name, 100)?.stage, 'published');
  };
  writeFileSync(path.join(wt, 'change'), 'published\n');
  writeFileSync(path.join(wt, 'addition'), 'new\n'); unlinkSync(path.join(wt, 'remove'));
  await publish(job);
  const pr = gh.pullMap.get(100)!;
  const close = async (merged: boolean) => {
    pr.open = false; pr.merged = merged;
    const reference = { id: repo.id, full_name: repo.name };
    hook('pull_request', { action: 'closed', number: 100, pull_request: {
      number: 100, state: 'closed', merged, head: { ref: job.branch, repo: reference, sha: pr.head }, base: { ref: job.base, repo: reference } } });
    await engine.tick(); await engine.tickIssueEffects();
  };
  const confirm = async (offer: { id: string; tree: string }) => (await engine.claimCleanup(scope.instance, offer.id, offer.tree)) === 'accepted';
  return { store: () => store, engine: () => engine, advance: () => { now += 600_000; }, close, pr, work, newWork, git, wt, source, data, confirm,
    job, root, gh, bindings, config, session, publish, hook, restart: () => {
      store.close(); store = new Store(database); engine = new Engine(store, config, gh, () => now, () => {});
    } };
}

// Fail the last authorization like a lost connection after both directories
// are archived but before the local ref transaction. A denial requests rollback.
function interruptArchive() {
  let claims = 0;
  return async () => {
    if (++claims === 4) throw Error('fixture connection lost before local ref deletion');
    return true;
  };
}

for (const merged of [false, true]) test(`published edits, additions and deletions removed on ${merged ? 'merge' : 'unmerged close'} via worker protocol`, async (t) => {
  const f = await published(t);
  if (merged) {
    f.hook('issue_comment', { action: 'created', sender: { login: 'maintainer', type: 'User' }, issue: { number: 7 },
      comment: { id: 13, user: { login: 'maintainer', type: 'User' }, body: '@my-devbot revise make a revision' } });
    await f.engine().tick();
    const turn = (await f.engine().next(scope.instance))!;
    assert.equal(await f.work.prepare(turn), f.wt);
    writeFileSync(path.join(f.wt, 'change'), 'revised\n'); await f.publish(turn);
  }
  assert.equal(f.git(['rev-parse', 'HEAD'], undefined, f.wt), f.root);
  assert.notEqual(f.pr.head, f.root);
  const branch = `refs/heads/${f.job.branch}`;
  const local = () => f.git(['for-each-ref', '--format=%(objectname)', branch]);
  const remote = f.gh.refs.get(f.job.branch);
  if (merged) f.gh.closeError = true;
  await f.close(merged);
  assert.equal(f.gh.issues.get(7), true);
  f.restart();
  const server = gatewayServer(f.engine(), 'fixture');
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: `Bearer ${workerSecret}`, 'x-devbot-instance': scope.instance,
    'x-devbot-config': f.config.instances.get(scope.instance)!.snapshot.revision };
  const legacy = await fetch(`${origin}/worker/v1/next`, { method: 'POST', headers, body: '{}' });
  assert.deepEqual(await legacy.json(), { job: null }, 'old worker never sees cleanup');
  const client = new RemoteGateway({ ...scope, token: workerSecret, selection: { model: 'test/model', agent: 'devbot-builder' } },
    f.bindings, (url, init) => {
      const headers = new Headers(init?.headers);
      headers.delete(turnProtocolHeader);
      return fetch(String(url).replace(scope.gateway, origin), { ...init, headers });
    });
  const admin = f.git(['rev-parse', '--absolute-git-dir'], undefined, f.wt);
  const originalIndex = readFileSync(path.join(admin, 'index'));
  await client.refresh();
  const poll = (status: 'waiting' | 'idle') => new Runner(new FileJournal(f.data, scope), client, {
    async status() { return { status }; }, async start(): Promise<never> { assert.fail('no session start'); },
    async send(): Promise<never> { assert.fail('no prompt'); }, async lastReply(): Promise<never> { assert.fail('no reply'); },
  }, f.newWork(), { model: 'test/model', turnMinutes: 45 }).tick();
  if (!merged) {
    await poll('waiting');
    assert.equal(local(), f.root); assert.ok(existsSync(f.wt));
    assert.equal(await f.engine().nextCleanup(scope.instance), null, 'retry has persisted backoff');
    f.advance();
  }
  await poll('idle');
  const id = client.cleanupOffer()!.id;
  const archive = `${f.wt}.cleanup-${id}`;
  const archivedAdmin = path.join(f.source, '.git/devbot-recovery', id);
  assert.equal(f.store().cleanup(id)?.result, 'local-archived');
  assert.deepEqual(readFileSync(path.join(archivedAdmin, 'index')), originalIndex);
  assert.equal(readFileSync(path.join(archive, 'change'), 'utf8'), merged ? 'revised\n' : 'published\n');
  assert.equal(readFileSync(path.join(archive, 'addition'), 'utf8'), 'new\n');
  assert.ok(!existsSync(path.join(archive, 'remove')));
  assert.equal(f.git(['rev-parse', `refs/devbot/recovery/${id}`]), f.root);
  assert.ok(!f.git(['worktree', 'list', '--porcelain']).includes(f.wt));
  assert.ok(!existsSync(admin));
  assert.equal(existsSync(f.wt), false);
  assert.equal(local(), '');
  assert.equal(f.gh.refs.get(f.job.branch), remote);
  assert.equal(f.git(['rev-parse', 'refs/heads/main']), f.root);
  assert.equal(readFileSync(path.join(f.source, 'change'), 'utf8'), 'original clone has local work\n');
  f.gh.closeError = false; f.advance(); await f.close(merged);
  assert.equal(f.gh.issues.get(7), !merged);
  assert.equal(f.gh.projectStatuses.filter((s) => s[2] === 'done').length, Number(merged));
  assert.equal(await f.engine().nextCleanup(scope.instance), null, 'duplicate event cannot re-arm completed removal');
});

test('unowned and changed worktrees survive; restart resumes exact interrupted cleanup without replay', async (t) => {
  for (const adopted of [true, false]) await t.test(adopted ? 'adopted path' : 'ownership, contents and retry', async (t) => {
    const f = await published(t, adopted);
    await f.close(false);
    let offer = (await f.engine().nextCleanup(scope.instance))!;
    assert.ok(offer);
    const current = () => f.confirm(offer);
    assert.equal(await f.engine().claimCleanup('other', offer.id, offer.tree), 'stale');
    assert.equal(f.engine().reportCleanup('other', offer.id, 'local-archived'), 'stale');
    if (adopted) {
      assert.equal(await f.work.cleanup(offer, current), 'local-provenance-unavailable');
      assert.ok(existsSync(f.wt)); return;
    }
    assert.equal(await f.work.cleanup({ ...offer, creator: randomUUID() }, current), 'local-provenance-unavailable');
    assert.ok(existsSync(f.wt), 'the exact directory and session cannot substitute for the creating turn');
    for (const name of ['extra.ignored', 'untracked', 'change']) {
      writeFileSync(path.join(f.wt, name), 'personal\n');
      assert.equal(await f.work.cleanup(offer, current), 'local-snapshot-unverified');
      assert.equal(readFileSync(path.join(f.wt, name), 'utf8'), 'personal\n');
      if (name === 'change') writeFileSync(path.join(f.wt, name), 'published\n'); else unlinkSync(path.join(f.wt, name));
    }
    f.git(['add', 'addition'], undefined, f.wt);
    assert.equal(await f.work.cleanup(offer, current), 'local-snapshot-unverified');
    assert.equal(f.git(['diff', '--cached', '--name-only'], undefined, f.wt), 'addition');
    f.git(['restore', '--staged', 'addition'], undefined, f.wt);
    const ref = `refs/heads/${f.job.branch}`;
    f.pr.open = true;
    assert.equal(await f.work.cleanup(offer, current), null);
    assert.equal(f.git(['symbolic-ref', 'HEAD'], undefined, f.wt), ref);
    await f.close(false);
    f.advance();
    offer = (await f.engine().nextCleanup(scope.instance))!;
    assert.ok(offer, 'a genuine later close after reopen can be offered');
    f.git(['worktree', 'lock', f.wt]);
    assert.equal(await f.work.cleanup(offer, current), 'local-snapshot-unverified'); f.git(['worktree', 'unlock', f.wt]);
    const later = () => { writeFileSync(path.join(`${f.wt}.cleanup-${offer.id}`, 'late.ignored'), 'during cleanup'); return Promise.resolve(true); };
    let calls = 0;
    assert.equal(await f.work.cleanup(offer, () => ++calls === 2 ? later() : current()), 'local-removal-rolled-back');
    assert.equal(readFileSync(path.join(f.wt, 'late.ignored'), 'utf8'), 'during cleanup');
    unlinkSync(path.join(f.wt, 'late.ignored'));
    assert.equal(f.engine().reportCleanup(scope.instance, offer.id, 'local-removal-rolled-back'), 'accepted');
    f.advance(); f.restart();
    const again = (await f.engine().nextCleanup(scope.instance))!;
    assert.notEqual(again.id, offer.id); offer = again;
    assert.equal(await f.newWork().cleanup(again, interruptArchive()), 'local-removal-incomplete');
    assert.equal(existsSync(f.wt), false);
    assert.equal(f.git(['rev-parse', ref]), f.root);
    assert.equal(await f.newWork().cleanup(again, current), 'local-archived');
    // ACK lost, user has since re-used the branch name. A completed receipt does not delete it.
    f.git(['update-ref', ref, f.pr.head]); assert.equal(await f.newWork().cleanup(again, current), 'local-archived');
    assert.equal(f.git(['rev-parse', ref]), f.pr.head);
  });
});

test('removing and recreating the same path on the original local branch does not transfer ownership', async (t) => {
  const f = await published(t);
  const other = `${f.wt}-moved`;
  f.git(['worktree', 'move', '--', f.wt, other]);
  f.git(['switch', '-q', '--detach'], undefined, other);
  f.git(['worktree', 'add', '-q', '--', f.wt, f.job.branch]);
  await f.close(true);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  assert.equal(await f.work.cleanup(offer, async () => true), 'local-snapshot-unverified');
  assert.ok(existsSync(f.wt)); assert.ok(existsSync(other));
  assert.equal(f.git(['rev-parse', `refs/heads/${f.job.branch}`]), f.root);
});

test('new unpublished local commits and a branch moved back to its starting SHA are retained', async (t) => {
  const f = await published(t); await f.close(false);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  const ref = `refs/heads/${f.job.branch}`;
  const tree = f.git(['rev-parse', `${f.pr.head}^{tree}`]);
  const local = f.git(['hash-object', '-t', 'commit', '-w', '--stdin'],
    `tree ${tree}\nparent ${f.root}\nauthor T <t@example.test> 1234567890 +0000\ncommitter T <t@example.test> 1234567890 +0000\n\nUnpublished\n`);
  f.git(['update-ref', ref, local, f.root]);
  const current = () => f.confirm(offer);
  assert.equal(await f.work.cleanup(offer, current), 'local-snapshot-unverified');
  assert.equal(f.git(['rev-parse', ref]), local);
  f.git(['update-ref', ref, f.root, local]);
  assert.equal(await f.work.cleanup(offer, current), 'local-snapshot-unverified', 'do not discard the reflog of unpublished work');
  assert.ok(existsSync(f.wt));
  assert.ok(f.git(['reflog', 'show', '--format=%H', ref]).includes(local));
  assert.equal(f.git(['rev-parse', 'HEAD']), f.root);
});

test('a close signal survives matching open REST reads and restart, without cleaning a reopened PR', async (t) => {
  const f = await published(t); await f.close(false);
  f.pr.open = true;
  for (let i = 0; i < 2; i++) {
    assert.equal(await f.engine().nextCleanup(scope.instance), null);
    assert.ok(existsSync(f.wt)); assert.equal(f.git(['rev-parse', `refs/heads/${f.job.branch}`]), f.root);
    f.restart(); f.advance();
  }
  f.pr.open = false; // GitHub catches up; no second webhook or command.
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  assert.ok(offer);
  assert.equal(await f.work.cleanup(offer, () => f.confirm(offer)), 'local-archived');
  assert.equal(f.gh.issues.get(7), true); assert.ok(!f.gh.projectStatuses.some((p) => p[2] === 'done'));
});

test('detached bisect in another worktree reserves the surviving branch across cleanup retry', async (t) => {
  const f = await published(t); await f.close(false);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  assert.equal(await f.work.cleanup(offer, interruptArchive()), 'local-removal-incomplete'); assert.equal(existsSync(f.wt), false);
  const other = `${f.wt}-bisect`, ref = `refs/heads/${f.job.branch}`;
  f.git(['worktree', 'add', '-q', other, f.job.branch]);
  const tree = f.git(['rev-parse', `${offer.head}^{tree}`]);
  const bad = f.git(['hash-object', '-w', '-t', 'commit', '--stdin'],
    `tree ${tree}\nparent ${offer.head}\nauthor T <t@example.test> 1234567890 +0000\ncommitter T <t@example.test> 1234567890 +0000\n\nThird\n`);
  f.git(['bisect', 'start', bad, f.root], undefined, other);
  assert.ok(f.git(['worktree', 'list', '--porcelain']).includes(`worktree ${other}\nHEAD ${offer.head}\ndetached`));
  assert.equal(await f.newWork().cleanup(offer, async () => true), 'local-removal-incomplete');
  assert.equal(f.git(['rev-parse', ref]), f.root);
  f.git(['bisect', 'reset'], undefined, other);
  assert.equal(f.git(['symbolic-ref', 'HEAD'], undefined, other), ref);
});

test('resolved index conflict stages survive despite byte-identical ordinary index entries', async (t) => {
  const f = await published(t); await f.close(false);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  const git = (args: string[], input?: string) => f.git(args, input, f.wt);
  const base = git(['rev-parse', 'HEAD:change']), theirs = git(['rev-parse', `${offer.head}:change`]);
  const local = git(['hash-object', '-w', '--stdin'], 'unpublished conflict contents\n');
  const before = git(['ls-files', '--stage']);
  git(['update-index', '--index-info'], `0 ${'0'.repeat(40)}\tchange\n100644 ${base} 1\tchange\n100644 ${local} 2\tchange\n100644 ${theirs} 3\tchange\n`);
  git(['update-index', '--cacheinfo', `100644,${base},change`]);
  assert.equal(git(['ls-files', '--stage']), before);
  const undo = git(['ls-files', '--resolve-undo']); assert.ok(undo.includes(local));
  assert.equal(await f.work.cleanup(offer, async () => true), 'local-snapshot-unverified');
  assert.equal(git(['ls-files', '--resolve-undo']), undo); assert.equal(git(['symbolic-ref', 'HEAD']), `refs/heads/${f.job.branch}`);
});

test('a rebase updating other branches reserves the surviving ref', async (t) => {
  const f = await published(t); await f.close(false);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  assert.equal(await f.work.cleanup(offer, interruptArchive()), 'local-removal-incomplete'); assert.ok(!existsSync(f.wt));
  const other = `${f.wt}-rebase`, ref = `refs/heads/${f.job.branch}`;
  f.git(['worktree', 'add', '-qb', 'topic', other, offer.head]);
  const git = (args: string[]) => f.git(['-c', 'user.name=Fixture', '-c', 'user.email=test@example.test', ...args], undefined, other);
  assert.throws(() => git(['rebase', '--root', '--update-refs', '--exec', 'false']));
  const updates = git(['rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge/update-refs']);
  assert.ok(readFileSync(updates, 'utf8').includes(ref));
  assert.equal(await f.work.cleanup(offer, async () => true), 'local-removal-incomplete');
  assert.equal(f.git(['rev-parse', ref]), f.root);
  git(['rebase', '--abort']); assert.equal(git(['symbolic-ref', 'HEAD']), 'refs/heads/topic');
});

test('unpublished file, directory and Git-admin metadata are retained; links are never followed', async (t) => {
  const f = await published(t); await f.close(false);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  const admin = f.git(['rev-parse', '--absolute-git-dir'], undefined, f.wt);
  const cleanup = () => f.work.cleanup(offer, async () => true);
  for (const unavailable of [async () => { throw new Error('missing interpreter or unsupported ioctl'); }, async () => Buffer.alloc(0)]) {
    assert.equal(await f.newWork(unavailable).cleanup(offer, async () => true), 'local-snapshot-unverified');
    assert.equal(f.git(['symbolic-ref', 'HEAD'], undefined, f.wt), `refs/heads/${f.job.branch}`);
  }
  for (const file of [path.join(f.wt, 'change'), f.wt, path.join(f.wt, '.git'), admin, path.join(admin, 'index')]) {
    const python = (cmd: string) => execFileSync('/usr/bin/python3', ['-I', '-S', '-c', `import os,sys; p=sys.argv[1]; k='user.cleanup-regression'; ${cmd}`, file]);
    python('os.setxattr(p,k,b"personal notes",follow_symlinks=False)');
    assert.equal(await cleanup(), 'local-snapshot-unverified'); python('assert os.getxattr(p,k,follow_symlinks=False)==b"personal notes"');
    assert.equal(f.git(['symbolic-ref', 'HEAD'], undefined, f.wt), `refs/heads/${f.job.branch}`);
    python('os.removexattr(p,k,follow_symlinks=False)');
  }
  const added = path.join(f.wt, 'addition'), mode = statSync(added).mode & 0o777;
  chmodSync(added, 0o400);
  assert.equal(await cleanup(), 'local-snapshot-unverified'); assert.equal(statSync(added).mode & 0o777, 0o400); chmodSync(added, mode);
  const external = path.join(f.source, 'addition');
  writeFileSync(external, readFileSync(added)); unlinkSync(added); symlinkSync(external, added);
  assert.equal(await cleanup(), 'local-snapshot-unverified'); assert.equal(readFileSync(external, 'utf8'), 'new\n');
  unlinkSync(added); writeFileSync(added, readFileSync(external));
  assert.equal(await cleanup(), 'local-archived'); assert.equal(readFileSync(external, 'utf8'), 'new\n');
});

test('literal BOM-prefixed sibling is verified even when Git ident hides a raw worktree edit', async (t) => {
  const bom = '\uFEFFalias';
  const f = await published(t, false, { alias: 'plain\n', [bom]: '$Id$\n' });
  await f.close(false);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  const dirty = path.join(f.wt, bom), local = '$Id: unpublished personal note $\n';
  writeFileSync(path.join(f.source, '.git/info/attributes'), '* ident\n');
  writeFileSync(dirty, local);
  f.git(['add', '--', bom], undefined, f.wt);
  assert.equal(f.git(['rev-parse', `:${bom}`], undefined, f.wt), f.git(['rev-parse', `${offer.head}:${bom}`]));
  const cleanup = () => f.work.cleanup(offer, async () => true);
  assert.equal(await cleanup(), 'local-snapshot-unverified');
  assert.equal(readFileSync(dirty, 'utf8'), local);
  assert.equal(readFileSync(path.join(f.wt, 'alias'), 'utf8'), 'plain\n');
  assert.equal(f.git(['symbolic-ref', 'HEAD'], undefined, f.wt), `refs/heads/${f.job.branch}`);
  writeFileSync(dirty, '$Id$\n');
  f.git(['add', '--', bom], undefined, f.wt); // refresh the fixture's stat cache after restoring the bytes
  assert.equal(await cleanup(), 'local-archived', 'distinct, byte-exact UTF-8 names remain eligible');
});

const packedNote = (packed: string, set = false) => execFileSync('/usr/bin/python3', ['-I', '-S', '-c',
  `import os,sys; p=sys.argv[1]; k='user.review-notes'; ${set ? "os.setxattr(p,k,b'personal'); " : ''}sys.stdout.buffer.write(os.getxattr(p,k))`,
  packed], { encoding: 'utf8' });

for (const interrupted of [false, true]) test(`loose-plus-packed branch preserves shared metadata ${interrupted ? 'on interrupted retry' : 'before removal'}`, async (t) => {
  const f = await published(t);
  await f.close(false);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  const ref = `refs/heads/${f.job.branch}`, pack = path.join(f.source, '.git/packed-refs');
  if (interrupted) {
    assert.equal(await f.work.cleanup(offer, interruptArchive()), 'local-removal-incomplete');
    assert.equal(existsSync(f.wt), false); f.restart();
  }
  f.git(['pack-refs', '--all', '--no-prune']);
  const before = readFileSync(pack);
  assert.ok(before.includes(`${f.root} ${ref}\n`));
  assert.ok(existsSync(path.join(f.source, '.git', ref)));
  assert.equal(packedNote(pack, true), 'personal');
  const inode = statSync(pack, { bigint: true }).ino;
  assert.equal(await f.newWork().cleanup(offer, () => f.confirm(offer)), interrupted ? 'local-removal-incomplete' : 'local-snapshot-unverified');
  assert.equal(statSync(pack, { bigint: true }).ino, inode);
  assert.deepEqual(readFileSync(pack), before);
  assert.equal(packedNote(pack), 'personal');
  assert.equal(f.git(['rev-parse', ref]), f.root);
  assert.equal(existsSync(f.wt), !interrupted);
  if (!interrupted) assert.equal(f.git(['symbolic-ref', 'HEAD'], undefined, f.wt), ref);
});

test('unrelated packed refs remain untouched during an eligible loose-only branch deletion', async (t) => {
  const f = await published(t);
  // The pack contains the original checkout ref but no Devbot-owned branch.
  f.git(['pack-refs', '--include', 'refs/heads/main', '--no-prune']);
  const pack = path.join(f.source, '.git/packed-refs');
  const before = readFileSync(pack), inode = statSync(pack, { bigint: true }).ino;
  assert.ok(before.includes(`${f.root} refs/heads/main\n`));
  assert.ok(!before.includes(`refs/heads/${f.job.branch}`));
  packedNote(pack, true);
  await f.close(true);
  const offer = (await f.engine().nextCleanup(scope.instance))!;
  assert.equal(await f.work.cleanup(offer, async () => true), 'local-archived');
  assert.deepEqual(readFileSync(pack), before);
  assert.equal(statSync(pack, { bigint: true }).ino, inode);
  assert.equal(packedNote(pack), 'personal');
});
