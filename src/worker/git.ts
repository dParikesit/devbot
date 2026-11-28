import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { branchFor, changesSchema, cleanupSchema, publishablePath, safeTreePath } from '../common.ts';
import type { BlockReason, Change, Cleanup, Job } from '../common.ts';
import type { MappedRepo } from '../control.ts';
import { readPrivate, writePrivate } from './private-files.ts';
import { inspectLinuxMetadata } from './fs-metadata.ts';

const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MAX_TREE_FILES = 4_000;
// Git and readdir return filename bytes, not BOM-prefixed text documents.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type Entry = { mode: string; oid: string };
type Tree = Map<string, Entry>;
type Location = Pick<Job, 'repo' | 'route' | 'issue' | 'worktree'>;
type Owner = {
  creator: string; route: string; worktree: string; rootSha: string; admin: string; treeId: string; adminId: string; commonId: string;
  mask: number; headLog: string; branchLog: string; closing?: { pull: number; head: string; phase: 'aligning' | 'removing' | 'done' };
};
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const exists = (file: string) => lstat(file).then(() => true, (e: NodeJS.ErrnoException) => {
  if (e.code === 'ENOENT') return false;
  throw e;
});
async function directoryId(file: string) {
  const s = await lstat(file, { bigint: true });
  if (!s.isDirectory() || await realpath(file) !== file) return fail('worktree-unavailable');
  return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
}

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
const metadataProbe = (cwd: string, mask: number, targets: string[]) =>
  run('/usr/bin/python3', ['-I', '-S', '-c', inspectLinuxMetadata, String(mask), ...targets], cwd, scopedEnv(undefined), 64);

export interface Work {
  prepare(job: Job): Promise<string>;
  collectChanges(job: Job, worktree: string): Promise<Change[]>;
}

