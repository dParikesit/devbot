import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { branchFor, changesSchema, publishablePath, safeTreePath } from '../common.ts';
import type { BlockReason, Change, Cleanup, CleanupResult, Job } from '../common.ts';
import type { MappedRepo } from '../control.ts';
import { readPrivate, writePrivate } from './private-files.ts';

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
const statIfPresent = (file: string) => lstat(file).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const objectId = (type: 'blob' | 'tree', bytes: Buffer) =>
  createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest();

export interface Work {
  prepare(job: Job): Promise<string>;
  collectChanges(job: Job, worktree: string): Promise<Change[]>;
  cleanup?(job: Cleanup, authorize: () => Promise<boolean>): Promise<CleanupResult | null>;
}

export class GitWork implements Work {
  constructor(
    private readonly repositories: Record<string, MappedRepo>,
    private readonly dataDir: string,
    private readonly fetchForTest?: (cwd: string, remote: string, refspec: string) => Promise<void>,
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

  private async context(job: Pick<Job, 'repo' | 'route' | 'issue' | 'worktree'>) {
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
    return { mapping, source, origin, worktree, local };
  }

  private async assertWorktree(c: Pick<Awaited<ReturnType<GitWork['context']>>, 'source' | 'worktree'>,
    job: Pick<Job, 'branch' | 'rootSha'>) {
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
      const blobMap = includeBlobs ? await this.blobs(worktree, changed.flatMap(([, e]) => e ? [e.oid] : [])) : null;
      const changes = changed.map(([name, entry]) => ({
        path: name, contents: entry ? (blobMap?.get(entry.oid)?.toString('base64') ?? '') : null,
      }));
      if (changes.length && includeBlobs && !changesSchema.safeParse(changes).success) return fail('unsafe-changes');
      return { changes, tree: decode(treeOid).trim() };
    } finally { await rm(indexDir, { recursive: true, force: true }); }
  }

  async collectChanges(job: Job, worktree: string): Promise<Change[]> {
    try {
      const c = await this.context(job);
      if (c.worktree !== worktree) return fail('worktree-unavailable');
      await this.assertWorktree(c, job);
      const captured = await this.capture(job, worktree, true);
      if (!captured.changes.length) return fail('no-changes');
      await this.assertWorktree(c, job);
      const after = await this.capture(job, worktree, false);
      if (after.tree !== captured.tree) return fail('unsafe-changes');
      return captured.changes;
    } catch (error) {
      if (error instanceof WorkError) throw error;
      return fail('unsafe-changes');
    }
  }

