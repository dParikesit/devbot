import { z } from 'zod';
import { baseBranch, login, positiveId, repoName } from '../common.ts';

export const repositorySchema = z.strictObject({
  name: repoName,
  id: positiveId,
  installation: positiveId,
  label: z.string().trim().min(1).max(50),
  baseBranch: baseBranch.optional(),
  actors: z.array(login.transform((v) => v.toLowerCase())).min(1).max(100).optional(),
});
export type Repository = z.infer<typeof repositorySchema>;

export const gatewayConfigSchema = z.strictObject({
  appId: positiveId,
  botLogin: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\[bot\]$/).transform((v) => v.toLowerCase()),
  repositories: z.array(repositorySchema).min(1).max(50)
    .refine((items) => new Set(items.map((x) => x.name)).size === items.length
      && new Set(items.map((x) => x.id)).size === items.length),
});
export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;
