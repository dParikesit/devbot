import { readFileSync } from 'node:fs';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { approvalOperators } from '../approval.ts';
import { baseBranch, login, nonce, positiveId, repoName } from '../common.ts';
import { digest, instanceId, instanceToken, mappingFields, runtimeFields, workerSnapshot } from '../control.ts';
import type { WorkerSnapshot } from '../control.ts';

const concurrentTurns = z.number().int().positive();
const repoFields = {
  id: positiveId,
  installation: positiveId,
  label: z.string().trim().min(1).max(50),
  baseBranch: baseBranch.optional(),
  actors: z.array(login.transform((v) => v.toLowerCase())).min(1).max(100).optional(),
  projectTokenFile: z.string().regex(/^\/run\/secrets\/project_[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/).optional(),
  maxConcurrentTurns: concurrentTurns.default(5),
  githubApprovals: z.boolean().optional(),
  approvalOperatorIds: approvalOperators.optional(),
  approvalEpoch: nonce.optional(),
};
const repoTable = z.strictObject({
  remote: repoName, instance: instanceId, ...repoFields, ...mappingFields,
}).refine((entry) => entry.githubApprovals !== true || !!entry.approvalOperatorIds);
const instanceTable = z.strictObject({
  id: instanceId.optional(), token: instanceToken.optional(),
  tokenFile: z.string().regex(/^\/run\/secrets\/instance_[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/).optional(),
  maxConcurrentTurns: concurrentTurns.optional(),
  githubApprovals: z.boolean().optional(),
  ...runtimeFields,
}).refine((v) => (v.token === undefined) !== (v.tokenFile === undefined));
const app = z.strictObject({
  appId: positiveId,
  botLogin: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\[bot\]$/).transform((v) => v.toLowerCase()),
  instances: z.record(instanceId, instanceTable),
  repo: z.record(z.string(), z.record(z.string(), repoTable)),
});
export type Repository = z.infer<z.ZodObject<typeof repoFields>> & { name: string; instance: string; route: string };
type GatewayInstance = { token: string; snapshot: WorkerSnapshot; maxConcurrentTurns?: number; githubApprovals?: boolean };
export type GatewayConfig = Pick<z.infer<typeof app>, 'appId' | 'botLogin'> & {
  instances: ReadonlyMap<string, GatewayInstance>;
  repositories: readonly Repository[];
};

export function parseGatewayToml(raw: string, readToken = (file: string) => readFileSync(file, 'utf8')): GatewayConfig {
  try {
    if (Buffer.byteLength(raw) > 256 * 1024) throw new Error();
    const config = app.parse(parse(raw));
    const instances = new Map<string, GatewayInstance>();
    const tokens = new Set<string>();
    for (const [name, { id, token, tokenFile, maxConcurrentTurns, githubApprovals, ...runtime }] of Object.entries(config.instances)) {
      if ((id !== undefined && id !== name) || instances.size >= 50) throw new Error();
      const secret = token ?? instanceToken.parse(readToken(tokenFile!).trim());
      if (tokens.has(secret)) throw new Error();
      tokens.add(secret);
      instances.set(name, {
        token: secret, maxConcurrentTurns, ...(githubApprovals === undefined ? {} : { githubApprovals }),
        snapshot: { version: 2, instance: name, revision: '', ...runtime, repositories: [] },
      });
    }
    const repositories: Repository[] = [];
    const names = new Set<string>();
    const ids = new Set<number>();
    for (const [owner, entries] of Object.entries(config.repo)) {
      for (const [repo, entry] of Object.entries(entries)) {
        const name = repoName.parse(`${owner}/${repo}`);
        const { remote, instance, id, installation, label, baseBranch, actors, projectTokenFile, maxConcurrentTurns,
          githubApprovals, approvalOperatorIds, approvalEpoch, ...mapping } = entry;
        const target = instances.get(instance);
        if (!target || name !== remote || names.has(name) || ids.has(id) || names.size >= 50) throw new Error();
        names.add(name);
        ids.add(id);
        const { model, agent, turnMinutes } = target.snapshot;
        // The retired setting was always this constant. Keep it solely in the v1 route hash to preserve persisted bindings.
        const route = digest([1, config.appId, config.botLogin, name, id, installation, instance,
          { ...mapping, validator: 'node' }, model, agent, turnMinutes]);
        target.snapshot.repositories.push({ name, route, ...mapping });
        repositories.push({ name, id, installation, label, baseBranch, actors, projectTokenFile, maxConcurrentTurns, instance, route,
          ...(githubApprovals === undefined ? {} : { githubApprovals }),
          ...(approvalOperatorIds === undefined ? {} : { approvalOperatorIds }), ...(approvalEpoch === undefined ? {} : { approvalEpoch }) });
      }
    }
    if (!instances.size || !repositories.length) throw new Error();
    for (const instance of instances.values()) {
      const snapshot = instance.snapshot;
      snapshot.repositories.sort((a, b) => a.name.localeCompare(b.name));
      snapshot.revision = digest(snapshot);
      instance.snapshot = workerSnapshot.parse(snapshot);
    }
    return { appId: config.appId, botLogin: config.botLogin, instances, repositories };
  } catch {
    // Parser and file errors can contain source lines, tokens and paths.
    throw new Error('invalid gateway TOML or instance token file');
  }
}
