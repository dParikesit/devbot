import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { branchFor, changesSchema, publishablePath, safeTreePath } from '../common.ts';
import type { BlockReason, Change, Cleanup, CleanupResult, Job } from '../common.ts';
import type { MappedRepo } from '../control.ts';
import { readPrivate, writePrivate } from './private-files.ts';
import { inspectLinuxMetadata } from './fs-metadata.ts';

const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MAX_TREE_FILES = 4_000;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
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
const directoryIdentity = async (directory: string) => {
  const st = await lstat(directory, { bigint: true });
  if (!st.isDirectory() || !st.birthtimeNs || await realpath(directory) !== directory) return fail('worktree-unavailable');
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
};
const fileIdentity = async (file: string) => {
  const st = await lstat(file, { bigint: true });
  if (!st.isFile() || st.size > 8192n || await realpath(file) !== file) return fail('worktree-unavailable');
  return `${st.dev}:${st.ino}:${st.ctimeNs}`;
};
const syncDirectory = async (directory: string) => {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
};
const metadataProbe = (cwd: string, mask: number, targets: string[]) =>
  run('/usr/bin/python3', ['-I', '-S', '-c', inspectLinuxMetadata, String(mask), ...targets], cwd, scopedEnv(undefined), 64);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const proofSchema = z.strictObject({
  route: z.string(), worktree: z.string(), root: z.string(), common: z.string(),
  admin: z.string(), directoryId: z.string(), adminId: z.string(), branchId: z.string(),
  creator: z.uuid(), mask: z.number().int().min(0).max(0o777), commonId: z.string(), headLog: z.string(),
});
type GitContext = Awaited<ReturnType<GitWork['context']>>;
const repoMutations = new Map<string, Promise<void>>();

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
    private readonly probe = metadataProbe,
  ) {}

  private gitArgs(args: string[]) {
    return [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
      '-c', 'core.autocrlf=false', '-c', 'submodule.recurse=false', '-c', 'fetch.recurseSubmodules=false', '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false', '-c', 'http.followRedirects=false',
      ...args,
    ];
  }
  private gitEnv(extra: NodeJS.ProcessEnv = {}) {
    return {
      ...scopedEnv(process.env.HOME), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'https:ssh', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_SSH_COMMAND: `${sshCommand} -o IdentityFile=none`,
      ...extra,
    };
  }
  private git(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}, limit?: number, data?: Buffer) {
    return run('git', this.gitArgs(args), cwd, this.gitEnv(extra), limit, 45_000, data);
  }

  // Linked checkouts can share a common directory even with different local
  // paths. Hold this only for worker Git operations, never for an agent turn.
  private async mutateRepo<T>(c: GitContext, operation: (common: string) => Promise<T>) {
    const common = await realpath(decode(await this.git(c.source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
    const previous = repoMutations.get(common);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    repoMutations.set(common, held);
    await previous;
    try { return await operation(common); }
    finally {
      release();
      if (repoMutations.get(common) === held) repoMutations.delete(common);
    }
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
    return { mapping, source, origin, worktree };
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
      return await this.mutateRepo(c, () => this.prepareTree(job, c));
    } catch { return fail('worktree-unavailable'); }
  }

  private async prepareTree(job: Job, c: GitContext) {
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
    if (!await statIfPresent(c.worktree)) {
      if (job.kind !== 'start' || job.branch !== branchFor(job.issue)) return fail('worktree-unavailable');
      // Reserve the path so adoption, including after a crash, cannot create deletion proof.
      await mkdir(c.worktree, { mode: 0o700 });
      const created = await directoryIdentity(c.worktree).catch(() => null);
      await this.git(c.source, ['worktree', 'add', '-b', job.branch, '--', c.worktree, job.rootSha]);
      if (created) await this.recordCreation(c, job, created);
    }
    await this.assertWorktree(c, job);
    if (job.clean) {
      const result = await this.capture(job, c.worktree, false);
      if (result.changes.length) return fail('worktree-unavailable');
    }
    return c.worktree;
  }

  private proofFile(job: Pick<Job, 'repo' | 'issue'>) {
    const key = createHash('sha256').update(`${job.repo}:${job.issue}`).digest('hex');
    return path.join(this.dataDir, `worktree-creation-v2-${key}.json`);
  }
  private async recordCreation(c: GitContext, job: Job, directoryId: string) {
    try {
      if (await directoryIdentity(c.worktree) !== directoryId) return;
      const common = decode(await this.git(c.source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
      const admin = decode(await this.git(c.worktree, ['rev-parse', '--absolute-git-dir'])).trim();
      if (path.dirname(admin) !== path.join(common, 'worktrees')) return;
      const adminId = await directoryIdentity(admin);
      await this.assertLink(c.worktree, admin, admin);
      const branchId = await this.branchIdentity(c.source, common, job.branch, job.rootSha, c.worktree);
      if (branchId) writePrivate(this.proofFile(job), JSON.stringify({
        route: job.route, worktree: c.worktree, root: job.rootSha, common, admin, directoryId, adminId, branchId,
        creator: job.id, mask: process.umask(), commonId: await directoryIdentity(common),
        headLog: digest(await readFile(path.join(admin, 'logs/HEAD'))),
      }));
    } catch { /* Work can proceed; cleanup requires proof recorded at creation. */ }
  }

  private async assertLink(worktree: string, liveAdmin: string, actualAdmin: string,
    backlink = Buffer.from(`${path.join(worktree, '.git')}\n`)) {
    for (const [file, value] of [
      [path.join(worktree, '.git'), Buffer.from(`gitdir: ${liveAdmin}\n`)],
      [path.join(actualAdmin, 'gitdir'), backlink],
      [path.join(actualAdmin, 'commondir'), Buffer.from('../..\n')],
    ] as const) {
      await fileIdentity(file);
      if (!(await readFile(file)).equals(value)) return fail('worktree-unavailable');
    }
  }

  private async branchIdentity(source: string, common: string, branch: string, root: string, checkedOut = '') {
    const ref = `refs/heads/${branch}`;
    const config = fields(await this.git(source, ['config', '--local', '--no-includes', '--null', '--list']));
    if (config.some((line) => line.toLowerCase().startsWith(`branch.${branch}.`))) return fail('worktree-unavailable');
    // Require a direct loose ref we can identify under Git's own ref lock.
    // worktreepath uses Git's checked-out check, including rebase/bisect.
    const readRef = async () => (await this.git(source, ['for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)', ref])).toString();
    const loose = path.join(common, ref);
    if (!await statIfPresent(loose) && !await readRef()) return null;
    const looseId = await fileIdentity(loose);
    if (await readFile(loose, 'utf8') !== `${root}\n`) return fail('worktree-unavailable');
    const log = path.join(common, 'logs', ref);
    const logId = await fileIdentity(log);
    const history = decode(await this.git(source, ['reflog', 'show', '--format=%H%x09%gs', ref])).trim();
    if (history !== `${root}\tbranch: Created from ${root}`) return fail('worktree-unavailable');
    if (await readRef() !== `${ref}\0${root}\0\0${checkedOut}\n`) return fail('worktree-unavailable');
    return `${looseId}/${logId}`;
  }

  private async retireBranch(source: string, ref: string, job: Cleanup, verify: () => Promise<void>) {
    // Prepare locks the ref before the final provenance and checkout checks.
    // EOF/abort releases Git's transaction if the worker cannot prove ownership.
    const child = spawn('git', this.gitArgs(['update-ref', '--stdin']), {
      cwd: source, env: this.gitEnv(), stdio: ['pipe', 'pipe', 'ignore'],
    });
    const result = new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    child.stdin.on('error', () => { /* The process result is checked below. */ });
    const timer = setTimeout(() => child.kill('SIGKILL'), 45_000).unref();
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    try {
      child.stdin.write(`start\noption no-deref\ndelete ${ref} ${job.rootSha}\noption no-deref\nverify refs/devbot/recovery/${job.id} ${job.rootSha}\nprepare\n`);
      if ((await lines.next()).value !== 'start: ok' || (await lines.next()).value !== 'prepare: ok') return fail('worktree-unavailable');
      await verify();
      child.stdin.end('commit\n');
      if ((await lines.next()).value !== 'commit: ok' || await result !== 0) return fail('worktree-unavailable');
    } finally {
      if (!child.stdin.writableEnded) child.stdin.end('abort\n');
      await result;
      clearTimeout(timer);
    }
  }

  // A loose ref may shadow a packed copy: deleting both would replace the
  // shared file (and lose its metadata). Do not guess from the loose ref.
  private async looseOnly(source: string, common: string, ref: string, prepared: boolean) {
    const pack = path.join(common, 'packed-refs');
    // During prepare Git may hold its own packed-refs.lock. Re-read the
    // published file under that transaction before committing the deletion.
    if ((!prepared && await statIfPresent(`${pack}.lock`)) || await statIfPresent(`${pack}.new`)
      || decode(await this.git(source, ['rev-parse', '--show-ref-format'])) !== 'files\n') return false;
    const fd = await open(pack, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    if (!fd) return true;
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.size > 4 * 1024 * 1024) return false;
      const data = Buffer.alloc(st.size);
      if ((await fd.read(data, 0, data.length, 0)).bytesRead !== st.size || (await fd.stat()).size !== st.size || data.includes(0)) return false;
      return data.toString('latin1').split('\n').every((line) =>
        !line || line.startsWith('#') || /^\^[0-9a-f]{40}$/.test(line)
        || (/^[0-9a-f]{40} refs\/[^\x00-\x20\x7f]+$/.test(line) && line.slice(41) !== ref));
    } finally { await fd.close(); }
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

  private async assertRemovalSnapshot(worktree: string, admin: string, job: Cleanup, ownedLocks: string[]) {
    const env = { GIT_DIR: admin, GIT_WORK_TREE: worktree, GIT_OPTIONAL_LOCKS: '0' };
    await this.git(worktree, ['diff', '--cached', '--quiet', '--no-ext-diff'], env);
    const normalFiles = new Set(['HEAD', 'ORIG_HEAD', 'commondir', 'gitdir', 'index']);
    for (const entry of await readdir(admin, { withFileTypes: true })) {
      if (entry.isFile() && (normalFiles.has(entry.name) || ownedLocks.includes(entry.name))) continue;
      if (entry.isDirectory() && (entry.name === 'refs' || entry.name === 'logs')) {
        const contents = await readdir(path.join(admin, entry.name), { withFileTypes: true });
        if (contents.every((child) => entry.name === 'logs' && child.name === 'HEAD' && child.isFile())) continue;
      }
      return fail('worktree-unavailable');
    }
    const flags = fields(await this.git(worktree, ['ls-files', '-v', '-z'], env));
    if (flags.some((line) => !line.startsWith('H '))) return fail('worktree-unavailable');
    const history = decode(await this.git(worktree, ['reflog', 'show', '--format=%H', 'HEAD'], env)).trim().split('\n');
    if (history.some((head) => head !== job.rootSha)) return fail('worktree-unavailable');
    if (await this.removalTree(worktree) !== job.tree) return fail('unsafe-changes');
  }

  private async assertRecoverableIndex(worktree: string, admin: string, root: string) {
    if (!(await lstat(path.join(admin, 'index'))).isFile()) return fail('unsafe-changes');
    const env = { GIT_DIR: admin, GIT_WORK_TREE: worktree, GIT_OPTIONAL_LOCKS: '0' };
    const [staged, baseline, undo, shared] = await Promise.all([
      this.git(worktree, ['ls-files', '--stage', '--sparse', '-z'], env),
      this.git(worktree, ['ls-tree', '-rz', root], env),
      this.git(worktree, ['ls-files', '--resolve-undo', '-z'], env),
      this.git(worktree, ['rev-parse', '--shared-index-path'], env),
    ]);
    // A split index needs another index file; resolve-undo can refer to
    // staged-only blobs even if stage 0 matches HEAD. Refuse both. The
    // records parser also refuses directory (sparse), gitlink and conflict entries.
    if (undo.length || decode(shared).trim()) return fail('unsafe-changes');
    const index = this.records(staged);
    const base = this.records(baseline);
    if (index.size !== base.size) return fail('unsafe-changes');
    for (const [name, entry] of index) {
      const expected = base.get(name);
      if (expected?.oid !== entry.oid || expected.mode !== entry.mode) return fail('unsafe-changes');
    }
    const ids = [...new Set([...index.values()].map(({ oid }) => oid))];
    if (ids.length) {
      const objects = await this.git(worktree, ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
        env, undefined, Buffer.from(`${ids.join('\n')}\n`));
      if (decode(objects) !== ids.map((oid) => `${oid} blob\n`).join('')) return fail('unsafe-changes');
    }
  }

  async cleanup(job: Cleanup, authorize: () => Promise<boolean>): Promise<CleanupResult | null> {
    try {
      const c = await this.context(job);
      return await this.mutateRepo(c, (common) => this.cleanupTree(job, authorize, c, common));
    } catch {
      return 'local-provenance-unavailable';
    }
  }

  private async cleanupTree(job: Cleanup, authorize: () => Promise<boolean>, c: GitContext, common: string) {
    const branch = branchFor(job.issue);
    const ref = `refs/heads/${branch}`;
    const parked = `${job.worktree}.cleanup-${job.id}`;
    const checkpoint = path.join(this.dataDir, `cleanup-v2-${job.id}.json`);
    let proof: z.infer<typeof proofSchema>;
    let phase: 'parking' | 'archiving' | 'protected-archive' | 'restoring' | 'rolled-back' | 'done' | undefined;
    try {
      const saved = readPrivate(this.proofFile(job), 8192);
      if (!saved) return 'local-provenance-unavailable';
      proof = proofSchema.parse(JSON.parse(saved));
      if (proof.creator !== job.creator || proof.route !== job.route || proof.root !== job.rootSha || proof.worktree !== c.worktree
        || proof.commonId !== await directoryIdentity(common)
        || proof.common !== common || path.dirname(proof.admin) !== path.join(common, 'worktrees')) return 'local-provenance-unavailable';
    } catch {
      return 'local-provenance-unavailable';
    }
    const signature = JSON.stringify([job, proof]);
    const plain = async (...targets: string[]) => {
      if ((await this.probe(this.dataDir, proof.mask, targets)).toString() !== 'metadata-clear\n') return fail('worktree-unavailable');
    };
    const save = async (next: NonNullable<typeof phase>) => {
      if (await statIfPresent(checkpoint)) await plain(`receipt:${checkpoint}`);
      writePrivate(checkpoint, `${next}\n${signature}`);
      phase = next;
    };
    const archiveRoot = path.join(proof.common, 'devbot-recovery');
    const archivedAdmin = path.join(archiveRoot, job.id);
    const recoveryRef = `refs/devbot/recovery/${job.id}`;
    const archiveHasRoot = async () => {
      return decode(await this.git(c.source, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', recoveryRef]))
        === `${recoveryRef} ${job.rootSha} \n`;
    };
    const checkArchiveRoot = async () => {
      const stat = await lstat(archiveRoot);
      if (!stat.isDirectory() || await realpath(archiveRoot) !== archiveRoot
        || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) return fail('worktree-unavailable');
    };
    // Hard-link durable receipts into Git's lock paths. A restarted worker
    // can distinguish its locks from the user's by inode. Git honors
    // `locked` even if the worktree backlink is temporarily unreadable.
    const lockReceipt = (name: string) => path.join(archiveRoot, `${job.id}.${name === 'index.lock' ? 'index-lock' : 'move-lock'}`);
    const lockValue = (name: string) => name === 'index.lock' ? signature : `Devbot cleanup ${job.id}\n`;
    const hasLockReceipt = async (name: string) => {
      if (!await statIfPresent(archiveRoot)) return false;
      await checkArchiveRoot();
      const saved = readPrivate(lockReceipt(name), 16384);
      if (saved !== null && saved !== lockValue(name)) return fail('worktree-unavailable');
      return saved !== null;
    };
    const ownsLock = async (admin: string, name: string) => {
      if (!await hasLockReceipt(name)) return false;
      const lock = path.join(admin, name);
      if (!await statIfPresent(lock)) return false;
      const [receipt, actual] = await Promise.all([lstat(lockReceipt(name), { bigint: true }), lstat(lock, { bigint: true })]);
      return receipt.isFile() && actual.isFile() && receipt.dev === actual.dev && receipt.ino === actual.ino;
    };
    const releaseLock = async (admin: string, name: string) => {
      if (!await hasLockReceipt(name)) return;
      if (await ownsLock(admin, name)) {
        await plain(`lock-pair:${lockReceipt(name)}`);
        await unlink(path.join(admin, name));
        await syncDirectory(admin);
      }
      await plain(`receipt:${lockReceipt(name)}`);
      await unlink(lockReceipt(name));
      await syncDirectory(archiveRoot);
    };
    const acquireLock = async (admin: string, name: string) => {
      await mkdir(archiveRoot, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      await checkArchiveRoot();
      if (!await hasLockReceipt(name)) writePrivate(lockReceipt(name), lockValue(name));
      if (!await ownsLock(admin, name)) await link(lockReceipt(name), path.join(admin, name));
      await syncDirectory(admin);
      if (!await ownsLock(admin, name)) return fail('worktree-unavailable');
    };
    const verifySnapshot = async (location: string, admin: string, prepared = false) => {
      const ownedLocks: string[] = [];
      for (const name of ['locked', 'index.lock']) {
        if (await ownsLock(admin, name)) ownedLocks.push(name);
      }
      await this.assertRemovalSnapshot(location, admin, job, ownedLocks);
      if (digest(await readFile(path.join(admin, 'logs/HEAD'))) !== proof.headLog
        || (await statIfPresent(path.join(admin, 'ORIG_HEAD')) && await readFile(path.join(admin, 'ORIG_HEAD'), 'utf8') !== `${job.rootSha}\n`)
        || !await this.looseOnly(c.source, proof.common, ref, prepared)) return fail('worktree-unavailable');
      const loose = path.join(proof.common, ref), log = path.join(proof.common, 'logs', ref);
      await plain(`tree:${location}`, `admin:${admin}`, `ref:${loose}`, `log:${log}`, `parent:${loose}`, `parent:${log}`,
        `receipt:${this.proofFile(job)}`, ...ownedLocks.map((name) => `owned:${path.join(admin, name)}`));
    };
    const swapBacklink = async (admin: string, value: string) => {
      // Keep the temporary write outside the registration. A crash during
      // the write cannot leave a torn gitdir or a stray file inside admin.
      const pending = path.join(archiveRoot, `${job.id}.${randomUUID()}.gitdir`);
      await plain(`backlink:${path.join(admin, 'gitdir')}`);
      const handle = await open(pending, 'wx', 0o600);
      try { await handle.writeFile(value); await handle.sync(); } finally { await handle.close(); }
      await rename(pending, path.join(admin, 'gitdir'));
      await syncDirectory(admin);
      await syncDirectory(archiveRoot);
    };
    const assertNoForeignRegistration = async () => {
      for (const entry of await readdir(path.dirname(proof.admin))) {
        const candidate = path.join(path.dirname(proof.admin), entry);
        if (candidate === proof.admin) continue;
        await directoryIdentity(candidate);
        const candidateHead = path.join(candidate, 'HEAD');
        const candidateBacklink = path.join(candidate, 'gitdir');
        await fileIdentity(candidateHead);
        await fileIdentity(candidateBacklink);
        const target = decode(await readFile(candidateBacklink)).trimEnd();
        if (!target || target.includes('\n')) return fail('worktree-unavailable');
        const resolved = path.resolve(candidate, target);
        if ([c.worktree, parked].some((worktree) => resolved === path.join(worktree, '.git'))
          || await readFile(candidateHead, 'utf8') === `ref: ${ref}\n`) return fail('worktree-unavailable');
      }
    };
    const inspect = async (repair = true): Promise<{
      location: string; admin: string; archived: boolean; branchId: string | null;
    }> => {
      const original = !!await statIfPresent(c.worktree);
      const quarantine = !!await statIfPresent(parked);
      if (original === quarantine || (quarantine && !phase)) return fail('worktree-unavailable');
      const location = original ? c.worktree : parked;
      const archived = !!await statIfPresent(archivedAdmin);
      if (archived) {
        await checkArchiveRoot();
        if (original || (phase !== 'archiving' && phase !== 'protected-archive' && phase !== 'restoring')
          || await statIfPresent(proof.admin)) {
          return fail('worktree-unavailable');
        }
      }
      const admin = archived ? archivedAdmin : proof.admin;
      if (await directoryIdentity(location) !== proof.directoryId || await directoryIdentity(admin) !== proof.adminId) {
        return fail('worktree-unavailable');
      }
      const backlinkFile = path.join(admin, 'gitdir');
      const backlinkId = await fileIdentity(backlinkFile);
      const backlink = await readFile(backlinkFile);
      const expectedBacklink = Buffer.from(`${path.join(location, '.git')}\n`);
      const ownsMoveLock = await ownsLock(admin, 'locked');
      if (await statIfPresent(path.join(admin, 'locked')) && !ownsMoveLock) return fail('worktree-unavailable');
      const otherPath = original ? parked : c.worktree;
      const otherBacklink = Buffer.from(`${path.join(otherPath, '.git')}\n`);
      // Older Git moves can leave a stale backlink or a byte-prefix of
      // either path (including zero bytes). Accept it only during a saved
      // move, and prove that no other admin area can claim either checkout.
      const split = repair && !archived && (phase === 'parking' || phase === 'restoring')
        && !backlink.equals(expectedBacklink) && [expectedBacklink, otherBacklink]
          .some((candidate) => candidate.subarray(0, backlink.length).equals(backlink));
      await this.assertLink(location, proof.admin, admin, split ? backlink : expectedBacklink);
      const head = path.join(admin, 'HEAD');
      await fileIdentity(head);
      if (await readFile(head, 'utf8') !== `ref: ${ref}\n`) return fail('worktree-unavailable');
      // Git can omit an empty backlink from `worktree list`.
      if (split) await assertNoForeignRegistration();
      const listing = decode(await this.git(c.source, ['worktree', 'list', '--porcelain', '-z']));
      const records = listing.split('\0\0').map((entry) => entry.split('\0'));
      const related = records
        .filter(([name, ...attrs]) => name === `worktree ${c.worktree}` || name === `worktree ${parked}` || attrs.includes(`branch ${ref}`));
      const [record] = related;
      if (records.some((row) => row[0] && row !== record && (!row.some((v) => v.startsWith('branch refs/heads/'))
        || row.some((v) => /^(locked|prunable|bare)( |$)/.test(v))))) return fail('worktree-unavailable');
      // Git removes an empty worktrees/ after gc or removal of the last
      // unrelated checkout. Its absence is expected only after our archive.
      const registrations = path.dirname(proof.admin);
      const admins = [proof.common];
      if (!archived || await statIfPresent(registrations)) {
        if (await realpath(registrations) !== registrations) return fail('worktree-unavailable');
        admins.push(...(await readdir(registrations)).map((n) => path.join(registrations, n)));
      }
      for (const dir of admins) {
        if (await realpath(dir) !== dir || (await readdir(dir)).some((n) => /^(BISECT_|rebase-|sequencer$)/.test(n))) return fail('worktree-unavailable');
      }
      const absent = archived || (split && !backlink.length);
      if (related.length !== (absent ? 0 : 1)) return fail('worktree-unavailable');
      const listedPath = record?.[0].slice('worktree '.length) ?? '';
      if (record) {
        const reportedPath = backlink.toString().trimEnd().replace(/\/\.git$/, '');
        if (record === records[0] || !record.includes(`branch ${ref}`) || !record.includes(`HEAD ${job.rootSha}`)
          || (!split && listedPath !== location)
          || (split && path.normalize(listedPath) !== path.normalize(reportedPath || '/'))
          || record.some((line) => (!ownsMoveLock && /^locked(?: |$)/.test(line)) || (!split && /^prunable(?: |$)/.test(line)))) {
          return fail('worktree-unavailable');
        }
      }
      const branchId = await this.branchIdentity(c.source, proof.common, branch, job.rootSha, listedPath);
      if (branchId !== proof.branchId && (!archived || branchId !== null)) return fail('worktree-unavailable');
      if (split) {
        await acquireLock(admin, 'locked');
        if (await statIfPresent(otherPath) || await fileIdentity(backlinkFile) !== backlinkId
          || await directoryIdentity(location) !== proof.directoryId || await directoryIdentity(admin) !== proof.adminId) {
          return fail('worktree-unavailable');
        }
        await this.assertLink(location, proof.admin, admin, backlink);
        await assertNoForeignRegistration();
        await swapBacklink(admin, expectedBacklink.toString());
        return inspect(false);
      }
      return { location, admin, archived, branchId };
    };
    const moveWorktree = async (from: string, to: string) => {
      const state = await inspect();
      if (state.archived || state.location !== from) return fail('worktree-unavailable');
      await acquireLock(proof.admin, 'locked');
      if ((await inspect()).location !== from || await statIfPresent(to)) return fail('worktree-unavailable');
      // The checkout stays beside its old path. Keep Git's prune protection
      // in place while atomically replacing (never truncating) the backlink.
      await rename(from, to);
      await syncDirectory(path.dirname(to));
      await swapBacklink(proof.admin, `${path.join(to, '.git')}\n`);
    };
    const moveAdmin = async (from: string, to: string) => {
      if (await statIfPresent(to)) return fail('worktree-unavailable');
      await rename(from, to);
      await syncDirectory(path.dirname(from));
      await syncDirectory(path.dirname(to));
    };
    const rollback = async (): Promise<CleanupResult> => {
      let state = await inspect();
      if (!state.branchId) return fail('worktree-unavailable');
      await save('restoring');
      if (state.archived) {
        // The original admin area, including its index, is restored as one directory.
        await moveAdmin(archivedAdmin, proof.admin);
        state = await inspect();
      }
      if (state.location === parked) await moveWorktree(parked, c.worktree);
      if ((await inspect()).location !== c.worktree) return fail('worktree-unavailable');
      await releaseLock(proof.admin, 'index.lock');
      await releaseLock(proof.admin, 'locked');
      await save('rolled-back');
      return 'local-removal-rolled-back';
    };
    try {
      const saved = readPrivate(checkpoint, 16384);
      if (saved !== null) {
        const newline = saved.indexOf('\n');
        const storedPhase = saved.slice(0, newline);
        if (saved.slice(newline + 1) !== signature
          || !['parking', 'archiving', 'protected-archive', 'restoring', 'rolled-back', 'done'].includes(storedPhase)) {
          return 'local-provenance-unavailable';
        }
        phase = storedPhase as NonNullable<typeof phase>;
      }
      if (phase === 'done') return 'local-archived'; // Lost ACK: never touch a reused branch or path.
      let state = await inspect();
      if (phase === 'rolled-back') return state.location === c.worktree ? 'local-removal-rolled-back' : 'local-removal-incomplete';
      if (phase === 'restoring') return await rollback();
      // Older checkpoints detached without guarding staged objects. Re-register
      // them when possible; never report an unprotected archive as complete.
      if (state.archived && phase === 'archiving') return await rollback();
      if (state.archived && !state.branchId) {
        if (!await archiveHasRoot()) return 'local-removal-incomplete';
        await releaseLock(state.admin, 'index.lock');
        await releaseLock(state.admin, 'locked');
        await save('done');
        return 'local-archived';
      }
      // If the branch acquired a packed copy during an interruption, leave
      // the recovery archive and branch where they are; don't start a new move.
      if (state.archived && !await this.looseOnly(c.source, proof.common, ref, false)) return 'local-removal-incomplete';
      try {
        await verifySnapshot(state.location, state.admin);
        // Reject already unsupported indexes before parking. This preflight
        // is advisory: the index is checked again under lock before detach.
        await this.assertRecoverableIndex(state.location, state.admin, job.rootSha);
      } catch {
        return phase ? await rollback() : 'local-snapshot-unverified';
      }
      const resuming = !!phase;
      if (!phase) await save('parking');
      if (!await authorize()) {
        if (resuming) return await rollback();
        // A definite denial on a fresh attempt cannot have moved anything or
        // acquired a fence. Transport errors retain the receipt for restart.
        await plain(`receipt:${checkpoint}`);
        writePrivate(checkpoint, null);
        return null;
      }
      state = await inspect();
      if (state.location === c.worktree) {
        await verifySnapshot(c.worktree, state.admin);
        await moveWorktree(c.worktree, parked);
        if (!await authorize()) return await rollback();
        state = await inspect();
      }
      try {
        await acquireLock(state.admin, 'index.lock');
        await verifySnapshot(state.location, state.admin);
        await this.assertRecoverableIndex(state.location, state.admin, job.rootSha);
        if (!await archiveHasRoot()) {
          if (await statIfPresent(path.join(proof.common, recoveryRef)) || await statIfPresent(path.join(proof.common, 'logs', recoveryRef))) return fail('worktree-unavailable');
          await this.git(c.source, ['update-ref', '--no-deref', recoveryRef, job.rootSha, '0'.repeat(40)]);
        }
        if (!await archiveHasRoot()) return fail('worktree-unavailable');
      } catch { return await rollback(); }
      if (!state.archived) {
        if (!await authorize()) return await rollback();
        await save('protected-archive');
        state = await inspect();
        if (state.location !== parked || state.archived || !await ownsLock(state.admin, 'index.lock')) return fail('worktree-unavailable');
        await verifySnapshot(parked, state.admin);
        // Never recursively delete a mutable directory. Unregister by moving
        // the original admin area, without rewriting or deleting its index.
        await moveAdmin(proof.admin, archivedAdmin);
      }
      if (!await authorize()) return await rollback();
      await verifySnapshot(parked, archivedAdmin);
      await this.retireBranch(c.source, ref, job, async () => {
        if (!await ownsLock(archivedAdmin, 'index.lock') || !await archiveHasRoot()) return fail('worktree-unavailable');
        await verifySnapshot(parked, archivedAdmin, true);
        const live = await inspect();
        if (!live.archived || live.branchId !== proof.branchId) return fail('worktree-unavailable');
      });
      if ((await inspect()).branchId !== null || !await archiveHasRoot()) return 'local-removal-incomplete';
      await releaseLock(archivedAdmin, 'index.lock');
      await releaseLock(archivedAdmin, 'locked');
      await save('done');
      return 'local-archived';
    } catch {
      return phase ? 'local-removal-incomplete' : 'local-snapshot-unverified';
    }
  }
}
