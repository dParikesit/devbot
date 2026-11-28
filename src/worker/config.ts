import path from 'node:path';
import { z } from 'zod';
import { repoName } from '../common.ts';

const absolute = z.string().min(2).max(1_024).refine((v) => path.isAbsolute(v) && !/[\x00-\x1f\x7f]/.test(v));
const mappedRepo = z.strictObject({
  directory: absolute,
  worktrees: absolute,
  sshIdentity: absolute.optional(),
  validator: z.tuple([absolute], z.string().max(1_024).refine((v) => !v.includes('\x00'))),
});
export type MappedRepo = z.infer<typeof mappedRepo>;
export const workerConfigSchema = z.strictObject({
  gateway: z.url({ protocol: /^https$/ }).refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
  }).transform((v) => new URL(v).origin),
  workerToken: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/),
  model: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.:/-]+$/).max(200),
  agent: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  pollSeconds: z.number().int().min(3).max(60).default(5),
  turnMinutes: z.number().int().min(3).max(120).default(45),
  repositories: z.record(z.string(), mappedRepo).superRefine((repos, ctx) => {
    const names = Object.keys(repos);
    if (names.length < 1 || names.length > 50 || names.some((name) => {
      const r = repoName.safeParse(name);
      return !r.success || r.data !== name;
    })) ctx.addIssue({ code: 'custom', message: 'use canonical lowercase owner/repo keys' });
  }),
});
export type WorkerConfig = z.infer<typeof workerConfigSchema>;
