import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { changesSchema, publishablePath, safeTreePath } from '../common.ts';
import type { BlockReason, Change, Job } from '../common.ts';
import type { MappedRepo } from '../control.ts';

const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MAX_TREE_FILES = 4_000;
const decoder = new TextDecoder('utf-8', { fatal: true });
type Entry = { mode: string; oid: string };
type Tree = Map<string, Entry>;

export class WorkError extends Error {
  constructor(readonly reason: BlockReason) { super(reason); }
}
const fail = (reason: BlockReason): never => { throw new WorkError(reason); };

export function normalizeOrigin(value: string): { name: string; protocol: 'https' | 'ssh' } | null {
  const match = /^(https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9_.-]{1,104})\/?$/i.exec(value);
  if (!match) return null;
  const repository = match[3].replace(/\.git$/i, '');
  if (!repository || repository.length > 100 || ['.', '..'].includes(repository)) return null;
  return { name: `${match[2]}/${repository}`.toLowerCase(), protocol: match[1].toLowerCase().startsWith('https:') ? 'https' : 'ssh' };
}

function scopedEnv(home: string | undefined): NodeJS.ProcessEnv {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', ...(home ? { HOME: home } : {}), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
}

async function run(
  executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  limit = 512 * 1024, timeout = 45_000, input?: Buffer,
): Promise<Buffer> {
  return await new Promise((resolve, reject) => {
    const p = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
    const chunks: Buffer[] = [];
    let size = 0;
    let killed = false;
    const kill = () => {
      killed = true;
      if (p.pid) {
        try { process.kill(process.platform === 'win32' ? p.pid : -p.pid, 'SIGKILL'); } catch { /* exited */ }
      }
    };
    const timer = setTimeout(kill, timeout).unref();
    p.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > limit) kill();
      else if (!killed) chunks.push(d);
    });
    p.stdin.on('error', () => { /* handled through the process result */ });
    p.on('error', () => { clearTimeout(timer); reject(new Error('command-unavailable')); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || killed) reject(new Error('command-failed'));
      else resolve(Buffer.concat(chunks, size));
    });
    p.stdin.end(input);
  });
}

function decode(data: Buffer): string {
  try { return decoder.decode(data); } catch { return fail('unsafe-changes'); }
}
const fields = (data: Buffer) => decode(data).split('\0').filter(Boolean);
const beneath = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
};
const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const sshCommand = 'ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o IdentitiesOnly=yes -o IdentityAgent=none';
const nodeValidator = '/usr/local/libexec/devbot-validate-node';

export interface Work {
  prepare(job: Job): Promise<string>;
  verifyAndValidate(job: Job, worktree: string): Promise<Change[]>;
}

export class GitWork implements Work {
  constructor(
    private readonly repositories: Record<string, MappedRepo>,
    private readonly dataDir: string,
    private readonly fetchForTest?: (cwd: string, remote: string, refspec: string) => Promise<void>,
    private readonly validatorPathForTest?: string,
  ) {}

