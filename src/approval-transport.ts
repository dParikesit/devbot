import { z } from 'zod';
import { approvalAnswerSchema, approvalOfferSchema } from './approval.ts';
import { nonce, positiveId, repoName } from './common.ts';
import { revision } from './control.ts';

export const approvalPath = '/worker/v1/approvals';
export const approvalProtocolHeader = 'x-devbot-approvals';
export const approvalProtocol = '1';
export const approvalOfferTtl = 5 * 60_000;
export const approvalClaimTtl = 10_000;

// Optional POST, separate from the turn protocol. Use normal instance bearer,
// x-devbot-instance and current x-devbot-config; echo x-devbot-approvals on success.
// Check registers the exact offer idempotently. While current and unexpired it
// may atomically claim a staged, verified decision exactly once; echo checkId
// and cap the lease at min(claimBy, offer.expiresAt, gatewayNow + approvalClaimTtl).
// Never replay a claim. A lost claim response leaves native input to OpenChamber.
// Cancellation is terminal/idempotent, even if the offer was never registered.
// An exact receipt for a previously issued claim is idempotent after expiry or
// revocation. It records the result without reviving a reference or running a turn.
// Persist a separate policy generation; rotate/invalidate on disable/re-enable,
// route/authorization change, or explicit revoke. A policy hash can repeat.
export const approvalOutcome = z.enum(['answered', 'not-pending', 'refused', 'uncertain']);
export const approvalCheck = z.strictObject({
  kind: z.literal('check'), offer: approvalOfferSchema, checkId: nonce, claimBy: positiveId,
});
export const approvalRequest = z.discriminatedUnion('kind', [
  approvalCheck,
  z.strictObject({ kind: z.literal('cancel'), offer: approvalOfferSchema }),
  z.strictObject({ kind: z.literal('receipt'), offer: approvalOfferSchema, checkId: nonce, outcome: approvalOutcome }),
]);
export type ApprovalRequest = z.infer<typeof approvalRequest>;
export const approvalCheckReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('waiting') }),
  z.strictObject({ status: z.literal('closed') }),
  z.strictObject({ status: z.literal('claimed'), checkId: nonce, claimExpiresAt: positiveId, answer: approvalAnswerSchema }),
]);
export const approvalAcknowledgment = z.strictObject({ status: z.literal('recorded') });
export const approvalPolicyRequest = z.strictObject({ kind: z.literal('policies') });
export const approvalPolicyPins = z.strictObject({
  repositories: z.array(z.strictObject({ repo: repoName, route: revision, policyRevision: revision, policyGeneration: nonce })).max(50),
});
