/**
 * squareBillingChargeJob.ts -- Square Plan B recurring billing scheduler (2026-09-13)
 *
 * FindA.Sale's own daily cron IS the source of truth for PRO/TEAMS organizer subscription
 * renewals and Hunt Pass shopper subscription renewals, per the architect-approved "Plan B"
 * design (Square Cards API + custom scheduler -- Square's native Subscriptions API requires
 * shippable goods and doesn't fit a pure-SaaS tier; see squareBillingService.ts's header and
 * claude_docs/feature-notes/square-changeover-remaining-work-scoping-2026-09-09.md Section 2).
 * Unlike the Stripe billing this replaces, there is no processor-pushed webhook driving state
 * here -- this job IS the equivalent of Stripe's invoice.payment_succeeded/failed cycle.
 *
 * Three responsibilities, one run:
 *   1. Organizer PRO/TEAMS renewals -- charge Organizer.squareCardId when
 *      billingCurrentPeriodEnd (or a scheduled dunning retry) is due.
 *   2. Hunt Pass renewals -- same shape, User.huntPassSquareCardId / huntPassExpiry.
 *   3. Frozen-tier migration deadline enforcement -- an organizer still on PRO/TEAMS from
 *      the pre-Square-migration era (billingProcessor still null) whose migration grace
 *      window (scripts/migrateFrozenOrganizersToSquareBilling.ts) has expired without them
 *      adding a Square card gets downgraded to SIMPLE here too, same as a real dunning
 *      exhaustion -- one enforcement mechanism, not two.
 *
 * DUNNING (explicit task requirement: never revoke access on the first failed charge) --
 * see squareBillingService.ts's DUNNING_* constants for the exact policy (7-day grace, retry
 * every 2 days). Access is only ever revoked when TWO things are both true: a charge attempt
 * was actually made AND failed, AND the grace deadline has passed. A skipped/never-attempted
 * charge (e.g. this job itself down for a day) never revokes anything on its own.
 */

import cron from 'node-cron';
import { prisma } from '../lib/prisma';
import { cronGuard } from '../utils/cronGuard';
import { createNotification } from '../lib/notificationService';
import { notifyAutoMarkdownsPaused } from '../lib/syncTier'; // 2026-09-29: one-time "auto-markdown cycles paused" notice on downgrade
import {
  SQUARE_TIER_PRICE_CENTS,
  HUNT_PASS_PRICE_CENTS,
  BILLING_INTERVAL_DAYS,
  computeNextRetryAt,
  computeGraceEndsAt,
  chargeStoredCard,
  BillableOrganizerTier,
} from '../services/squareBillingService';
import { claimBillingCharge, completeBillingCharge, failBillingCharge, huntPassPeriodKey, noteUnansweredCharge } from '../services/organizerBillingLedger';
import { addDaysUtc, renewalPeriodKey } from '../utils/billingPeriod';
import { TIER_LIMITS } from '../constants/tierLimits'; // ADR-teams-extra-seat-billing-square-fix-2026-10-10: TEAMS renewal charge must include purchased extra seats
import { reserveRenewalCredit, voidRenewalCredit } from '../services/subscriptionCreditService'; // roadmap #661: referral credit applied to renewals
import { dropUserSockets } from '../lib/dropUserSockets';
import {
  HUNT_PASS_INCLUDED_NOTICE,
  PAID_PASS_STILL_RENEWS,
  RANK_PASS_SELECT,
  hasRankHuntPass,
  rankHuntPassWhere,
  type HuntPassUser,
} from '../lib/huntPass';
import { settleIncludedMembersSignups } from '../services/huntPassSignupSettlement';

// 2026-09-30: periods advance by exact UTC milliseconds (utils/billingPeriod.ts), the same arithmetic the
// subscribe path uses. The old local-time setDate here landed 23 or 25 hours off across a DST change and
// differed by server time zone, so the period end this job wrote could disagree with subscribe's.
const addDays = addDaysUtc;

// ---------------------------------------------------------------------------
// 1. Organizer PRO/TEAMS renewals
// ---------------------------------------------------------------------------

type DueOrganizer = {
  id: string;
  userId: string;
  subscriptionTier: string;
  subscriptionStatus: string | null;
  squareCustomerId: string | null;
  squareCardId: string | null;
  billingCurrentPeriodEnd: Date | null;
  billingDunningFailCount: number;
  billingGraceEndsAt: Date | null;
  businessName: string;
  user: { email: string; name: string | null } | null;
  // ADR-teams-extra-seat-billing-square-fix-2026-10-10: purchased extra seats live on the
  // owned workspace's settings, not on Organizer itself.
  workspace: { settings: { maxMembers: number } | null } | null;
};

