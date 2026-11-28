import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { GuestSessionEventRequest } from '@openchamber/sdk';
import type { Job, Report } from '../src/common.ts';
import { GitWork, normalizeOrigin, WorkError } from '../src/worker/git.ts';
import { FileJournal, Runner, readOutcome } from '../src/worker/runner.ts';
import type { Gateway } from '../src/worker/runner.ts';
import { repo, rootSha, scope, temp } from './fixtures.ts';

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

test('real Git worktree uses the mapped clone and pinned staging commit, leaves the checkout untouched, and validates exact files', async (t) => {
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
  const synthesize = (contents: string) => {
    const blob = g(['hash-object', '-w', '--stdin'], contents);
    const tree = g(['mktree'], `100644 blob ${blob}\tresult.txt\n`);
    // Detached synthetic object in this temporary fixture only. No commit in a real repository.
    return g(['hash-object', '-w', '-t', 'commit', '--stdin'],
      `tree ${tree}\nauthor Test Fixture <fixture@example.org> 1700000000 +0000\ncommitter Test Fixture <fixture@example.org> 1700000000 +0000\n\nTemporary fixture\n`);
  };
  const personal = synthesize('personal checkout\n');
  const staging = synthesize('staging baseline\n');
  g(['update-ref', 'refs/heads/personal', personal]);
  g(['read-tree', personal]);
  g(['checkout-index', '--all']);
  g(['remote', 'add', 'origin', 'git@github.com:Other/Rocket.git']);
  writeFileSync(path.join(source, 'result.txt'), 'maintainer edits left untouched\n');
  const mapping = { 'orion/rocket': { name: repo.name, route: repo.route,
    local: source, worktreeRoot: 'fixture', sshIdentity: 'deploy-key', validator: 'node' } } as const;
  const validator = path.join(root, 'validate');
  writeFileSync(validator, '#!/bin/sh -eu\ntest ! -e "$1/.git"\ntest "$(cat "$1/result.txt")" = "verified"\ntest -z "${GITHUB_TOKEN:-}"\n',
    { mode: 0o700 });
  const job = makeJob(staging);
  let fetches = 0;
  const work = new GitWork(mapping, data, async (cwd, remote, refspec) => {
    fetches++;
    assert.equal(cwd, source);
    assert.equal(remote, 'git@github.com:orion/rocket.git');
    assert.match(refspec, /^\+refs\/heads\/(?:staging|devbot\/issue-7):refs\/devbot\/fetched\/7$/);
    g(['update-ref', 'refs/devbot/fetched/7', refspec.includes('/staging:') ? staging : published]);
  }, validator);
  await assert.rejects(work.prepare(job), new WorkError('worktree-unavailable'));
  assert.equal(fetches, 0);
  g(['remote', 'set-url', 'origin', 'ssh://git@github.com/Orion/Rocket.git']);
  await assert.rejects(work.prepare(job), new WorkError('worktree-unavailable'));
  const key = path.join(data, 'ssh/orion/rocket');
  mkdirSync(path.dirname(key), { recursive: true, mode: 0o700 });
  writeFileSync(key, 'fixture (never passed to ssh)', { mode: 0o600 });
  const worktree = await work.prepare(job);
  assert.equal(path.dirname(worktree), path.join(data, 'worktrees/fixture'));
  assert.equal(fetches, 1);
  assert.equal(git(worktree, ['branch', '--show-current']), 'devbot/issue-7');
  assert.equal(git(worktree, ['rev-parse', 'HEAD']), staging);
  assert.equal(g(['branch', '--show-current']), 'personal');
  assert.equal(g(['rev-parse', 'HEAD']), personal);
  assert.equal(readFileSync(path.join(source, 'result.txt'), 'utf8'), 'maintainer edits left untouched\n');
  assert.equal(readFileSync(path.join(worktree, 'result.txt'), 'utf8'), 'staging baseline\n');
  await assert.rejects(work.verifyAndValidate(job, worktree), new WorkError('no-changes'));
  writeFileSync(path.join(worktree, 'result.txt'), 'wrong\n');
  await assert.rejects(work.verifyAndValidate(job, worktree), new WorkError('validation-failed'));
  writeFileSync(path.join(worktree, 'result.txt'), 'verified\n');
  assert.deepEqual(await work.verifyAndValidate(job, worktree), [
    { path: 'result.txt', contents: Buffer.from('verified\n').toString('base64') },
  ]);
  assert.equal(git(worktree, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(worktree, ['rev-parse', 'HEAD']), staging);
  const published = synthesize('verified\n');
  const revise: Job = { ...job, id: randomUUID(), kind: 'revise', expected: published, pull: 100, session: 'ses_owned', worktree };
  assert.equal(await work.prepare(revise), worktree);
  assert.equal(fetches, 2);
  await assert.rejects(work.verifyAndValidate(revise, worktree), new WorkError('no-changes'));
  mkdirSync(path.join(worktree, '.github'));
  writeFileSync(path.join(worktree, '.github', 'automation.yml'), 'unsafe');
  await assert.rejects(work.verifyAndValidate(job, worktree), new WorkError('unsafe-changes'));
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
    async verifyAndValidate(): Promise<never> { throw Error('must not validate'); },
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

test('a correlated callback is durably recorded, but a permission wait never validates or answers', async (t) => {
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
  const work = { async prepare() { return '/local/worktree'; }, async verifyAndValidate(): Promise<never> { throw Error('must not validate'); } };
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
