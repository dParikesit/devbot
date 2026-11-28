import { randomBytes } from 'node:crypto';
import type { GuestSessionEventRequest } from '@openchamber/sdk';
import { z } from 'zod';
import { jobSchema, nonce, positiveId, repoName, sessionId } from './common.ts';
import { digest, instanceId, revision } from './control.ts';

export const approvalOperators = z.array(positiveId).min(1).max(100)
  .refine((ids) => new Set(ids).size === ids.length);
export const approvalBotLogin = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\[bot\]$/i)
  .transform((value) => value.toLowerCase());

const routeFields = { repo: repoName, instance: instanceId, route: jobSchema.shape.route };
const gatewayApprovalPolicy = z.strictObject({
  repoEnabled: z.literal(true),
  instanceEnabled: z.literal(true),
  appId: positiveId,
  botLogin: approvalBotLogin,
  ...routeFields,
  repoId: positiveId,
  installation: positiveId,
  operatorIds: approvalOperators,
  generation: nonce,
});
export type ApprovalPolicy = Readonly<Omit<z.infer<typeof gatewayApprovalPolicy>, 'operatorIds'>> & {
  readonly operatorIds: readonly number[];
  readonly revision: string;
};

export function resolveApprovalPolicy(config: unknown): ApprovalPolicy | null {
  const parsed = gatewayApprovalPolicy.safeParse(config);
  if (!parsed.success) return null;
  const { generation, ...fields } = parsed.data;
  const policy = { ...fields, operatorIds: Object.freeze(fields.operatorIds.sort((a, b) => a - b)) };
  return Object.freeze({ ...policy, generation, revision: digest(['github-permission-approval-v1', policy]) });
}

export const approvalRef = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
export const newApprovalRef = () => randomBytes(24).toString('base64url');
export const approvalDecision = z.enum(['allow', 'deny']); // Native SDK values; "allow" means once.

export const approvalBindingSchema = z.strictObject({
  ...routeFields, id: nonce, issue: positiveId, session: sessionId, policyRevision: revision, policyGeneration: nonce,
});
export type ApprovalBinding = z.infer<typeof approvalBindingSchema>;
export const approvalOfferSchema = approvalBindingSchema.extend({ ref: approvalRef, expiresAt: positiveId });
export type ApprovalOffer = z.infer<typeof approvalOfferSchema>;
export const approvalAnswerSchema = approvalOfferSchema.extend({ decision: approvalDecision });

export function approvalMatchesPolicy(binding: ApprovalBinding, policy: ApprovalPolicy) {
  return binding.repo === policy.repo && binding.instance === policy.instance && binding.route === policy.route
    && binding.policyRevision === policy.revision && binding.policyGeneration === policy.generation;
}

export function sameApprovalBinding(expected: ApprovalBinding, current: ApprovalBinding) {
  return expected.id === current.id && expected.repo === current.repo && expected.issue === current.issue
    && expected.session === current.session && expected.instance === current.instance && expected.route === current.route
    && expected.policyRevision === current.policyRevision && expected.policyGeneration === current.policyGeneration;
}

// Pass only an active record. The caller must compare and consume it atomically in durable state.
export function currentApproval(active: ApprovalOffer | null, current: ApprovalBinding, ref: string, now: number) {
  return active !== null && active.ref === ref && positiveId.safeParse(now).success
    && positiveId.safeParse(active.expiresAt).success && now < active.expiresAt
    && sameApprovalBinding(active, current);
}

type LocalApproval = {
  optedIn?: boolean;
  sessionAnswersGranted?: boolean;
  session: string | null;
  worktree: string;
  dispatchedAt: number;
};

// Call only for a parsed, bearer-authenticated SDK callback and an already-bound active turn.
// Keep the returned identifiers on the LAN. The GitHub/worker offer uses a separate random ref.
export function localPermissionRequest({ event }: GuestSessionEventRequest, turn: LocalApproval, now: number) {
  const requestId = event.permission?.requestId;
  if (turn.optedIn !== true || turn.sessionAnswersGranted !== true
    || event.type !== 'permission-asked' || event.question || event.session.parentId !== null
    || event.session.id !== turn.session || event.project.directory !== turn.worktree
    || event.id.length > 256 || !requestId || requestId.length > 256 || requestId !== requestId.trim()
    || !positiveId.safeParse(turn.dispatchedAt).success || !positiveId.safeParse(now).success
    || !positiveId.safeParse(event.at).success || event.at < turn.dispatchedAt || event.at > now) return null;
  return { eventId: event.id, requestId };
}