  // Unlike publication, removal must account for ignored files and raw bytes
  // that Git filters or index flags could hide. Reject unrepresentable entries.
  private async removalTree(worktree: string) {
    let files = 0, bytes = 0;
    const walk = async (dir: string, prefix = ''): Promise<Buffer> => {
      if (await realpath(dir) !== dir) return fail('unsafe-changes');
      const names = await readdir(dir, { encoding: 'buffer' });
      const entries = [];
      for (const raw of names) {
        const name = decode(raw);
        if (!Buffer.from(name).equals(raw)) return fail('unsafe-changes');
        if (!prefix && name === '.git') continue;
        const relative = `${prefix}${name}`;
        if (!safeTreePath(relative) || ++files > MAX_TREE_FILES) return fail('unsafe-changes');
        const file = path.join(dir, name);
        const stat = await lstat(file, { bigint: true });
        if (stat.isDirectory()) {
          entries.push({ name, order: Buffer.from(`${name}/`), mode: '40000', id: await walk(file, `${relative}/`) });
          continue;
        }
        if (!stat.isFile() || stat.size > BigInt(MAX_SNAPSHOT_BYTES - bytes)) return fail('unsafe-changes');
        const size = Number(stat.size);
        bytes += size;
        // Read at most the measured size; a file that changed during the read is not proof.
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = await handle.stat({ bigint: true });
          if (!before.isFile() || before.size !== stat.size || before.ino !== stat.ino || before.dev !== stat.dev) {
            return fail('unsafe-changes');
          }
          const content = Buffer.alloc(size);
          let offset = 0;
          while (offset < content.length) {
            const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
            if (!bytesRead) return fail('unsafe-changes');
            offset += bytesRead;
          }
          const after = await handle.stat({ bigint: true });
          if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) return fail('unsafe-changes');
          entries.push({ name, order: raw, mode: before.mode & 0o100n ? '100755' : '100644', id: objectId('blob', content) });
        } finally { await handle.close(); }
      }
      if (!entries.length && prefix) return fail('unsafe-changes');
      entries.sort((a, b) => Buffer.compare(a.order, b.order));
      return objectId('tree', Buffer.concat(entries.flatMap(({ mode, name, id }) => [Buffer.from(`${mode} ${name}\0`), id])));
    };
    return (await walk(worktree)).toString('hex');
  }

  private async assertRemovalSnapshot(source: string, worktree: string, job: Cleanup, branch: string) {
    if (!(await lstat(path.join(worktree, '.git'))).isFile()) return fail('worktree-unavailable');
    await this.assertWorktree({ source, worktree }, { branch, rootSha: job.rootSha });
    const admin = decode(await this.git(worktree, ['rev-parse', '--absolute-git-dir'])).trim();
    const common = decode(await this.git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    if (path.dirname(admin) !== path.join(common, 'worktrees') || await realpath(admin) !== admin) return fail('worktree-unavailable');
    const normalFiles = new Set(['HEAD', 'ORIG_HEAD', 'commondir', 'gitdir', 'index']);
    for (const entry of await readdir(admin, { withFileTypes: true })) {
      if (entry.isFile() && normalFiles.has(entry.name)) continue;
      if (entry.isDirectory() && (entry.name === 'refs' || entry.name === 'logs')) {
        const contents = await readdir(path.join(admin, entry.name), { withFileTypes: true });
        if (contents.every((child) => entry.name === 'logs' && child.name === 'HEAD' && child.isFile())) continue;
      }
      return fail('worktree-unavailable');
    }
    const flags = fields(await this.git(worktree, ['ls-files', '-v', '-z']));
    if (flags.some((line) => !line.startsWith('H '))) return fail('worktree-unavailable');
    const history = decode(await this.git(worktree, ['reflog', 'show', '--format=%H', 'HEAD'])).trim().split('\n');
    if (history.some((head) => head !== job.rootSha)) return fail('worktree-unavailable');
    if (await this.removalTree(worktree) !== job.tree) return fail('unsafe-changes');
  }

  async cleanup(job: Cleanup, authorize: () => Promise<boolean>): Promise<CleanupResult | null> {
    const branch = branchFor(job.issue);
    const ref = `refs/heads/${branch}`;
    const parked = `${job.worktree}.cleanup-${job.id}`;
    const checkpoint = path.join(this.dataDir, `cleanup-v1-${job.id}.json`);
    const checkpointValue = (identity: string) => JSON.stringify([job, identity]);
    let c: Awaited<ReturnType<GitWork['context']>>;
    let current: string | null;
    let hasArtifacts: boolean;
    let started = false;
    let branchIdentity: string | null;
    const inspect = async () => {
      const listing = decode(await this.git(c.source, ['worktree', 'list', '--porcelain', '-z']));
      const related = listing.trimEnd().split('\0\0').map((entry) => entry.split('\0'))
        .filter(([name, ...attrs]) => name === `worktree ${c.worktree}` || name === `worktree ${parked}` || attrs.includes(`branch ${ref}`));
      const original = await statIfPresent(c.worktree);
      const quarantine = await statIfPresent(parked);
      if ((original && !original.isDirectory()) || (quarantine && (!started || !quarantine.isDirectory()))
        || (original && quarantine) || related.length > 1) return fail('worktree-unavailable');
      const location = original ? c.worktree : quarantine ? parked : null;
      const [record] = related;
      if (record && (record[0] !== `worktree ${location ?? parked}` || !record.includes(`branch ${ref}`)
        || !record.includes(`HEAD ${job.rootSha}`) || record.some((line) => /^locked(?: |$)/.test(line)))) {
        return fail('worktree-unavailable');
      }
      if ((location && !record) || (!location && record && !started)) return fail('worktree-unavailable');
      return { location, registered: !!record };
    };
    const inspectBranch = async () => {
      const refs = decode(await this.git(c.source, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref]));
      if (!refs) return null;
      if (refs !== `${ref} ${job.rootSha} \n` || c.local.some((key) => key.startsWith(`branch.${branch}.`))) {
        return fail('worktree-unavailable');
      }
      const history = decode(await this.git(c.source, ['reflog', 'show', '--format=%H%x09%gs', ref])).trim();
      if (history !== `${job.rootSha}\tbranch: Created from ${job.rootSha}`) return fail('worktree-unavailable');
      const log = decode(await this.git(c.source, ['rev-parse', '--path-format=absolute', '--git-path', `logs/${ref}`])).trim();
      const stat = await lstat(log, { bigint: true });
      if (!stat.isFile() || await realpath(log) !== log) return fail('worktree-unavailable');
      return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
    };
    try {
      c = await this.context(job);
      const saved = readPrivate(checkpoint, 8192);
      started = saved !== null;
      const { location, registered } = await inspect();
      branchIdentity = await inspectBranch();
      hasArtifacts = !!(location || registered || branchIdentity);
      if (hasArtifacts && (!branchIdentity || (!location && !started)
        || (started && saved !== checkpointValue(branchIdentity)))) return 'local-snapshot-unverified';
      if (location) await this.assertRemovalSnapshot(c.source, location, job, branch);
      current = location;
    } catch {
      return 'local-snapshot-unverified';
    }
    if (!await authorize()) return null;
    if (!hasArtifacts) {
      if (started) writePrivate(checkpoint, null);
      return 'removed';
    }
    try {
      if (!started) {
        writePrivate(checkpoint, checkpointValue(branchIdentity!));
        started = true;
      }
      if (current === c.worktree) await this.git(c.source, ['worktree', 'move', '--', c.worktree, parked]);
      const rollback = async () => {
        if (await statIfPresent(parked) && !await statIfPresent(c.worktree)) {
          await this.git(c.source, ['worktree', 'move', '--', parked, c.worktree]);
          writePrivate(checkpoint, null);
          return true;
        }
        return false;
      };
      let state;
      try {
        state = await inspect();
        if (state.location === c.worktree || await inspectBranch() !== branchIdentity) return 'local-snapshot-unverified';
        if (state.location) await this.assertRemovalSnapshot(c.source, parked, job, branch);
      } catch {
        await rollback();
        return 'local-snapshot-unverified';
      }
      // The canonical path is out of use. Check the PR and session again before
      // removing the verified dirty snapshot (the local branch still points at the base).
      if (!await authorize()) {
        return await rollback() ? 'local-removal-rolled-back' : null;
      }
      try {
        if (state.location) await this.assertRemovalSnapshot(c.source, parked, job, branch);
      } catch {
        if (await rollback()) return 'local-snapshot-unverified';
        return 'local-removal-incomplete';
      }
      if (state.registered) await this.git(c.source, ['worktree', 'remove', '--force', '--', parked]);
      const remaining = await inspect();
      if (remaining.registered || remaining.location) return 'local-removal-incomplete';
      const remainingBranch = await inspectBranch();
      if (remainingBranch && remainingBranch !== branchIdentity) return 'local-snapshot-unverified';
      if (remainingBranch) await this.git(c.source, ['update-ref', '-d', ref, job.rootSha]);
      writePrivate(checkpoint, null);
      return 'removed';
    } catch {
      return 'local-removal-incomplete';
    }
  }
}
