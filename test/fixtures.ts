import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Change } from '../src/common.ts';
import { parseGatewayToml } from '../src/gateway/config.ts';
import type { CommentOptions, DevelopmentResult, GitHub, IssueClosure, IssueStatus, IssueStatusResult, OpenIssueClosure, ProjectStatus, ProjectStatusResult, Pull } from '../src/gateway/github.ts';
import type { Repository } from '../src/gateway/config.ts';

export const rootSha = 'a'.repeat(40);
export const stageSha = 'b'.repeat(40);
export const workerSecret = randomBytes(32).toString('base64url');
export const scope = { gateway: 'https://gateway.example.org', instance: 'openchamber' };
export const configToml = `
appId = 42
botLogin = "my-devbot[bot]"
[instances.openchamber]
id = "openchamber"
token = "${workerSecret}"
model = "test/model"
agent = "devbot-builder"
[repo.Orion.Rocket]
remote = "ORION/ROCKET"
local = "/lan/rocket"
instance = "openchamber"
id = 45
installation = 123
label = "devbot"
`;
export const config = parseGatewayToml(configToml);
export const repo = config.repositories[0];
export const initialChanges: Change[] = [{ path: 'src/main.ts', contents: Buffer.from('export const number = 1;\n').toString('base64') }];
export const revisionChanges: Change[] = [{ path: 'src/main.ts', contents: Buffer.from('export const number = 2;\n').toString('base64') }];
export const temp = (name: string, t: { after(fn: () => void): unknown }) => {
  const root = path.resolve('.test-tmp');
  mkdirSync(root, { recursive: true });
  const tmp = mkdtempSync(path.join(root, `${name}-`));
  t.after(() => rmSync(tmp, { force: true, recursive: true }));
  return tmp;
};