async function downgradeOrganizerToSimple(organizerId: string, statusLabel: string): Promise<void> {
  // Deliberately keeps squareCustomerId/squareCardId/billingProcessor intact -- mirrors the
  // existing Stripe convention (syncTier never clears stripeCustomerId on cancel) so a
  // re-upgrade later can reuse the card on file instead of forcing re-entry. Only the
  // active-period/dunning state is cleared. tokenVersion IS incremented here (a real tier
  // change, unlike a routine renewal success) to invalidate any stale tier claim in a live JWT.
  //
  // 2026-09-29 (Patrick D1): read the tier being left first, so a real PRO/TEAMS -> SIMPLE drop
  // sends the one-time "auto-markdown cycles paused" notice after the downgrade succeeds. Nothing
  // about MarkdownCycle rows or discounted prices is touched here (paid automation just pauses).
  let previousTier: string | null = null;
  try {
    const before = await prisma.organizer.findUnique({
      where: { id: organizerId },
      select: { subscriptionTier: true },
    });
    previousTier = before?.subscriptionTier ?? null;
  } catch (lookupErr) {
    console.warn(`[squareBillingChargeJob] could not read previous tier for organizer ${organizerId}:`, lookupErr);
  }

  const organizer = await prisma.organizer.update({
    where: { id: organizerId },
    data: {
      subscriptionTier: 'SIMPLE',
      subscriptionStatus: statusLabel,
      billingCurrentPeriodEnd: null,
      billingDunningFailCount: 0,
      billingNextRetryAt: null,
      billingGraceEndsAt: null,
      billingLastFailureReason: null,
      tokenVersion: { increment: 1 },
    },
    select: { userId: true },
  });
  await dropUserSockets(organizer.userId, 'billing-downgrade'); // 2026-10-23: tokenVersion bumped above

  if (organizer.userId) {
    await prisma.userRoleSubscription.updateMany({
      where: { userId: organizer.userId, role: 'ORGANIZER' },
      data: { subscriptionTier: 'SIMPLE', subscriptionStatus: null, tierLapsedAt: new Date() },
    });
  }

  // Best-effort: notifyAutoMarkdownsPaused swallows all errors and only sends when the organizer
  // has an active MarkdownCycle, so it can never fail this downgrade.
  if (previousTier === 'PRO' || previousTier === 'TEAMS') {
    await notifyAutoMarkdownsPaused(organizerId);
  }
}

async function sendOrganizerBillingNotification(
  org: Pick<DueOrganizer, 'id' | 'userId' | 'businessName' | 'user'>,
  stage: 'first_failure' | 'retry_failure' | 'dunning_exhausted' | 'renewed',
  reason?: string
): Promise<void> {
  if (!org.userId) return;
  let title: string;
  let body: string;
  switch (stage) {
    case 'first_failure':
      title = 'Your FindA.Sale payment could not be processed';
      body = `We tried to charge your card on file for your subscription renewal and it was declined${reason ? ` (${reason})` : ''}. Your account is unaffected for now -- please update your payment method within 7 days to avoid losing access.`;
      break;
    case 'retry_failure':
      title = 'Reminder: update your FindA.Sale payment method';
      body = `We tried again to charge your card on file and it was still declined${reason ? ` (${reason})` : ''}. Please update your payment method soon to avoid losing PRO/TEAMS access.`;
      break;
    case 'dunning_exhausted':
      title = 'Your FindA.Sale subscription has been downgraded';
      body = `We were unable to charge your card on file after several attempts, so your account has been downgraded to SIMPLE tier. Add a new card any time to restore PRO/TEAMS access.`;
      break;
    case 'renewed':
    default:
      return; // Routine successful renewal -- no email needed, matches the old Stripe path's silence on invoice.payment_succeeded.
  }
  await createNotification({
    userId: org.userId,
    type: `square_billing_${stage}`,
    title,
    body,
    link: '/organizer/subscription',
    channel: 'OPERATIONAL',
    sendEmail: true,
  }).catch((err: unknown) => {
    console.error(`[squareBillingChargeJob] Failed to send ${stage} notification for organizer ${org.id}:`, err);
  });
}

async function handleOrganizerChargeFailure(org: DueOrganizer, reason: string): Promise<void> {
  // 2026-09-29: never let a failure overwrite a period that got paid in the meantime (for example
  // the organizer re-subscribed, which moves billingCurrentPeriodEnd forward, while this run was
  // charging). Re-read the period end: if it is no longer the one this run tried to bill, the
  // failure is stale and past_due / dunning / downgrade must not be applied.
  const fresh = await prisma.organizer.findUnique({
    where: { id: org.id },
    select: { billingCurrentPeriodEnd: true },
  });
  const freshEnd = fresh?.billingCurrentPeriodEnd ? new Date(fresh.billingCurrentPeriodEnd).getTime() : null;
  const triedEnd = org.billingCurrentPeriodEnd ? new Date(org.billingCurrentPeriodEnd).getTime() : null;
  if (!fresh || freshEnd !== triedEnd) {
    console.log(`[squareBillingChargeJob] Organizer ${org.id} billing period changed while the failed charge was processed -- ignoring the stale failure`);
    return;
  }

  const now = new Date();
  const graceEndsAt = org.billingGraceEndsAt ?? computeGraceEndsAt(now);

  if (now > graceEndsAt) {
    await downgradeOrganizerToSimple(org.id, 'canceled');
    await sendOrganizerBillingNotification(org, 'dunning_exhausted', reason);
    console.warn(`[squareBillingChargeJob] Organizer ${org.id} dunning grace exhausted -- downgraded to SIMPLE (reason: ${reason})`);
    return;
  }

  const isFirstFailure = org.billingDunningFailCount === 0;
  const newFailCount = org.billingDunningFailCount + 1;
  await prisma.organizer.update({
    where: { id: org.id },
    data: {
      subscriptionStatus: 'past_due',
      billingDunningFailCount: newFailCount,
      billingNextRetryAt: computeNextRetryAt(now),
      billingGraceEndsAt: graceEndsAt,
      billingLastFailureReason: reason,
    },
  });
  if (org.userId) {
    await prisma.userRoleSubscription.updateMany({
      where: { userId: org.userId, role: 'ORGANIZER' },
      data: { subscriptionStatus: 'past_due' },
    });
  }
  await sendOrganizerBillingNotification(org, isFirstFailure ? 'first_failure' : 'retry_failure', reason);
  console.warn(`[squareBillingChargeJob] Organizer ${org.id} charge failed (attempt ${newFailCount}, reason: ${reason}) -- access retained, next retry ${computeNextRetryAt(now).toISOString()}`);
}

