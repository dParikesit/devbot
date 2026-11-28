import { z } from 'zod';
import { cleanupProtocol, cleanupSchema, jobSchema } from './common.ts';

// Request and echo this header on authenticated config and negotiated calls.
// Config keeps the same snapshot schema. Old gateways route on the exact URL,
// so the query also fences off a rollback between config and next/report.
export const turnProtocolHeader = 'x-devbot-turns';
export const turnProtocol = '1';
export const turnNext = `next?turns=${turnProtocol}`;
export const turnReport = `report?turns=${turnProtocol}`;
export const maxTurnInventory = 50; // Existing global task intake cap.
export const maxTurnPollBytes = 4096;
const ids = z.array(z.uuid()).max(maxTurnInventory);

export const turnPollSchema = z.strictObject({
  owned: ids.refine((owned) => new Set(owned).size === owned.length),
  cleanup: z.literal(cleanupProtocol),
});

// Return exactly one entry per requested ID scoped to the authenticated
// instance. Only a running entry permits progress. Complete is a durable
// receipt for a committed terminal report on this ID, never a synonym for
// missing, re-routed, or stopped externally.
const reservation = z.discriminatedUnion('status', [
  z.strictObject({ id: z.uuid(), status: z.literal('running'), dispatchRecorded: z.boolean() }),
  z.strictObject({ id: z.uuid(), status: z.enum(['paused', 'stale', 'complete']) }),
]);
export const turnOffersSchema = z.strictObject({
  turns: z.array(reservation).max(maxTurnInventory),
  // First replay an owned running reservation missing from `owned`, by its
  // original ID, before admitting more work. Running jobs are never leased.
  job: jobSchema.safeExtend({ dispatchRecorded: z.boolean() }).nullable(),
  // Cleanup eligibility is independent of job admission and excludes a
  // turn's own issue. Cleanup reports retain the existing v5 checks.
  cleanup: cleanupSchema.nullable(),
});
export type TurnOffers = z.infer<typeof turnOffersSchema>;

// Dispatch accepted is single-use. For terminal reports accepted means
// committed; paused/stale cannot discharge the LAN journal.
export const turnReportStatus = z.strictObject({ status: z.enum(['accepted', 'paused', 'stale']) });