export class FakeGitHub implements GitHub {
  refs = new Map<string, string>([['main', rootSha]]);
  comparisons = new Map<string, boolean>();
  issues = new Map<number, boolean>([[7, true], [8, true], [9, true]]);
  issueTransitions = new Map<number, { at: number; open: boolean; actor: string | null; closer: { repoId: number; pull: number } | null }[]>();
  notCompleted = new Set<number>();
  pullMap = new Map<number, Pull>();
  private pullObservations = new Map<number, { open: boolean; updatedAt: number }>();
  developmentLinks = new Set<string>();
  comments = new Map<string, string>();
  commits = new Map<string, { expected: string; message: string; changes: Change[] }>();
  writes: string[] = [];
  ambiguousCommit = false;
  ambiguousPull = false;
  closeError = false;
  commentError = false;
  pullTitles = new Map<number, string>();
  statuses: [string, number, IssueStatus][] = [];
  projectStatuses: [string, number, ProjectStatus][] = [];
  async permission(_repo: Repository, actor: string) {
    return { write: actor === 'maintainer' || actor === 'writer', maintain: actor === 'maintainer' };
  }
  async issue(_repo: Repository, number: number) {
    const open = this.issues.get(number);
    return open === undefined ? null : { open, labels: ['devbot'] };
  }
  transitionIssue(issue: number, open: boolean, at = Date.now(), actor: string | null = null, closer: { repoId: number; pull: number } | null = null) {
    this.issues.set(issue, open);
    const history = this.issueTransitions.get(issue) ?? [];
    this.issueTransitions.set(issue, [...history, { open, at, actor, closer }]);
  }
  async issueClosure(_repo: Repository, issue: number): Promise<IssueClosure> {
    if (!this.issues.has(issue)) throw new Error('issue not found');
    const history = this.issueTransitions.get(issue) ?? [];
    const lastTransition = history.at(-1)?.at ?? null;
    const last = history.at(-1);
    return this.issues.get(issue) ? { open: true, updatedAt: lastTransition ?? 0, lastTransition, history: JSON.stringify(history),
      reason: last?.open ? 'reopened' : null }
      : { open: false, completed: !this.notCompleted.has(issue), event: {
        at: last?.at ?? 0, previousHistory: JSON.stringify(history.slice(0, -1)), actor: last?.actor ?? null, closer: last?.closer ?? null,
      } };
  }
  async defaultBranch() { return 'main'; }
  async ref(_repo: Repository, branch: string) { return this.refs.get(branch) ?? null; }
  async isAncestor(_repo: Repository, base: string, tip: string) { return this.comparisons.get(`${base}...${tip}`) === true; }
  async createRef(_repo: Repository, branch: string, base: string) {
    if (this.refs.has(branch)) throw Error('already exists');
    this.refs.set(branch, base);
    this.writes.push('create-ref');
  }
  async createCommit(_repo: Repository, branch: string, expected: string, message: string, changes: Change[]) {
    if (this.refs.get(branch) !== expected) throw Error('CAS mismatch');
    const next = String(this.commits.size + 1).padStart(40, '0');
    this.commits.set(next, { expected, message, changes });
    this.refs.set(branch, next);
    for (const pull of this.pullMap.values()) if (pull.branch === branch) pull.head = next;
    this.writes.push('commit');
    if (this.ambiguousCommit) { this.ambiguousCommit = false; throw Error('connection lost after commit'); }
  }
  async verifyCommit(_repo: Repository, commit: string, expected: string, message: string, changes: Change[]): Promise<{ tree: string | null } | null> {
    return JSON.stringify(this.commits.get(commit)) === JSON.stringify({ expected, message, changes }) ? { tree: null } : null;
  }
  async commitTree(_repo: Repository, commit: string): Promise<string | null> {
    return this.commits.has(commit) ? stageSha : null;
  }
  async pulls(_repo: Repository, branch: string) { return [...this.pullMap.values()].filter((p) => p.branch === branch).map((p) => ({ ...p })); }
  async pull(_repo: Repository, number: number): Promise<Pull | null> {
    const p = this.pullMap.get(number);
    if (!p) return null;
    const prior = this.pullObservations.get(number);
    const updatedAt = p.updatedAt ?? (prior ? prior.updatedAt + Number(p.open !== prior.open) : 1);
    this.pullObservations.set(number, { open: p.open, updatedAt });
    return { ...(p.merged ? { mergedAt: 1 } : {}), ...p, updatedAt, closedAt: p.open ? undefined : p.closedAt ?? updatedAt };
  }
  async createPull(r: Repository, branch: string, base: string, title: string, body: string) {
    const number = 100 + this.pullMap.size;
    this.pullTitles.set(number, title);
    this.pullMap.set(number, { number, open: true, merged: false, branch, base,
      headRepo: r.name, baseRepo: r.name, headRepoId: r.id, baseRepoId: r.id,
      head: this.refs.get(branch)!, body, author: config.botLogin });
    this.writes.push('create-pull');
    if (this.ambiguousPull) { this.ambiguousPull = false; throw Error('connection lost after PR create'); }
  }
  async ensureDevelopmentLink(repo: Repository, issue: number, pull: Pull, current: () => boolean): Promise<DevelopmentResult> {
    const key = `${repo.name}#${issue}:${pull.number}`;
    if (this.developmentLinks.has(key)) return 'linked';
    if (!current()) return 'superseded';
    if (!pull.open) return 'closed-unlinked';
    this.developmentLinks.add(key);
    return 'linked';
  }
  async comment(_repo: Repository, issue: number, marker: string, body: string, _since: number, options: CommentOptions) {
    if (!options.current()) return;
    if (this.commentError) throw Error('GitHub comment unavailable');
    if (this.comments.has(marker)) return;
    if (options.legacy?.markers.some((old) => {
      const previous = this.comments.get(old);
      return previous === `Devbot opened a pull request: ${options.legacy!.url}`
        || previous === `Devbot updated the existing pull request: ${options.legacy!.url}`;
    })) return;
    this.comments.set(marker, body);
    this.writes.push(body.includes('https://github.com/') ? `link-${issue}` : `notice-${issue}`);
  }
  async closeIssue(_repo: Repository, issue: number, _snapshot: OpenIssueClosure, current: () => boolean, recordAttempt: () => boolean) {
    if (!current() || !recordAttempt()) return false;
    if (this.closeError) throw Error('GitHub close unavailable');
    this.transitionIssue(issue, false, Date.now(), config.botLogin);
    this.writes.push(`close-${issue}`);
    return true;
  }
  async setIssueStatus(repo: Repository, issue: number, status: IssueStatus, current: () => boolean): Promise<IssueStatusResult> {
    if (!current()) return 'superseded';
    if (this.issues.get(issue) !== true) return 'closed';
    this.statuses.push([repo.name, issue, status]);
    return 'applied';
  }
  async setProjectStatus(repo: Repository, issue: number, status: ProjectStatus, current: () => boolean): Promise<ProjectStatusResult> {
    if (!current()) return 'superseded';
    if (this.issues.get(issue) !== (status !== 'done') || (status === 'done' && this.notCompleted.has(issue))) return 'issue-state-mismatch';
    this.projectStatuses.push([repo.name, issue, status]);
    return 'applied';
  }
}
