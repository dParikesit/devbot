import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { repoName } from './common.ts';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item: unknown) =>
  item !== null && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item)).digest('hex');
export const revision = z.string().regex(/^[0-9a-f]{64}$/);
export const instanceId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
// Require the canonical base64url encoding of 32 random bytes. Reject obvious low-entropy inputs;
// format checks cannot prove randomness. Generate with a CSPRNG, not a password.
function hasSequence(values: Iterable<number>) {
  let previous: number | undefined;
  let step = 0;
  let run = 0;
  for (const value of values) {
    const delta = previous === undefined ? 0 : value - previous;
    run = Math.abs(delta) === 1 ? (delta === step ? run + 1 : 1) : 0;
    if (run >= 7) return true;
    previous = value;
    step = delta;
  }
  return false;
}
export const instanceToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine((s) => {
  const bytes = Buffer.from(s, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === s && new Set(bytes).size >= 20
    && !hasSequence(bytes) && !hasSequence([...s].map((c) => c.charCodeAt(0)));
});
const selectionFields = {
  // Keep the provider explicit; OpenChamber Auto can route the prompt to a different agent.
  model: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.:@-]+(?:\/[A-Za-z0-9_.:@-]+)*$/).max(200)
    .refine((s) => s !== 'openchamber/auto' && !s.split('/').some((part) => part === '.' || part === '..')),
  agent: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/).optional(),
};
export const runtimeSelection = z.strictObject(selectionFields);
export type RuntimeSelection = z.infer<typeof runtimeSelection>;
export const selectionOf = ({ model, agent }: RuntimeSelection): RuntimeSelection => ({
  model, ...(agent === undefined ? {} : { agent }),
});
export const sameSelection = (a: RuntimeSelection | undefined, b: RuntimeSelection) => a?.model === b.model && a.agent === b.agent;
export const runtimeFields = {
  ...selectionFields,
  pollSeconds: z.number().int().min(3).max(60).default(5),
  turnMinutes: z.number().int().min(3).max(120).default(45),
};
export const mappingFields = {
  local: z.string().min(2).max(1024).refine((v) => path.posix.isAbsolute(v) && path.posix.normalize(v) === v
    && !v.endsWith('/') && !/[\x00-\x1f\x7f\\]/.test(v)),
  worktreeRoot: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).default('default'),
  sshIdentity: z.enum(['none', 'deploy-key']).default('none'),
  validator: z.literal('node').default('node'),
};
const workerRepo = z.strictObject({ ...mappingFields, name: repoName, route: revision });
export type MappedRepo = z.infer<typeof workerRepo>;
export const workerSnapshot = z.strictObject({
  version: z.literal(1), instance: instanceId, revision, ...runtimeFields,
  repositories: z.array(workerRepo).max(50)
    .refine((repos) => new Set(repos.map((r) => r.name)).size === repos.length
      && new Set(repos.map((r) => r.route)).size === repos.length),
});
export type WorkerSnapshot = z.infer<typeof workerSnapshot>;