export async function processOrganizerBilling(): Promise<void> {
  const now = new Date();

  const dueOrganizers = await prisma.organizer.findMany({
    where: {
      billingProcessor: 'square',
      squareCustomerId: { not: null },
      squareCardId: { not: null },
      billingCurrentPeriodEnd: { lte: now },
      OR: [{ billingNextRetryAt: null }, { billingNextRetryAt: { lte: now } }],
    },
    select: {
      id: true,
      userId: true,
      subscriptionTier: true,
      subscriptionStatus: true,
      squareCustomerId: true,
      squareCardId: true,
      billingCurrentPeriodEnd: true,
      billingDunningFailCount: true,
      billingGraceEndsAt: true,
      businessName: true,
      user: { select: { email: true, name: true } },
      workspace: { select: { settings: { select: { maxMembers: true } } } },
    },
  });

  console.log(`[squareBillingChargeJob] ${dueOrganizers.length} organizer(s) due for a Square billing run`);

  for (const org of dueOrganizers) {
    try {
      // Voluntary cancel (cancelSquareBillingSubscription set this) -- don't charge, just
      // let the already-paid-for period lapse into a real downgrade now that it's over.
      if (org.subscriptionStatus === 'scheduled_for_cancellation') {
        // Hacker-pass fix (2026-09-13): guard against the organizer re-subscribing (a fresh
        // createSquareBillingSubscription call, which resets subscriptionStatus away from
        // 'scheduled_for_cancellation') in the gap between this batch's findMany and this
        // row's turn in the loop -- re-verify via a conditional update, not a plain write,
        // so a just-resubscribed organizer is never downgraded a moment after paying again.
        const stillCanceling = await prisma.organizer.updateMany({
          where: { id: org.id, subscriptionStatus: 'scheduled_for_cancellation' },
          data: { billingGraceEndsAt: null }, // harmless placeholder write -- real fields set by downgradeOrganizerToSimple below, which only runs if this guard matched
        });
        if (stillCanceling.count !== 1) {
          console.log(`[squareBillingChargeJob] Organizer ${org.id} re-subscribed after being queued for cancellation -- skipping downgrade`);
          continue;
        }
        await downgradeOrganizerToSimple(org.id, 'canceled');
        console.log(`[squareBillingChargeJob] Organizer ${org.id} reached end of canceled period -- downgraded to SIMPLE`);
        continue;
      }

      const tier = org.subscriptionTier as BillableOrganizerTier;
      // ADR-teams-extra-seat-billing-square-fix-2026-10-10: TEAMS renewals bill base + any
      // purchased extra seats ($20/mo each, WorkspaceSettings.maxMembers beyond the base 5).
      // PRO has no team feature at all (multiUserAllowed: false), so extraSeats is always 0
      // there even if a stray settings row exists from a prior TEAMS period.
      const extraSeats =
        tier === 'TEAMS'
          ? Math.max(0, (org.workspace?.settings?.maxMembers ?? TIER_LIMITS.TEAMS.maxTeamMembers) - TIER_LIMITS.TEAMS.maxTeamMembers)
          : 0;
      const baseAmountCents = SQUARE_TIER_PRICE_CENTS[tier];
      const amountCents = baseAmountCents ? baseAmountCents + extraSeats * 2000 : baseAmountCents;
      if (!amountCents) {
        // Defensive: a row with billingProcessor='square' but a non-billable tier (SIMPLE/
        // ENTERPRISE) shouldn't exist, but never loop forever attempting a $0 charge if it does.
        console.warn(`[squareBillingChargeJob] Organizer ${org.id} has billingProcessor=square but tier=${org.subscriptionTier} (not billable) -- clearing billing schedule, no charge attempted.`);
        await prisma.organizer.update({
          where: { id: org.id },
          data: { billingCurrentPeriodEnd: null, billingNextRetryAt: null, billingDunningFailCount: 0, billingGraceEndsAt: null },
        });
        continue;
      }

      // 2026-09-29 (P2 review): every billed period is identified by the period start, which is
      // the billingCurrentPeriodEnd this run is billing. The OrganizerBillingCharge ledger has a
      // UNIQUE (organizerId, periodKey), so one period can be charged only once no matter how many
      // times this job runs or how far behind it is; COMPLETED is terminal and is never rewritten
      // as FAILED.
      const periodStart = org.billingCurrentPeriodEnd!;
      const periodKey = renewalPeriodKey(periodStart);
      const claim = await claimBillingCharge({
        organizerId: org.id,
        periodKey,
        kind: 'RENEWAL',
        tier,
        amountCents,
      });
      if (claim.state === 'in_progress') {
        console.log(`[squareBillingChargeJob] Organizer ${org.id} period ${periodKey} is already being charged by another attempt -- skipping this run`);
        continue;
      }

      let paymentId: string | null = null;
      let paid = false;
      // 2026-09-30: when the period was actually paid by the SUBSCRIBE path (which shares this period
      // key, so the two can never both charge) for a different tier than the organizer row shows
      // (paid TEAMS, activation crashed), heal to the tier that was PAID, not the stale one.
      let healTier: BillableOrganizerTier | null = null;
      if (claim.state === 'already_completed') {
        // Paid earlier (for example the charge went through but the period update failed): heal the
        // organizer row below WITHOUT charging again.
        paid = true;
        paymentId = claim.paymentId;
        if (claim.kind === 'SUBSCRIBE' && claim.tier !== tier && (claim.tier === 'PRO' || claim.tier === 'TEAMS')) {
          healTier = claim.tier;
        }
        console.warn(`[squareBillingChargeJob] Organizer ${org.id} period ${periodKey} already COMPLETED -- advancing the period without a new charge`);
      } else {
        // Roadmap #661 (2026-10-23): apply referral subscription credit first. Reserved (a negative ledger row) BEFORE
        // the card is charged, keyed by period + dunning attempt so a crash-retry of this same attempt reuses the same
        // amount (and therefore the same Square idempotency key below); given back if the charge fails. Any error
        // inside means no credit and a full charge, never a skipped renewal.
        // A charge Square never answered is repeated exactly as it was sent, whoever sent it: this job, or the subscribe
        // endpoint, whose charge carries no credit.
        const repeat = claim.repeat;
        const subscribeRepeat = repeat?.charge.idempotencyParts[0] === 'org-subscribe';
        const credit = org.userId && !subscribeRepeat
          ? await reserveRenewalCredit({
              userId: org.userId,
              organizerId: org.id,
              periodKey,
              attempt: org.billingDunningFailCount,
              amountCents,
              billingChargeId: claim.id,
            })
          : { appliedCents: 0, entryId: null };
        const chargeCents = amountCents - credit.appliedCents;
        if (!repeat && chargeCents <= 0 && credit.entryId) {
          // Credit covers the whole period: no card charge. The ledger row records the credit entry as the "payment".
          paid = true;
          paymentId = `credit:${credit.entryId}`;
          try {
            await completeBillingCharge(claim.id, paymentId);
          } catch (ledgerErr) {
            console.error(`[squareBillingChargeJob] CRITICAL: renewal for organizer ${org.id} paid by credit ${credit.entryId} but the ledger write failed:`, ledgerErr);
          }
          console.log(`[squareBillingChargeJob] Organizer ${org.id} ${tier} renewal covered by $${(credit.appliedCents / 100).toFixed(2)} referral credit -- no card charge`);
        } else {
        const chargeRequest = repeat?.charge ?? {
          customerId: org.squareCustomerId!,
          cardId: org.squareCardId!,
          amountCents: chargeCents,
          // period id + tier + card + dunning attempt number: a retry after a decline gets a fresh
          // key (Square never has to replay a cached decline), a crash-retry of the SAME attempt
          // reuses the key so Square dedupes it. When credit reduced the amount the key carries it too, so a
          // different amount can never reuse a key Square already saw (IDEMPOTENCY_KEY_REUSED).
          idempotencyParts: [
            'org-billing', org.id, tier, periodStart.toISOString(), org.squareCardId!, `try${org.billingDunningFailCount}`,
            ...(credit.appliedCents > 0 ? [`credit${credit.appliedCents}`] : []),
          ],
          note: credit.appliedCents > 0
            ? `FindA.Sale ${tier} subscription renewal ($${(credit.appliedCents / 100).toFixed(2)} referral credit applied)`
            : `FindA.Sale ${tier} subscription renewal`,
          referenceId: org.id,
          requireCompleted: true,
        };
        const result = await chargeStoredCard(chargeRequest);
        if (result.ok) {
          paid = true;
          paymentId = result.paymentId;
          if (subscribeRepeat && repeat!.tier !== tier && (repeat!.tier === 'PRO' || repeat!.tier === 'TEAMS')) healTier = repeat!.tier;
          try {
            await completeBillingCharge(claim.id, result.paymentId);
          } catch (ledgerErr) {
            console.error(`[squareBillingChargeJob] CRITICAL: payment ${result.paymentId} COMPLETED for organizer ${org.id} but the ledger write failed:`, ledgerErr);
          }
        } else if (result.unanswered) {
          // No answer from Square, so the card may have been charged. The ledger row, the credit and the attempt number stay
          // as they are: the next run repeats this same attempt with the same key and Square returns the first result.
          console.error(`[squareBillingChargeJob] No answer from Square for organizer ${org.id} period ${periodKey} -- repeating the same attempt on the next run`);
          if (!repeat) await noteUnansweredCharge(claim.id, chargeRequest);
          continue;
        } else {
          const markedFailed = await failBillingCharge(claim.id, result.message);
          if (markedFailed) {
            // The organizer's own unanswered attempt turned out declined: the next run makes this job's first attempt.
            if (subscribeRepeat) continue;
            // The card was not charged: give the reserved credit back (only when THIS attempt failed; a racing
            // attempt that already completed the period may have used the same reservation).
            await voidRenewalCredit(credit.entryId, result.message);
            await handleOrganizerChargeFailure(org, result.message);
            continue;
          }
          // The ledger row is already COMPLETED (a racing attempt paid this period): this failure is
          // stale. Treat the period as paid.
          paid = true;
          console.warn(`[squareBillingChargeJob] Organizer ${org.id} period ${periodKey} was already COMPLETED by another attempt -- ignoring the failed result`);
        }
        }
      }

      if (paid) {
        // Advance from the ORIGINAL period end by exactly one period (never from now), and only if
        // the organizer row still shows that same period end, so nothing can advance it twice. If the
        // job was down for N periods, each run bills one period and moves the end forward one period.
        const nextPeriodEnd = addDays(periodStart, BILLING_INTERVAL_DAYS);
        const advanced = await prisma.organizer.updateMany({
          where: { id: org.id, billingCurrentPeriodEnd: periodStart },
          data: {
            billingCurrentPeriodEnd: nextPeriodEnd,
            subscriptionStatus: 'active',
            billingDunningFailCount: 0,
            billingNextRetryAt: null,
            billingGraceEndsAt: null,
            billingLastFailureReason: null,
            ...(healTier ? { subscriptionTier: healTier, tokenVersion: { increment: 1 } } : {}),
          },
        });
        if (advanced.count !== 1) {
          console.warn(`[squareBillingChargeJob] Organizer ${org.id} period end changed while renewal ${periodKey} was processed -- not advancing again (payment ${paymentId})`);
          continue;
        }
        if (healTier) await dropUserSockets(org.userId, 'billing-tier-heal'); // 2026-10-23: tokenVersion bumped above
        if (org.userId) {
          await prisma.userRoleSubscription.updateMany({
            where: { userId: org.userId, role: 'ORGANIZER' },
            data: { subscriptionStatus: 'active', tierLapsedAt: null, tierResumedAt: new Date(), ...(healTier ? { subscriptionTier: healTier } : {}) },
          });
        }
        console.log(`[squareBillingChargeJob] Renewed organizer ${org.id} ${tier} ($${(amountCents / 100).toFixed(2)} period, payment ${paymentId})`);
      }
    } catch (err) {
      console.error(`[squareBillingChargeJob] Unexpected error processing organizer ${org.id}:`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Frozen-tier migration deadline enforcement
// ---------------------------------------------------------------------------

/**
 * Organizers who already scheduled a cancellation (subscriptionStatus = 'scheduled_for_cancellation')
 * are handled by tierGraceService.downgradeScheduledCancelFrozenOrganizers at 02:00 UTC, which sends
 * them the "your plan has ended" notice. This 01:00 frozen pass runs BEFORE that one, so it must skip
 * them or they would get the "no Square card was added" text instead. subscriptionStatus is nullable and
 * Prisma's `not` drops NULL rows, so NULL is matched explicitly.
 */
export const NOT_SCHEDULED_FOR_CANCELLATION = {
  OR: [{ subscriptionStatus: null }, { subscriptionStatus: { not: 'scheduled_for_cancellation' } }],
};

export async function processFrozenMigrationDeadlines(): Promise<void> {
  const now = new Date();

  const overdue = await prisma.organizer.findMany({
    where: {
      subscriptionTier: { in: ['PRO', 'TEAMS'] },
      billingProcessor: null, // never migrated to Square -- still on the dead Stripe path
      billingGraceEndsAt: { lte: now }, // migration script started this organizer's clock
      ...NOT_SCHEDULED_FOR_CANCELLATION,
    },
    select: { id: true, userId: true, businessName: true, user: { select: { email: true, name: true } } },
  });

  if (overdue.length === 0) return;
  console.log(`[squareBillingChargeJob] ${overdue.length} frozen organizer(s) past their Square migration deadline with no card on file -- downgrading`);

  for (const org of overdue) {
    try {
      // Hacker-pass fix (2026-09-13): this loop can run long (many organizers, an email
      // send per iteration) after the batch findMany above -- an organizer who successfully
      // ran createSquareBillingSubscription in the gap between that read and their own turn
      // in this loop would otherwise get wrongly downgraded a moment after paying. Re-check
      // via a CONDITIONAL update (not a separate read-then-write, which would just move the
      // race rather than close it): only proceed if billingProcessor is STILL null at the
      // exact moment of the write.
      const stillUnmigrated = await prisma.organizer.updateMany({
        where: { id: org.id, billingProcessor: null, subscriptionTier: { in: ['PRO', 'TEAMS'] }, ...NOT_SCHEDULED_FOR_CANCELLATION },
        data: { billingGraceEndsAt: null }, // placeholder write -- real downgrade fields set by downgradeOrganizerToSimple below, which only runs if this guard matched
      });
      if (stillUnmigrated.count !== 1) {
        console.log(`[squareBillingChargeJob] Organizer ${org.id} migrated (or changed tier) after the migration-deadline scan -- skipping downgrade`);
        continue;
      }

      await downgradeOrganizerToSimple(org.id, 'canceled');
      await sendOrganizerBillingNotification(
        { id: org.id, userId: org.userId, businessName: org.businessName, user: org.user },
        'dunning_exhausted',
        'no Square payment method was added before the migration deadline'
      );
      console.warn(`[squareBillingChargeJob] Organizer ${org.id} migration grace expired with no Square card -- downgraded to SIMPLE`);
    } catch (err) {
      console.error(`[squareBillingChargeJob] Failed to enforce migration deadline for organizer ${org.id}:`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Hunt Pass renewals
// ---------------------------------------------------------------------------

// The rank columns only change the wording of notifications, never what is charged.
type DueHuntPassUser = Pick<HuntPassUser, keyof typeof RANK_PASS_SELECT> & {
  id: string;
  email: string;
  name: string | null;
  huntPassSquareCustomerId: string | null;
  huntPassSquareCardId: string | null;
  huntPassExpiry: Date | null;
  huntPassDunningFailCount: number;
  huntPassGraceEndsAt: Date | null;
  huntPassCancelAtPeriodEnd: boolean;
};

async function sendHuntPassNotification(
  u: Pick<DueHuntPassUser, 'id' | keyof typeof RANK_PASS_SELECT>,
  stage: 'first_failure' | 'retry_failure' | 'dunning_exhausted',
  reason: string
): Promise<void> {
  let title: string;
  let body: string;
  switch (stage) {
    case 'first_failure':
      title = 'Your Hunt Pass payment could not be processed';
      body = `We tried to charge your card on file for your Hunt Pass renewal and it was declined (${reason}). Your Hunt Pass is still active -- please update your payment method within 7 days to avoid losing it.`;
      break;
    case 'retry_failure':
      title = 'Reminder: update your Hunt Pass payment method';
      body = `We tried again to charge your card on file for Hunt Pass and it was still declined (${reason}). Please update your payment method soon to keep your Hunt Pass active.`;
      break;
    case 'dunning_exhausted':
    default:
      title = 'Your Hunt Pass has been deactivated';
      body = `We were unable to charge your card on file after several attempts, so your Hunt Pass has been deactivated. Resubscribe any time to restore it.`;
      break;
  }
  // A Grandmaster's perks do not depend on this subscription, so never say they are about to lose them.
  if (hasRankHuntPass(u)) {
    const kept = 'Your Grandmaster rank includes Hunt Pass at no cost, so you keep every perk either way.';
    if (stage === 'dunning_exhausted') {
      title = 'Your paid Hunt Pass subscription has ended';
      body = `We were unable to charge your card on file after several attempts, so your paid subscription has ended and you will not be charged again. ${kept}`;
    } else {
      body = `We tried to charge your card on file for your paid Hunt Pass renewal and it was declined (${reason}). ${kept} You can cancel the paid subscription on the Hunt Pass page.`;
    }
  }
  await createNotification({
    userId: u.id,
    type: `huntpass_billing_${stage}`,
    title,
    body,
    link: '/shopper/hunt-pass',
    channel: 'OPERATIONAL',
    sendEmail: true,
  }).catch((err: unknown) => {
    console.error(`[squareBillingChargeJob] Failed to send Hunt Pass ${stage} notification for user ${u.id}:`, err);
  });
}

/**
 * Hunt Pass failure handling (2026-09-29 hardening, same rules as the organizer path):
 * every write is CONDITIONAL on huntPassExpiry still being the period this run tried to bill
 * (`periodStart`). If the shopper resubscribed or another attempt already paid and advanced the
 * period while this charge was in flight, the updateMany matches nothing and the failure is
 * stale: no dunning state, no deactivation, no notification.
 */
async function handleHuntPassChargeFailure(u: DueHuntPassUser, periodStart: Date, reason: string): Promise<void> {
  const now = new Date();
  const graceEndsAt = u.huntPassGraceEndsAt ?? computeGraceEndsAt(now);
  const stillThisPeriod = { id: u.id, huntPassExpiry: periodStart };

  if (now > graceEndsAt) {
    const deactivated = await prisma.user.updateMany({
      where: stillThisPeriod,
      data: {
        huntPassActive: false,
        huntPassCancelledAt: now,
        huntPassDunningFailCount: 0,
        huntPassNextRetryAt: null,
        huntPassGraceEndsAt: null,
        huntPassLastFailureReason: reason,
      },
    });
    if (deactivated.count !== 1) {
      console.log(`[squareBillingChargeJob] Hunt Pass period changed for user ${u.id} while the failed charge was processed -- ignoring the stale failure`);
      return;
    }
    await sendHuntPassNotification(u, 'dunning_exhausted', reason);
    console.warn(`[squareBillingChargeJob] Hunt Pass dunning grace exhausted for user ${u.id} -- deactivated (reason: ${reason})`);
    return;
  }

  const isFirstFailure = u.huntPassDunningFailCount === 0;
  const newFailCount = u.huntPassDunningFailCount + 1;
  const recorded = await prisma.user.updateMany({
    where: stillThisPeriod,
    data: {
      huntPassDunningFailCount: newFailCount,
      huntPassNextRetryAt: computeNextRetryAt(now),
      huntPassGraceEndsAt: graceEndsAt,
      huntPassLastFailureReason: reason,
    },
  });
  if (recorded.count !== 1) {
    console.log(`[squareBillingChargeJob] Hunt Pass period changed for user ${u.id} while the failed charge was processed -- ignoring the stale failure`);
    return;
  }
  await sendHuntPassNotification(u, isFirstFailure ? 'first_failure' : 'retry_failure', reason);
  console.warn(`[squareBillingChargeJob] Hunt Pass charge failed for user ${u.id} (attempt ${newFailCount}, reason: ${reason}) -- access retained`);
}

export async function processHuntPassBilling(): Promise<void> {
  const now = new Date();

  const dueUsers = await prisma.user.findMany({
    where: {
      huntPassBillingProcessor: 'square',
      huntPassActive: true,
      huntPassSquareCustomerId: { not: null },
      huntPassSquareCardId: { not: null },
      huntPassExpiry: { lte: now },
      OR: [{ huntPassNextRetryAt: null }, { huntPassNextRetryAt: { lte: now } }],
    },
    select: {
      id: true,
      email: true,
      name: true,
      huntPassSquareCustomerId: true,
      huntPassSquareCardId: true,
      huntPassExpiry: true,
      huntPassDunningFailCount: true,
      huntPassGraceEndsAt: true,
      huntPassCancelAtPeriodEnd: true,
      ...RANK_PASS_SELECT,
    },
  });

  console.log(`[squareBillingChargeJob] ${dueUsers.length} Hunt Pass user(s) due for a Square billing run`);

  for (const u of dueUsers) {
    try {
      // The period this run is billing is identified by its start, the huntPassExpiry read above.
      const periodStart = u.huntPassExpiry!;

      if (u.huntPassCancelAtPeriodEnd) {
        // Conditional so a shopper who undid the cancellation (or resubscribed) after the scan is
        // never deactivated a moment later.
        const ended = await prisma.user.updateMany({
          where: { id: u.id, huntPassCancelAtPeriodEnd: true, huntPassExpiry: periodStart },
          data: {
            huntPassActive: false,
            huntPassCancelledAt: now,
            huntPassCancelAtPeriodEnd: false,
            huntPassDunningFailCount: 0,
            huntPassNextRetryAt: null,
            huntPassGraceEndsAt: null,
            huntPassLastFailureReason: null,
          },
        });
        if (ended.count !== 1) {
          console.log(`[squareBillingChargeJob] Hunt Pass for user ${u.id} changed after being queued for cancellation -- skipping deactivation`);
          continue;
        }
        console.log(`[squareBillingChargeJob] Hunt Pass for user ${u.id} reached end of canceled period -- deactivated`);
        continue;
      }

      // Someone whose rank includes the pass pays only once they have been told so and had time to cancel. Until then the
      // period stays due: the daily run comes back to it, and it is billed from its own start, so nothing is added to it.
      if (hasRankHuntPass(u) && !(await hadTimeToCancel(u.id, now))) {
        console.log(`[squareBillingChargeJob] Hunt Pass user ${u.id} has the pass with their rank and was not told in time -- not charging on this run`);
        continue;
      }

      // 2026-09-29: claim the renewal period in the billing ledger BEFORE charging. The ledger has a
      // UNIQUE (organizerId, periodKey); for Hunt Pass rows organizerId carries the shopper's USER id
      // (the column is a plain string, no foreign key) and the periodKey is discriminated with the
      // `huntpass:` prefix, so one period can be charged only once however many times this job runs
      // or however far behind it is. COMPLETED is terminal and never rewritten as FAILED.
      const periodKey = huntPassPeriodKey(u.id, periodStart);
      const claim = await claimBillingCharge({
        organizerId: u.id,
        periodKey,
        kind: 'HUNT_PASS_RENEWAL',
        tier: 'HUNT_PASS',
        amountCents: HUNT_PASS_PRICE_CENTS,
      });
      if (claim.state === 'in_progress') {
        console.log(`[squareBillingChargeJob] Hunt Pass user ${u.id} period ${periodKey} is already being charged by another attempt -- skipping this run`);
        continue;
      }

      let paymentId: string | null = null;
      let paid = false;
      if (claim.state === 'already_completed') {
        // Paid earlier (for example the charge went through but the expiry update failed): heal the
        // user row below WITHOUT charging again.
        paid = true;
        paymentId = claim.paymentId;
        console.warn(`[squareBillingChargeJob] Hunt Pass user ${u.id} period ${periodKey} already COMPLETED -- advancing the period without a new charge`);
      } else {
        const chargeRequest = claim.repeat?.charge ?? {
          customerId: u.huntPassSquareCustomerId!,
          cardId: u.huntPassSquareCardId!,
          amountCents: HUNT_PASS_PRICE_CENTS,
          // period id + card + dunning attempt number: a retry after a decline gets a fresh key
          // (Square never has to replay a cached decline, and a new card is never
          // IDEMPOTENCY_KEY_REUSED), a crash-retry of the SAME attempt reuses the key so Square
          // dedupes it.
          idempotencyParts: ['huntpass-billing', u.id, periodStart.toISOString(), u.huntPassSquareCardId!, `try${u.huntPassDunningFailCount}`],
          note: 'FindA.Sale Hunt Pass renewal',
          referenceId: u.id,
          requireCompleted: true,
        };
        const result = await chargeStoredCard(chargeRequest);
        if (result.ok) {
          paid = true;
          paymentId = result.paymentId;
          try {
            await completeBillingCharge(claim.id, result.paymentId);
          } catch (ledgerErr) {
            console.error(`[squareBillingChargeJob] CRITICAL: payment ${result.paymentId} COMPLETED for Hunt Pass user ${u.id} but the ledger write failed:`, ledgerErr);
          }
        } else if (result.unanswered) {
          // Same as the organizer renewal above: keep the attempt number so the next run repeats this attempt.
          console.error(`[squareBillingChargeJob] No answer from Square for Hunt Pass user ${u.id} period ${periodKey} -- repeating the same attempt on the next run`);
          if (!claim.repeat) await noteUnansweredCharge(claim.id, chargeRequest);
          continue;
        } else {
          const markedFailed = await failBillingCharge(claim.id, result.message);
          if (markedFailed) {
            await handleHuntPassChargeFailure(u, periodStart, result.message);
            continue;
          }
          // The ledger row is already COMPLETED (a racing attempt paid this period): this failure is
          // stale. Treat the period as paid.
          paid = true;
          console.warn(`[squareBillingChargeJob] Hunt Pass user ${u.id} period ${periodKey} was already COMPLETED by another attempt -- ignoring the failed result`);
        }
      }

      if (paid) {
        // Advance from the ORIGINAL expiry by exactly one period (never from now), and only if the
        // user row still shows that same expiry, so nothing can advance it twice. If the job was down
        // for N periods, each run bills one period and moves the expiry forward one period.
        const nextExpiry = addDays(periodStart, BILLING_INTERVAL_DAYS);
        const advanced = await prisma.user.updateMany({
          where: { id: u.id, huntPassExpiry: periodStart },
          data: {
            huntPassExpiry: nextExpiry,
            huntPassDunningFailCount: 0,
            huntPassNextRetryAt: null,
            huntPassGraceEndsAt: null,
            huntPassLastFailureReason: null,
          },
        });
        if (advanced.count !== 1) {
          console.warn(`[squareBillingChargeJob] Hunt Pass expiry changed for user ${u.id} while renewal ${periodKey} was processed -- not advancing again (payment ${paymentId})`);
          continue;
        }
        console.log(`[squareBillingChargeJob] Charged Hunt Pass renewal for user ${u.id} (payment ${paymentId})`);
      }
    } catch (err) {
      console.error(`[squareBillingChargeJob] Unexpected error processing Hunt Pass for user ${u.id}:`, err);
    }
  }
}

/** How long before a charge a member must have been told that their rank includes the pass. */
export const INCLUDED_PASS_NOTICE_DAYS = 3;

/** The notices that tell a paying member that their rank includes the pass: the one below, or the one for the rank itself. */
const toldOfIncludedPass = {
  OR: [{ type: HUNT_PASS_INCLUDED_NOTICE }, { type: 'RANK_UP', body: { contains: PAID_PASS_STILL_RENEWS } }],
};

async function hadTimeToCancel(userId: string, now: Date): Promise<boolean> {
  const notices = await prisma.notification.findMany({ where: { userId, ...toldOfIncludedPass }, select: { createdAt: true } });
  return notices.some(({ createdAt }) => addDays(createdAt, INCLUDED_PASS_NOTICE_DAYS) <= now);
}

/**
 * Tell a Grandmaster who still pays for Hunt Pass that their rank includes it. In-app only, once per person ever, and
 * nothing about the subscription is changed: it renews until they cancel it. Covers the payment retry window too (the
 * pass stays active in it). Whoever was already told in their rank-up notice is skipped.
 */
export async function notifyPayingGrandmasters(): Promise<void> {
  const payers = await prisma.user.findMany({
    where: {
      ...rankHuntPassWhere(),
      huntPassActive: true,
      huntPassBillingProcessor: 'square',
      huntPassSquareCardId: { not: null },
      huntPassCancelAtPeriodEnd: false,
    },
    select: { id: true },
  });
  if (payers.length === 0) return;

  const told = await prisma.notification.findMany({
    where: {
      userId: { in: payers.map((u) => u.id) },
      ...toldOfIncludedPass,
    },
    select: { userId: true },
  });
  const toldIds = new Set(told.map((n) => n.userId));
  const toTell = payers.filter((u) => !toldIds.has(u.id));
  if (toTell.length === 0) return;

  // The id is fixed per person, so two runs at the same time cannot tell anyone twice.
  await prisma.notification.createMany({
    data: toTell.map((u) => ({
      id: `huntpass-included-${u.id}`,
      userId: u.id,
      type: HUNT_PASS_INCLUDED_NOTICE,
      title: 'Hunt Pass is included with your rank',
      body: `Your Grandmaster rank includes Hunt Pass at no cost, for as long as you hold the rank. ${PAID_PASS_STILL_RENEWS} a month until you cancel it on the Hunt Pass page. You keep every perk if you cancel.`,
      link: '/shopper/hunt-pass',
      channel: 'OPERATIONAL',
    })),
    skipDuplicates: true,
  });
  console.log(`[squareBillingChargeJob] Told ${toTell.length} paying Grandmaster(s) that Hunt Pass is included with their rank`);
}

/**
 * The daily Hunt Pass steps, in order: who has the pass with their rank is told before anybody is charged. One step that
 * fails never stops the others, and a member who was not told is not charged (hadTimeToCancel).
 */
export async function runHuntPassBilling(): Promise<void> {
  for (const step of [notifyPayingGrandmasters, processHuntPassBilling, settleIncludedMembersSignups]) {
    try {
      await step();
    } catch (err) {
      console.error('[squareBillingChargeJob] Hunt Pass step failed:', err);
    }
  }
}

// ---------------------------------------------------------------------------
// Registration -- daily at 01:00 UTC, ahead of the 02:00-03:10 UTC job cluster
// (tierGraceCronJob/xpExpiryCron/huntPassExpiryCron/etc.) so a successful renewal here
// always lands before huntPassExpiryCron's legacy sweep would otherwise run (moot in
// practice since that cron now excludes huntPassBillingProcessor='square' rows, but keeping
// the natural ordering avoids any future confusion).
// ---------------------------------------------------------------------------

cron.schedule('0 1 * * *', cronGuard({ jobName: 'squareBillingChargeJob' }, async () => {
  await processOrganizerBilling();
  await processFrozenMigrationDeadlines();
  await runHuntPassBilling();
}));

console.log('[squareBillingChargeJob] Registered -- runs daily at 01:00 UTC');
