import { createHash, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { KeyObject } from 'node:crypto';
import type { Change } from '../common.ts';
import { baseBranch, positiveId, sha } from '../common.ts';
import type { Repository } from './config.ts';

export type Pull = {
  number: number; open: boolean; merged: boolean; branch: string; base: string;
  headRepo: string; baseRepo: string; headRepoId: number | null; baseRepoId: number | null;
  head: string; body: string; author: string;
};

const issueStatuses = {
  todo: { name: 'Todo', category: 'planned' },
  inProgress: { name: 'In progress', category: 'started' },
  inReview: { name: 'In review', category: 'started' },
} as const;
export type IssueStatus = keyof typeof issueStatuses;
export type ProjectStatus = IssueStatus | 'done';
const projectOptions: Record<ProjectStatus, string> = { todo: 'Ready', inProgress: 'In progress', inReview: 'In review', done: 'Done' };
export type IssueStatusResult = 'applied' | 'superseded' | 'closed' | 'preview-unavailable';
export type ProjectStatusResult = 'applied' | 'superseded' | 'issue-state-mismatch' | 'no-visible-items';
type IssueResponse = { number: number; state: string; pull_request?: unknown; status?: {
  id?: number; name?: string; category?: string;
} | null };

export interface GitHub {
  permission(repo: Repository, actor: string): Promise<{ write: boolean; maintain: boolean }>;
  issue(repo: Repository, issue: number): Promise<{ open: boolean; labels: string[] } | null>;
  defaultBranch(repo: Repository): Promise<string>;
  ref(repo: Repository, branch: string): Promise<string | null>;
  isAncestor(repo: Repository, base: string, tip: string): Promise<boolean>;
  createRef(repo: Repository, branch: string, base: string): Promise<void>;
  createCommit(repo: Repository, branch: string, expected: string, message: string, changes: Change[]): Promise<void>;
  verifyCommit(repo: Repository, commit: string, expected: string, message: string, changes: Change[]): Promise<{ tree: string | null } | null>;
  commitTree(repo: Repository, commit: string): Promise<string | null>;
  pulls(repo: Repository, branch: string): Promise<Pull[]>;
  pull(repo: Repository, number: number): Promise<Pull | null>;
  createPull(repo: Repository, branch: string, base: string, title: string, body: string): Promise<void>;
  ensureDevelopmentLink(repo: Repository, issue: number, pull: Pull, current: () => boolean): Promise<void>;
  comment(repo: Repository, issue: number, marker: string, message: string, since: number): Promise<void>;
  closeIssue(repo: Repository, issue: number): Promise<void>;
  setIssueStatus(repo: Repository, issue: number, status: IssueStatus, current: () => boolean): Promise<IssueStatusResult>;
  setProjectStatus(repo: Repository, issue: number, status: ProjectStatus, current: () => boolean): Promise<ProjectStatusResult>;
}

// Never include the remote response, URLs, request headers or model text in errors/logs.
export class GitHubError extends Error {
  constructor(readonly status: number, readonly retryAfter = 0) { super(`GitHub request failed (${status})`); }
}
export class IssueStatusError extends Error {
  constructor(readonly code: 'issue-unavailable' | 'status-not-applied') { super(code); }
}
export class ProjectStatusError extends Error {
  constructor(code: 'project-token-unavailable' | 'project-items-unavailable' | 'status-field-unavailable' | 'status-option-unavailable'
    | 'project-update-failed', project?: number, cause?: unknown) {
    super(`${code}${positiveId.safeParse(project).success ? ` (project #${project})` : ''}`, { cause });
  }
}

type GraphResult<T> = { data?: T; errors?: { type?: string }[] };
function graphError(result: GraphResult<unknown>) {
  if (result.errors?.some((e) => e?.type === 'RATE_LIMITED')) return new GitHubError(429, 60_000);
  if (result.errors?.some((e) => e?.type === 'FORBIDDEN' || e?.type === 'UNAUTHORIZED')) return new GitHubError(403);
  if (result.errors?.length) return new GitHubError(409);
}
const linkedProjectsQuery = `query($owner:String!,$repo:String!,$issue:Int!,$after:String) {
  repository(owner:$owner,name:$repo) { databaseId issue(number:$issue) { number state stateReason(enableDuplicate:true)
    projectItems(first:50,after:$after,includeArchived:true) { pageInfo { hasNextPage endCursor } nodes {
      id fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } }
      project { id number field(name:"Status") { ... on ProjectV2SingleSelectField { id options { id name } } } }
    } }
  } }
}`;
// Read the actual closing-reference edge (manual or keyword), not a timeline cross-reference.
const linkedIssueFields = `id number repository { databaseId }
  closedByPullRequestsReferences(first:100) { nodes { id } pageInfo { hasNextPage } }`;
type LinkedIssue = { id: string; number: number; repository: { databaseId: number };
  closedByPullRequestsReferences: { nodes: { id: string }[]; pageInfo: { hasNextPage: boolean } } };
type ProjectItem = {
  id: string; fieldValueByName: { optionId?: string } | null;
  project: { id: string; number: number; field: { id?: string; options?: { id: string; name: string }[] } | null };
};
type ProjectPage = { repository?: { databaseId: number; issue?: { number: number; state: string; stateReason: string | null;
  projectItems?: { nodes: (ProjectItem | null)[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } } };

export function appJwt(appId: number, key: KeyObject, now = Date.now()): string {
  const encode = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const seconds = Math.floor(now / 1000);
  const payload = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: seconds - 45, exp: seconds + 480, iss: String(appId) })}`;
  return `${payload}.${sign('RSA-SHA256', Buffer.from(payload), key).toString('base64url')}`;
}

const blobSha = (encoded: string) => {
  const bytes = Buffer.from(encoded, 'base64');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

type PullResponse = {
  number: number; state: string; merged?: boolean; merged_at?: string | null;
  body: string | null; user?: { login?: string };
  head: { ref: string; repo: { id: number; full_name: string } | null; sha: string };
  base: { ref: string; repo: { id: number; full_name: string } | null };
};

function normalizePull(p: PullResponse): Pull {
  if (p.state !== 'open' && p.state !== 'closed') throw new GitHubError(502);
  const dated = typeof p.merged_at === 'string' && Number.isFinite(Date.parse(p.merged_at));
  if ((p.merged !== undefined && typeof p.merged !== 'boolean') || (p.merged_at != null && !dated)
    || (p.merged !== undefined && p.merged_at !== undefined && p.merged !== dated)
    || (p.state === 'closed' && p.merged === undefined && p.merged_at === undefined)) throw new GitHubError(502);
  return {
    number: positiveId.parse(p.number), open: p.state === 'open',
    merged: p.merged ?? dated,
    branch: p.head.ref, base: p.base.ref, headRepo: p.head.repo?.full_name.toLowerCase() ?? '',
    baseRepo: p.base.repo?.full_name.toLowerCase() ?? '', head: sha.parse(p.head.sha),
    headRepoId: p.head.repo ? positiveId.parse(p.head.repo.id) : null,
    baseRepoId: p.base.repo ? positiveId.parse(p.base.repo.id) : null,
    body: p.body ?? '', author: p.user?.login?.toLowerCase() ?? '',
  };
}

export class GitHubApp implements GitHub {
  private tokens = new Map<number, { value: string; expires: number }>();
  private projectTokens = new Map<number, { value: string; expires: number }>();
  constructor(
    readonly appId: number,
    private readonly key: KeyObject,
    private readonly botLogin: string,
    private readonly send: typeof fetch = fetch,
    private readonly readProjectToken = (file: string) => readFileSync(file, 'utf8'),
  ) {}

  private async request<T>(path: string, token: string, method = 'GET', data?: unknown, missing = false): Promise<T> {
    const response = await this.send(`https://api.github.com${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(12_000),
      headers: {
        authorization: `Bearer ${token}`, 'user-agent': 'devbot/0.1',
        accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10',
        ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    }).catch(() => { throw new GitHubError(503); });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (missing && response.status === 404) return null as T;
      const after = Number(response.headers.get('retry-after')) * 1_000;
      const reset = response.headers.get('x-ratelimit-remaining') === '0'
        ? Number(response.headers.get('x-ratelimit-reset')) * 1_000 - Date.now() : 0;
      throw new GitHubError(response.status, Math.min(3_600_000, Math.max(0, after || 0, reset || 0)));
    }
    if (response.status === 204) return null as T;
    return await response.json() as T;
  }

  private async token(repo: Repository, projects = false): Promise<string> {
    if (projects && repo.projectTokenFile) {
      try {
        const value = this.readProjectToken(repo.projectTokenFile).trim();
        if (/^\S+$/.test(value)) return value;
      } catch { /* Only the optional Project operation depends on this file. */ }
      throw new ProjectStatusError('project-token-unavailable');
    }
    const cache = projects ? this.projectTokens : this.tokens;
    const cached = cache.get(repo.id);
    if (cached && cached.expires > Date.now() + 120_000) return cached.value;
    const result = await this.request<{ token: string; expires_at: string }>(
      `/app/installations/${repo.installation}/access_tokens`, appJwt(this.appId, this.key), 'POST',
      { repository_ids: [repo.id], permissions: projects ? { issues: 'read', organization_projects: 'write' }
        : { contents: 'write', issues: 'write', pull_requests: 'write' } },
    );
    const expires = Date.parse(result.expires_at);
    if (typeof result.token !== 'string' || !Number.isFinite(expires)) throw new GitHubError(502);
    cache.set(repo.id, { value: result.token, expires });
    return result.token;
  }

  private async repo<T>(repo: Repository, suffix: string, method?: string, body?: unknown, missing?: boolean): Promise<T> {
    try {
      return await this.request<T>(`/repos/${repo.name}${suffix}`, await this.token(repo), method, body, missing);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 401) this.tokens.delete(repo.id);
      throw error;
    }
  }

  async permission(repo: Repository, actor: string) {
    const p = await this.repo<{ permission: string; role_name?: string } | null>(
      repo, `/collaborators/${encodeURIComponent(actor)}/permission`, 'GET', undefined, true,
    );
    const write = !!p && ['write', 'maintain', 'admin'].includes(p.permission);
    return {
      write,
      maintain: write && !!p && (['maintain', 'admin'].includes(p.permission) || p.role_name === 'maintain'),
    };
  }

  async issue(repo: Repository, issue: number) {
    const i = await this.repo<(IssueResponse & { labels: { name: string }[] }) | null>(
      repo, `/issues/${issue}`, 'GET', undefined, true,
    );
    return i && i.number === issue && !i.pull_request && (i.state === 'open' || i.state === 'closed')
      ? { open: i.state === 'open', labels: i.labels.map((l) => l.name) } : null;
  }

  async defaultBranch(repo: Repository): Promise<string> {
    const identity = await this.repo<{ id: number; full_name: string; default_branch: string }>(repo, '');
    if (identity.id !== repo.id || identity.full_name.toLowerCase() !== repo.name) throw new GitHubError(409);
    return baseBranch.parse(identity.default_branch);
  }

  async ref(repo: Repository, branch: string) {
    const path = branch.split('/').map(encodeURIComponent).join('/');
    const result = await this.repo<{ ref: string; object: { type: string; sha: string } } | null>(
      repo, `/git/ref/heads/${path}`, 'GET', undefined, true,
    );
    if (!result) return null;
    if (result.ref !== `refs/heads/${branch}` || result.object.type !== 'commit') throw new GitHubError(409);
    return sha.parse(result.object.sha);
  }

  async isAncestor(repo: Repository, base: string, tip: string): Promise<boolean> {
    const from = sha.parse(base), to = sha.parse(tip);
    if (from === to) return true;
    const comparison = await this.repo<{
      status: string; base_commit?: { sha: string }; merge_base_commit?: { sha: string };
    } | null>(repo, `/compare/${from}...${to}?per_page=1`, 'GET', undefined, true);
    return comparison?.status === 'ahead' && comparison.base_commit?.sha === from && comparison.merge_base_commit?.sha === from;
  }

  async createRef(repo: Repository, branch: string, base: string): Promise<void> {
    await this.repo(repo, '/git/refs', 'POST', { ref: `refs/heads/${branch}`, sha: base });
  }

  async createCommit(repo: Repository, branch: string, expected: string, message: string, changes: Change[]): Promise<void> {
    const input = {
      branch: { repositoryNameWithOwner: repo.name, branchName: branch },
      expectedHeadOid: expected,
      message: { headline: message },
      fileChanges: {
        additions: changes.flatMap((change) => change.contents !== null ? [change] : []),
        deletions: changes.flatMap((change) => change.contents === null ? [{ path: change.path }] : []),
      },
    };
    try {
      const r = await this.request<{ data?: { createCommitOnBranch?: { commit?: { oid?: string } } }; errors?: { type?: string }[] }>(
        '/graphql', await this.token(repo), 'POST', {
          query: 'mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}',
          variables: { input },
        },
      );
      const error = graphError(r);
      if (error) throw error;
      if (!sha.safeParse(r.data?.createCommitOnBranch?.commit?.oid).success) throw new GitHubError(409);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 401) this.tokens.delete(repo.id);
      throw error;
    }
  }

  async verifyCommit(repo: Repository, commit: string, expected: string, message: string, changes: Change[]) {
    const r = await this.repo<{
      sha: string; commit: { message: string; tree?: { sha?: string } }; parents: { sha: string }[];
      files: { filename: string; status: string; sha: string; previous_filename?: string }[];
    } | null>(repo, `/commits/${commit}?per_page=100`, 'GET', undefined, true);
    if (!r || r.sha !== commit || r.parents.length !== 1 || r.parents[0].sha !== expected || r.commit.message !== message
      || !Array.isArray(r.files) || r.files.length >= 100) return null;
    const found = new Map<string, string | null>();
    for (const file of r.files) {
      if (file.status === 'renamed') {
        if (!file.previous_filename || found.has(file.previous_filename)) return null;
        found.set(file.previous_filename, null);
      }
      if (!['added', 'modified', 'removed', 'renamed', 'copied'].includes(file.status) || found.has(file.filename)) return null;
      found.set(file.filename, file.status === 'removed' ? null : file.sha);
    }
    if (found.size !== changes.length || !changes.every(({ path, contents }) =>
      found.has(path) && found.get(path) === (contents === null ? null : blobSha(contents)))) return null;
    return { tree: sha.safeParse(r.commit.tree?.sha).data ?? null };
  }

  async commitTree(repo: Repository, commit: string) {
    const result = await this.repo<{ sha: string; tree?: { sha?: string } } | null>(
      repo, `/git/commits/${sha.parse(commit)}`, 'GET', undefined, true);
    return result?.sha === commit ? sha.parse(result.tree?.sha) : null;
  }

  async pulls(repo: Repository, branch: string) {
    const query = new URLSearchParams({ state: 'all', head: `${repo.name.split('/')[0]}:${branch}`, per_page: '100' });
    return (await this.repo<PullResponse[]>(repo, `/pulls?${query}`)).map(normalizePull);
  }
  async pull(repo: Repository, number: number) {
    const value = await this.repo<PullResponse | null>(repo, `/pulls/${number}`, 'GET', undefined, true);
    return value ? normalizePull(value) : null;
  }
  async createPull(repo: Repository, branch: string, base: string, title: string, body: string) {
    await this.repo(repo, '/pulls', 'POST', { head: branch, base, title, body, maintainer_can_modify: false });
  }
  async ensureDevelopmentLink(repo: Repository, issue: number, pull: Pull, current: () => boolean) {
    const token = await this.token(repo);
    const graph = async <T>(query: string, variables: object) => {
      const r = await this.request<GraphResult<T>>('/graphql', token, 'POST', { query, variables });
      const error = graphError(r);
      if (error) throw error;
      return r.data;
    };
    const linked = (i: LinkedIssue | undefined, pullId: string) => {
      const edges = i?.closedByPullRequestsReferences;
      if (i?.number !== issue || i.repository?.databaseId !== repo.id || typeof i.id !== 'string' || !i.id
        || !Array.isArray(edges?.nodes) || !edges.nodes.every((n) => typeof n?.id === 'string' && n.id)
        || typeof edges.pageInfo?.hasNextPage !== 'boolean') throw new GitHubError(502);
      if (edges.nodes.some((n) => n.id === pullId)) return true;
      if (edges.pageInfo.hasNextPage) throw new GitHubError(409); // absence not established
      return false;
    };
    try {
      const [owner, name] = repo.name.split('/');
      const data = await graph<{ repository: { databaseId: number; issue: LinkedIssue;
        pullRequest: { id: string; number: number; state: string; headRefOid: string; baseRefName: string } } }>(
        `query($owner:String!,$name:String!,$issue:Int!,$pull:Int!) { repository(owner:$owner,name:$name) { databaseId
          issue(number:$issue) { ${linkedIssueFields} }
          pullRequest(number:$pull) { id number state headRefOid baseRefName }
        } }`, { owner, name, issue, pull: pull.number });
      const r = data?.repository, pr = r?.pullRequest;
      if (r?.databaseId !== repo.id || pr?.number !== pull.number || typeof pr.id !== 'string' || !pr.id
        || pr.state !== 'OPEN' || pr.headRefOid !== pull.head || pr.baseRefName !== pull.base) throw new GitHubError(409);
      if (linked(r.issue, pr.id) || !current()) return;
      const result = await graph<{ addCloseIssueReferences: { issue: LinkedIssue } }>(
        `mutation($input:AddCloseIssueReferencesInput!) { addCloseIssueReferences(input:$input) { issue { ${linkedIssueFields} } } }`,
        { input: { issueId: r.issue.id, pullRequestIds: [pr.id] } });
      const after = result?.addCloseIssueReferences?.issue;
      if (after?.id !== r.issue.id || !linked(after, pr.id)) throw new GitHubError(502);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 401) this.tokens.delete(repo.id);
      throw error;
    }
  }
  async comment(repo: Repository, issue: number, marker: string, message: string, since: number) {
    const route = `/issues/${issue}/comments`;
    const date = new Date(Math.max(0, since - 60_000)).toISOString();
    for (let page = 1; page <= 10; page++) {
      const previous = await this.repo<{ body: string; user?: { login: string } }[]>(
        repo, `${route}?per_page=100&page=${page}&since=${encodeURIComponent(date)}`,
      );
      if (previous.some((c) => c.user?.login.toLowerCase() === this.botLogin && c.body.endsWith(`\n${marker}`))) return;
      if (previous.length < 100) {
        await this.repo(repo, route, 'POST', { body: `${message}\n\n${marker}` });
        return;
      }
    }
    // Do not create duplicates if the prior-write search could not complete.
    throw new GitHubError(409);
  }
  async closeIssue(repo: Repository, issue: number) {
    const result = await this.repo<IssueResponse>(repo, `/issues/${issue}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
    if (result?.number !== issue || result.pull_request || result.state !== 'closed') throw new GitHubError(502);
  }

  async setIssueStatus(repo: Repository, issue: number, status: IssueStatus, current: () => boolean): Promise<IssueStatusResult> {
    const path = `/repos/${repo.name}/issues/${issue}`;
    const desired = issueStatuses[status];
    const matches = (result: IssueResponse) => positiveId.safeParse(result.status?.id).success
      && result.status?.name === desired.name && result.status.category === desired.category;
    const identity = (result: IssueResponse | null): result is IssueResponse => !!result && result.number === issue && !result.pull_request;
    try {
      const token = await this.token(repo);
      if (!current()) return 'superseded';
      const before = await this.request<IssueResponse | null>(path, token, 'GET', undefined, true);
      if (!identity(before)) throw new IssueStatusError('issue-unavailable');
      if (before.state === 'closed') return 'closed';
      if (before.state !== 'open') throw new IssueStatusError('issue-unavailable');
      if (matches(before)) return 'applied';
      if (!current()) return 'superseded';
      // GitHub documents conditional GET, but not an issue PATCH that prevents reopening during a concurrent human close.
      // Use the same token as the fresh read and don't yield between the current-intent check and sending the patch.
      const after = await this.request<IssueResponse>(path, token, 'PATCH', { status: desired.name });
      if (!identity(after)) throw new IssueStatusError('status-not-applied');
      if (after.state === 'closed') return 'closed';
      if (after.state !== 'open') throw new IssueStatusError('status-not-applied');
      if (after.status == null) return 'preview-unavailable';
      if (!matches(after)) throw new IssueStatusError('status-not-applied');
      return 'applied';
    } catch (error) {
      if (error instanceof GitHubError && error.status === 401) this.tokens.delete(repo.id);
      throw error;
    }
  }

  async setProjectStatus(repo: Repository, issue: number, status: ProjectStatus, current: () => boolean): Promise<ProjectStatusResult> {
    const [owner, name] = repo.name.split('/');
    let token: string;
    try { token = await this.token(repo, true); }
    catch (error) { throw new ProjectStatusError('project-token-unavailable', undefined, error); }
    const graph = async <T>(query: string, variables: object) => {
      try { return await this.request<GraphResult<T>>('/graphql', token, 'POST', { query, variables }); }
      catch (error) {
        if (error instanceof GitHubError && error.status === 401) this.projectTokens.delete(repo.id);
        throw error;
      }
    };
    let after: string | null = null;
    const cursors = new Set<string>();
    let failure: ProjectStatusError | undefined;
    let visible = false;
    while (current()) {
      const page: GraphResult<ProjectPage> = await graph<ProjectPage>(linkedProjectsQuery, { owner, repo: name, issue, after })
        .catch((error: unknown) => { throw new ProjectStatusError('project-items-unavailable', undefined, error); });
      const problem = graphError(page);
      const result = page.data?.repository?.issue;
      if (!result || page.data?.repository?.databaseId !== repo.id || result.number !== issue || !['OPEN', 'CLOSED'].includes(result.state)) {
        throw new ProjectStatusError('project-items-unavailable', undefined, problem);
      }
      if (status === 'done' ? result.state !== 'CLOSED' || result.stateReason !== 'COMPLETED' : result.state !== 'OPEN') {
        return 'issue-state-mismatch';
      }
      const items = result.projectItems;
      if (!Array.isArray(items?.nodes) || typeof items.pageInfo?.hasNextPage !== 'boolean' || problem?.status === 429) {
        throw new ProjectStatusError('project-items-unavailable', undefined, problem);
      }
      // A partial GraphQL result or a denied item must not prevent updates to readable siblings or later pages.
      if (problem) failure ??= new ProjectStatusError('project-items-unavailable', undefined, problem);
      for (const item of items.nodes) {
        if (!current()) return 'superseded';
        const project = item?.project;
        if (!item?.id || !project?.id) { failure ??= new ProjectStatusError('project-items-unavailable'); continue; }
        visible = true;
        const field = project.field;
        if (!field?.id || !Array.isArray(field.options)) {
          failure ??= new ProjectStatusError('status-field-unavailable', project.number);
          continue;
        }
        const option = field.options.find((o) => o?.name === projectOptions[status]);
        if (!option?.id) { failure ??= new ProjectStatusError('status-option-unavailable', project.number); continue; }
        if (item.fieldValueByName?.optionId === option.id) continue;
        try {
          const update = await graph<{ updateProjectV2ItemFieldValue?: { projectV2Item?: { id?: string } } }>(
            `mutation($input:UpdateProjectV2ItemFieldValueInput!) { updateProjectV2ItemFieldValue(input:$input) { projectV2Item { id } } }`,
            { input: { projectId: project.id, itemId: item.id, fieldId: field.id, value: { singleSelectOptionId: option.id } } },
          );
          const error = graphError(update);
          if (error) throw error;
          if (update.data?.updateProjectV2ItemFieldValue?.projectV2Item?.id !== item.id) throw new GitHubError(502);
        } catch (error) {
          const failed = new ProjectStatusError('project-update-failed', project.number, error);
          if (error instanceof GitHubError && (error.retryAfter || error.status === 429 || error.status === 401)) throw failed;
          failure ??= failed;
        }
      }
      if (!items.pageInfo.hasNextPage) break;
      after = items.pageInfo.endCursor;
      if (!after || cursors.has(after)) throw new ProjectStatusError('project-items-unavailable');
      cursors.add(after);
    }
    if (!current()) return 'superseded';
    if (failure) throw failure;
    return visible ? 'applied' : 'no-visible-items';
  }
}