  private git(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}, limit?: number, data?: Buffer) {
    return run('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
      '-c', 'core.autocrlf=false', '-c', 'submodule.recurse=false', '-c', 'fetch.recurseSubmodules=false', '-c', 'gc.auto=0',
      '-c', 'http.followRedirects=false',
      ...args,
    ], cwd, {
      ...scopedEnv(process.env.HOME), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'https:ssh', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_SSH_COMMAND: `${sshCommand} -o IdentityFile=none`,
      ...extra,
    }, limit, 45_000, data);
  }

  private async context(job: Job) {
    const mapping = Object.hasOwn(this.repositories, job.repo) && this.repositories[job.repo];
    if (!mapping || mapping.route !== job.route) return fail('worktree-unavailable');
    const source = await realpath(mapping.local);
    if (source !== mapping.local || beneath(this.dataDir, source) || beneath(source, this.dataDir)) return fail('worktree-unavailable');
    const top = decode(await this.git(source, ['rev-parse', '--show-toplevel'])).trim();
    if (await realpath(top) !== source) return fail('worktree-unavailable');

    const raw = fields(await this.git(source, ['config', '--local', '--no-includes', '--null', '--list']));
    const local = raw.map((line) => line.slice(0, line.indexOf('\n') < 0 ? undefined : line.indexOf('\n')).toLowerCase());
    if (local.some((key) => /^(url\.|include\.|includeif\.|filter\.|credential\.|extensions\.worktreeconfig$|core\.(?:worktree|sshcommand)$|remotes?\..*\.(?:uploadpack|proxy)$|http\.)/.test(key))) {
      return fail('worktree-unavailable');
    }
    const urls = fields(await this.git(source, ['config', '--local', '--no-includes', '--null', '--get-all', 'remote.origin.url']));
    const origin = urls.length === 1 ? normalizeOrigin(urls[0]) : null;
    if (origin?.name !== job.repo) return fail('worktree-unavailable');
    let desiredRoot = this.dataDir;
    for (const component of ['worktrees', mapping.worktreeRoot]) {
      desiredRoot = path.join(desiredRoot, component);
      await mkdir(desiredRoot, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const st = await lstat(desiredRoot);
      if (!st.isDirectory() || (st.mode & 0o077) || st.uid !== process.getuid?.()) return fail('worktree-unavailable');
    }
    const digest = createHash('sha256').update(job.repo).digest('hex').slice(0, 20);
    const worktree = path.join(desiredRoot, `${digest}-issue-${job.issue}`);
    if (job.worktree && job.worktree !== worktree) return fail('worktree-unavailable');
    return { mapping, source, origin, worktree };
  }

  private async assertWorktree(c: Awaited<ReturnType<GitWork['context']>>, job: Job) {
    const { source, worktree } = c;
    if (await realpath(worktree) !== worktree) return fail('worktree-unavailable');
    const [common, original, top, branch, head] = await Promise.all([
      this.git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      this.git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      this.git(worktree, ['rev-parse', '--show-toplevel']),
      this.git(worktree, ['symbolic-ref', '--short', 'HEAD']),
      this.git(worktree, ['rev-parse', 'HEAD']),
    ]);
    if (await realpath(decode(common).trim()) !== await realpath(decode(original).trim())
      || decode(top).trim() !== worktree || decode(branch).trim() !== job.branch || decode(head).trim() !== job.rootSha) {
      return fail('worktree-unavailable');
    }
    // Devbot uses a private temporary index. It never publishes staged agent changes or local commits.
    await this.git(worktree, ['diff', '--cached', '--quiet', '--no-ext-diff']);
  }

  async prepare(job: Job): Promise<string> {
    try {
      const c = await this.context(job);
      const upstream = job.pull ? job.branch : job.base;
      const fetchRef = `refs/devbot/fetched/${job.issue}`;
      const remote = c.origin.protocol === 'ssh' ? `git@github.com:${job.repo}.git` : `https://github.com/${job.repo}.git`;
      let ssh: NodeJS.ProcessEnv = {};
      if ((c.origin.protocol === 'ssh') !== (c.mapping.sshIdentity === 'deploy-key')) return fail('worktree-unavailable');
      if (c.origin.protocol === 'ssh') {
        const identity = path.join(this.dataDir, 'ssh', job.repo);
        const stat = await lstat(identity);
        if (await realpath(identity) !== identity || !stat.isFile() || (stat.mode & 0o077)
          || stat.uid !== process.getuid?.()) return fail('worktree-unavailable');
        ssh = { GIT_SSH_COMMAND: `${sshCommand} -i ${shellQuote(identity)}` };
      }
      const refspec = `+refs/heads/${upstream}:${fetchRef}`;
      if (this.fetchForTest) await this.fetchForTest(c.source, remote, refspec);
      else await this.git(c.source, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', remote, refspec], ssh);
      if (job.pull) {
        if (decode(await this.git(c.source, ['rev-parse', fetchRef])).trim() !== job.expected) return fail('worktree-unavailable');
      } else {
        await this.git(c.source, ['merge-base', '--is-ancestor', job.rootSha, fetchRef]);
      }
      const exists = await lstat(c.worktree).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (!exists) {
        if (job.kind !== 'start') return fail('worktree-unavailable');
        await this.git(c.source, ['worktree', 'add', '-b', job.branch, '--', c.worktree, job.rootSha]);
      }
      await this.assertWorktree(c, job);
      if (job.clean) {
        const result = await this.capture(job, c.worktree, false);
        if (result.changes.length) return fail('worktree-unavailable');
      }
      return c.worktree;
    } catch { return fail('worktree-unavailable'); }
  }

  private records(output: Buffer): Tree {
    const result: Tree = new Map();
    const normalized = new Set();
    for (const record of fields(output)) {
      const m = /^(100644|100755) (?:(?:blob) )?([a-f0-9]{40})(?: 0)?\t([^\n\r]+)$/u.exec(record);
      if (!m || !safeTreePath(m[3])) return fail('unsafe-changes');
      const key = m[3].normalize('NFC').toLowerCase();
      if (normalized.has(key) || result.size >= MAX_TREE_FILES) return fail('unsafe-changes');
      normalized.add(key);
      result.set(m[3], { mode: m[1], oid: m[2] });
    }
    return result;
  }

  private async blobs(worktree: string, oids: string[]): Promise<Map<string, Buffer>> {
    const ids = [...new Set(oids)];
    if (!ids.length) return new Map();
    const output = await this.git(worktree, ['cat-file', '--batch'], {}, MAX_SNAPSHOT_BYTES + MAX_TREE_FILES * 88,
      Buffer.from(`${ids.join('\n')}\n`));
    const blobs = new Map<string, Buffer>();
    let start = 0;
    let total = 0;
    for (const id of ids) {
      const end = output.indexOf(10, start);
      if (end < 0 || end - start > 100) return fail('unsafe-changes');
      const header = output.subarray(start, end).toString();
      const match = /^([a-f0-9]{40}) blob (\d+)$/.exec(header);
      if (!match || match[1] !== id) return fail('unsafe-changes');
      const size = Number(match[2]);
      total += size;
      const next = end + 1 + size;
      if (!Number.isSafeInteger(size) || total > MAX_SNAPSHOT_BYTES || output[next] !== 10) return fail('unsafe-changes');
      blobs.set(id, output.subarray(end + 1, next));
      start = next + 1;
    }
    if (start !== output.length) return fail('unsafe-changes');
    return blobs;
  }

  private async capture(job: Job, worktree: string, includeBlobs: boolean) {
    const indexDir = await mkdtemp(path.join(this.dataDir, 'index-'));
    try {
      const env = { GIT_INDEX_FILE: path.join(indexDir, 'index') };
      await this.git(worktree, ['read-tree', job.expected], env);
      // Budget the staging operation before Git copies bytes into the local object store.
      const names = new Set(fields(await this.git(worktree, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], env)));
      if (names.size > MAX_TREE_FILES) return fail('unsafe-changes');
      let total = 0;
      for (const name of names) {
        if (!safeTreePath(name)) return fail('unsafe-changes');
        const file = path.join(worktree, name);
        const st = await lstat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (!st) continue;
        total += st.size;
        if (!st.isFile() || total > MAX_SNAPSHOT_BYTES || await realpath(file) !== file) return fail('unsafe-changes');
      }
      await this.git(worktree, ['add', '--all', '--', '.'], env);
      const [baseline, listed, treeOid] = await Promise.all([
        this.git(worktree, ['ls-tree', '-rz', job.expected]),
        this.git(worktree, ['ls-files', '--stage', '-z'], env),
        this.git(worktree, ['write-tree'], env),
      ]);
      const before = this.records(baseline);
      const after = this.records(listed);
      const changed: [string, Entry | null][] = [];
      for (const name of new Set([...before.keys(), ...after.keys()])) {
        const old = before.get(name);
        const fresh = after.get(name);
        if (old?.oid === fresh?.oid && old?.mode === fresh?.mode) continue;
        if (!publishablePath(name) || (old && old.mode !== '100644') || (fresh && fresh.mode !== '100644')) {
          return fail('unsafe-changes');
        }
        changed.push([name, fresh ?? null]);
      }
      if (changed.length > 80) return fail('unsafe-changes');
      const blobMap = includeBlobs && changed.length ? await this.blobs(worktree, [...after.values()].map((e) => e.oid)) : null;
      const changes = changed.map(([name, entry]) => ({
        path: name, contents: entry ? (blobMap?.get(entry.oid)?.toString('base64') ?? '') : null,
      }));
      if (changes.length && includeBlobs && !changesSchema.safeParse(changes).success) return fail('unsafe-changes');
      return { changes, after, blobMap, tree: decode(treeOid).trim() };
    } finally { await rm(indexDir, { recursive: true, force: true }); }
  }

  async verifyAndValidate(job: Job, worktree: string): Promise<Change[]> {
    try {
      const c = await this.context(job);
      if (c.worktree !== worktree) return fail('worktree-unavailable');
      await this.assertWorktree(c, job);
      const captured = await this.capture(job, worktree, true);
      if (!captured.changes.length || !captured.blobMap) return fail('no-changes');
      const snapshot = await mkdtemp(path.join(this.dataDir, 'snapshot-'));
      try {
        for (const [name, entry] of captured.after) {
          const file = path.join(snapshot, name);
          const bytes = captured.blobMap.get(entry.oid);
          if (!bytes) return fail('unsafe-changes');
          await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          const handle = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
            entry.mode === '100755' ? 0o700 : 0o600);
          try { await handle.writeFile(bytes); } finally { await handle.close(); }
        }
        try {
          if (!this.validatorPathForTest) {
            const stat = await lstat(nodeValidator);
            if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) || await realpath(nodeValidator) !== nodeValidator) {
              return fail('validation-failed');
            }
          }
          // Only the LAN-installed executable and a locally generated snapshot path.
          await run(this.validatorPathForTest ?? nodeValidator, [snapshot], snapshot, scopedEnv(undefined), 256 * 1024, 180_000);
        } catch { return fail('validation-failed'); }
      } finally { await rm(snapshot, { recursive: true, force: true }); }
      await this.assertWorktree(c, job);
      const after = await this.capture(job, worktree, false);
      if (after.tree !== captured.tree) return fail('validation-failed');
      return captured.changes;
    } catch (error) {
      if (error instanceof WorkError) throw error;
      return fail('unsafe-changes');
    }
  }
}