export class GitWork implements Work {
  constructor(
    private readonly repositories: Record<string, MappedRepo>,
    private readonly dataDir: string,
    private readonly fetchForTest?: (cwd: string, remote: string, refspec: string) => Promise<void>,
    private readonly probe = metadataProbe,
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

  private async context(job: Location) {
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

  private ownerFile(creator: string) { return path.join(this.dataDir, `created-${creator}.json`); }

  private async fetchRef(c: Awaited<ReturnType<GitWork['context']>>, repo: string, refspec: string) {
    const remote = c.origin.protocol === 'ssh' ? `git@github.com:${repo}.git` : `https://github.com/${repo}.git`;
    let ssh: NodeJS.ProcessEnv = {};
    if ((c.origin.protocol === 'ssh') !== (c.mapping.sshIdentity === 'deploy-key')) return fail('worktree-unavailable');
    if (c.origin.protocol === 'ssh') {
      const identity = path.join(this.dataDir, 'ssh', repo);
      const stat = await lstat(identity);
      if (await realpath(identity) !== identity || !stat.isFile() || (stat.mode & 0o077)
        || stat.uid !== process.getuid?.()) return fail('worktree-unavailable');
      ssh = { GIT_SSH_COMMAND: `${sshCommand} -i ${shellQuote(identity)}` };
    }
    if (this.fetchForTest) await this.fetchForTest(c.source, remote, refspec);
    else await this.git(c.source, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', remote, refspec], ssh);
  }

  private async adminDir(source: string, wt: string) {
    const admin = decode(await this.git(wt, ['rev-parse', '--absolute-git-dir'])).trim();
    if (path.dirname(admin) !== path.join(source, '.git/worktrees') || await realpath(admin) !== admin
      || await realpath(path.join(wt, '.git')) !== path.join(wt, '.git')
      || await readFile(path.join(admin, 'gitdir'), 'utf8') !== `${wt}/.git\n`
      || await readFile(path.join(wt, '.git'), 'utf8') !== `gitdir: ${admin}\n`) return fail('worktree-unavailable');
    return admin;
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
      await this.fetchRef(c, job.repo, `+refs/heads/${upstream}:${fetchRef}`);
      if (job.pull) {
        if (decode(await this.git(c.source, ['rev-parse', fetchRef])).trim() !== job.expected) return fail('worktree-unavailable');
      } else {
        await this.git(c.source, ['merge-base', '--is-ancestor', job.rootSha, fetchRef]);
      }
      if (!await exists(c.worktree)) {
        if (job.kind !== 'start' || job.branch !== branchFor(job.issue) || await exists(this.ownerFile(job.id))) return fail('worktree-unavailable');
        await this.git(c.source, ['-c', 'core.logAllRefUpdates=true', 'worktree', 'add', '-b', job.branch, '--', c.worktree, job.rootSha],
          { GIT_COMMITTER_NAME: 'Devbot', GIT_COMMITTER_EMAIL: `${job.id}@devbot.invalid` });
        // Only a successful add can mint this receipt. Never backfill a legacy or adopted worktree.
        const admin = await this.adminDir(c.source, c.worktree);
        const owner: Owner = { creator: job.id, route: job.route, worktree: c.worktree, rootSha: job.rootSha, admin,
          treeId: await directoryId(c.worktree), adminId: await directoryId(admin), commonId: await directoryId(path.join(c.source, '.git')),
          mask: process.umask(), headLog: hash(await readFile(path.join(admin, 'logs/HEAD'))),
          branchLog: hash(await readFile(path.join(c.source, '.git/logs/refs/heads', job.branch))) };
        writePrivate(path.join(admin, 'devbot-creator'), job.id);
        writePrivate(this.ownerFile(job.id), JSON.stringify(owner));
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

  // Compare raw bytes and modes, not Git's filtered/ignored view of the working directory.
  // Even an ignored file, an empty extra directory, or a normalized line ending is reason to retain it.
  private async exactFiles(wt: string, tree: Tree) {
    const dirs = new Set<string>();
    for (const name of tree.keys()) {
      for (let d = path.dirname(name); d !== '.'; d = path.dirname(d)) dirs.add(d);
    }
    const remaining = new Map(tree);
    let bytes = 0;
    const visit = async (prefix: string) => {
      for (const raw of await readdir(path.join(wt, prefix), { encoding: 'buffer' })) {
        const component = decode(raw);
        if (!Buffer.from(component, 'utf8').equals(raw)) return false;
        const name = prefix + component;
        if (name === '.git') continue;
        const file = path.join(wt, name), st = await lstat(file);
        if (await realpath(file) !== file || st.uid !== process.getuid?.()) return false;
        if (st.isDirectory() && dirs.delete(name)) {
          if (!await visit(`${name}/`)) return false;
        } else {
          const entry = remaining.get(name);
          if (!entry || !st.isFile() || st.nlink !== 1 || (bytes += st.size) > MAX_SNAPSHOT_BYTES
            || ((st.mode & 0o111) !== 0) !== (entry.mode === '100755')) return false;
          const blob = await readFile(file);
          if (createHash('sha1').update(`blob ${blob.length}\0`).update(blob).digest('hex') !== entry.oid) return false;
          remaining.delete(name);
        }
      }
      return true;
    };
    return await visit('') && !remaining.size && !dirs.size;
  }

  // A loose ref can shadow a packed copy. Git deletes both, replacing the shared
  // packed-refs file and losing its inode metadata. Only delete loose-only refs.
  // Ordinary clones often pack unrelated refs; match the full raw refname, not a prefix.
  private async looseOnly(source: string, ref: string) {
    const pack = path.join(source, '.git/packed-refs');
    if (await exists(`${pack}.lock`) || await exists(`${pack}.new`)
      || decode(await this.git(source, ['rev-parse', '--show-ref-format'])) !== 'files\n') return false;
    const fd = await open(pack, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    if (!fd) return true;
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.size > 4 * 1024 * 1024) return false;
      // Latin-1 preserves arbitrary bytes in unrelated Git refnames. The target
      // is the validated ASCII refs/heads/devbot/issue-N.
      const data = Buffer.alloc(st.size);
      if ((await fd.read(data, 0, data.length, 0)).bytesRead !== st.size || (await fd.stat()).size !== st.size || data.includes(0)) return false;
      return data.toString('latin1').split('\n').every((line) =>
        !line || line.startsWith('#') || /^\^[0-9a-f]{40}$/.test(line)
        || (/^[0-9a-f]{40} refs\/[^\x00-\x20\x7f]+$/.test(line) && line.slice(41) !== ref));
    } finally { await fd.close(); }
  }

  private async registered(source: string, item: Cleanup, present: boolean) {
    const list = decode(await this.git(source, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0').filter(Boolean);
    const ref = `branch refs/heads/${item.branch}`;
    if (!list[0]?.startsWith(`worktree ${source}\0`)) return false;
    let ours = 0;
    for (const row of list) {
      const [dir, ...info] = row.split('\0');
      if (dir === `worktree ${item.worktree}`) {
        ours++;
        if (info.some((v) => /^(locked|prunable|bare)( |$)/.test(v))) return false;
      } else if (info.includes(ref) || !info.some((v) => v.startsWith('branch refs/heads/'))
        || info.some((v) => /^(locked|prunable|bare)( |$)/.test(v))) return false;
    }
    // Porcelain alone doesn't expose branch reservations (bisect, rebase --update-refs).
    // Refuse any such operation, even in a different, still-attached checkout. Inspect
    // Git's administrative records only, never run commands in another user's worktree.
    const common = path.join(source, '.git'), linked = path.join(common, 'worktrees');
    const admins = [common];
    if (await exists(linked)) {
      if (await realpath(linked) !== linked) return false;
      for (const name of await readdir(linked)) admins.push(path.join(linked, name));
    }
    for (const admin of admins) {
      if (await realpath(admin) !== admin ||
        (await readdir(admin)).some((n) => /^(?:BISECT_|rebase-|sequencer$)/.test(n))) return false;
    }
    return ours === Number(present);
  }

  private async plainMetadata(mask: number, ...targets: string[]) {
    if (!Number.isInteger(mask) || mask < 0 || mask > 0o777) return false;
    try {
      return (await this.probe(this.dataDir, mask, targets)).toString() === 'metadata-clear\n';
    } catch { return false; }
  }

  async cleanup(raw: Cleanup, current: () => Promise<boolean>): Promise<'removed' | 'unowned' | 'retry'> {
    const item = cleanupSchema.parse(raw);
    if (!await current()) return 'retry';
    const file = this.ownerFile(item.creator);
    const saved = readPrivate(file, 8192);
    if (!saved) return 'unowned';
    const owner: Owner = JSON.parse(saved);
    const c = await this.context(item);
    const { source, worktree: wt } = c;
    const ref = `refs/heads/${item.branch}`, refLog = path.join(source, '.git/logs', ref);
    if (owner.creator !== item.creator || owner.route !== item.route || owner.worktree !== wt || owner.rootSha !== item.rootSha
      || path.dirname(owner.admin) !== path.join(source, '.git/worktrees') || owner.commonId !== await directoryId(path.join(source, '.git'))
      || (owner.closing && (owner.closing.pull !== item.pull || owner.closing.head !== item.head))) return 'unowned';
    if (owner.closing?.phase === 'done') return 'removed';
    const phase = (phase: NonNullable<Owner['closing']>['phase']) => {
      owner.closing = { pull: item.pull, head: item.head, phase };
      writePrivate(file, JSON.stringify(owner));
    };
    const localBranch = async () => decode(await this.git(source,
      ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', ref])).trimEnd();
    const originalBranch = async () => await localBranch() === `${ref} ${item.rootSha}`
      && hash(await readFile(refLog)) === owner.branchLog && await this.looseOnly(source, ref);
    const refFile = path.join(source, '.git', ref);
    const refMetadata = [`ref:${refFile}`, `log:${refLog}`, `parent:${refFile}`, `parent:${refLog}`, `receipt:${file}`];
    if (await exists(wt)) {
      const admin = owner.admin;
      const identity = async () => await directoryId(wt) === owner.treeId && await this.adminDir(source, wt) === admin
        && await directoryId(admin) === owner.adminId && readPrivate(path.join(admin, 'devbot-creator'), 64) === item.creator
        && await originalBranch() && await this.registered(source, item, true);
      if (!await identity()) return 'retry';
      // Fetch the PR ref, not a potentially deleted or repurposed bot branch. No dependency on a merge commit.
      const fetchRef = `refs/devbot/cleanup/${item.creator}`;
      const cached = decode(await this.git(source, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', fetchRef]));
      if (!cached) {
        // Never overwrite existing shared refs or their orphaned reflogs. The
        // retry cache is pinned by SHA and the gateway re-verifies the live PR.
        if (await exists(path.join(source, '.git', fetchRef)) || await exists(path.join(source, '.git/logs', fetchRef))) return 'retry';
        await this.fetchRef(c, item.repo, `refs/pull/${item.pull}/head:${fetchRef}`);
      } else if (cached !== `${fetchRef} ${item.head} \n`) return 'retry';
      if (decode(await this.git(source, ['rev-parse', '--verify', `${fetchRef}^{commit}`])).trim() !== item.head) return 'retry';
      await this.git(source, ['merge-base', '--is-ancestor', item.rootSha, item.head]);
      const published = this.records(await this.git(source, ['ls-tree', '-rz', item.head]));
      const root = this.records(await this.git(source, ['ls-tree', '-rz', item.rootSha]));
      const stamp = `devbot-close:${item.creator}`;
      const inspect = async () => {
        if (!await identity()) return null;
        // Operations, locks, extra per-worktree refs/logs or files may contain local-only data.
        const allowed = ['HEAD', 'index', 'commondir', 'gitdir', 'refs', 'logs', 'devbot-creator', 'ORIG_HEAD'];
        if ((await readdir(admin)).some((n) => !allowed.includes(n))
          || (await exists(path.join(admin, 'refs')) && (await readdir(path.join(admin, 'refs'))).length)
          || (await readdir(path.join(admin, 'logs'))).join() !== 'HEAD'
          || await readFile(path.join(admin, 'commondir'), 'utf8') !== '../..\n') return null;
        if (await exists(path.join(admin, 'ORIG_HEAD'))
          && (await readFile(path.join(admin, 'ORIG_HEAD'), 'utf8')).trim() !== item.rootSha) return null;
        const head = await readFile(path.join(admin, 'HEAD'), 'utf8');
        const log = await readFile(path.join(admin, 'logs/HEAD'));
        const detached = head === `${item.head}\n` && !!owner.closing;
        if (detached) {
          const start = log.lastIndexOf(10, log.length - 2) + 1;
          if (hash(log.subarray(0, start)) !== owner.headLog || !log.subarray(start).toString().startsWith(`${item.rootSha} ${item.head} `)
            || !log.toString().endsWith(`\t${stamp}\n`)) return null;
        } else if (head !== `ref: ${ref}\n` || hash(log) !== owner.headLog) return null;
        if ((await this.git(wt, ['ls-files', '--resolve-undo', '-z'])).length
          || fields(await this.git(wt, ['ls-files', '-v', '-z'])).some((n) => !n.startsWith('H '))) return null;
        const index = this.records(await this.git(wt, ['ls-files', '--stage', '-z']));
        const same = (tree: Tree) => tree.size === index.size &&
          [...tree].every(([p, e]) => index.get(p)?.oid === e.oid && index.get(p)?.mode === e.mode);
        const aligned = same(published);
        if (!(same(root) || (aligned && owner.closing)) || !await this.exactFiles(wt, published)
          || !await this.plainMetadata(owner.mask, `tree:${wt}`, `admin:${admin}`, `parent:${admin}`, ...refMetadata)) return null;
        return { aligned, detached };
      };
      if (!await current()) return 'retry';
      const before = await inspect();
      if (!before) return 'retry';
      if (!owner.closing) phase('aligning');
      // No checkout, reset, clean or force. Two-tree index-only merge rejects conflicting staged
      // work. Detach HEAD by compare-and-swap; the original local branch stays pinned to its creation SHA.
      if (!before.aligned) await this.git(wt, ['read-tree', '-i', '-m', item.rootSha, item.head]);
      if (!await identity()) return 'retry';
      if (!before.detached) await this.git(wt, ['update-ref', '--no-deref', '-m', stamp, 'HEAD', item.head, item.rootSha]);
      if (!await current()
        || (await this.git(wt, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all', '--ignore-submodules=none'])).length) return 'retry';
      const final = await inspect();
      if (!final?.aligned || !final.detached) return 'retry';
      phase('removing');
      await this.git(source, ['worktree', 'remove', '--', wt]);
    }
    if (owner.closing?.phase !== 'removing' || await exists(wt) || await exists(owner.admin)
      || !await this.registered(source, item, false)) return 'retry';
    if (await localBranch()) {
      if (!await current()
        || !await this.plainMetadata(owner.mask, ...refMetadata)
        || !await this.registered(source, item, false) || !await originalBranch()) return 'retry';
      // Guard concurrent ref moves even for an unmerged PR. Never follow symbolic refs or delete a remote ref.
      await this.git(source, ['update-ref', '--no-deref', '-d', ref, item.rootSha]);
    }
    phase('done');
    return 'removed';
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
}
