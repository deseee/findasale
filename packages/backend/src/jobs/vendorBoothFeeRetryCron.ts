/**
 * vendorBoothFeeRetryCron.ts — booth-rent auto-pay dunning sweep (2026-09-14).
 *
 * Companion to jobs/vendorBoothFeeBillingCron.ts (the monthly first-attempt billing run),
 * per claude_docs/feature-notes/booth-rent-autopay-square-design-2026-09-13.md §6.3. The
 * Stripe-era cron never retried a failed charge at all -- one attempt, terminal FAILED,
 * done. This is new ground for booth rent: a daily sweep that re-attempts any
 * VendorBoothFeeCharge sitting in FAILED_RETRYING whose nextRetryAt has arrived, using the
 * SAME charge row (never creates a new VendorBoothFeeCharge -- this is a retry of an
 * existing charge attempt, not a new billing period).
 *
 * Retry/dunning cadence (resolved default, design doc §9 item 1): 2 retries at +3 and +7
 * days after the ORIGINAL failed attempt, then FAILED_FINAL (3 attempts total) -- see
 * vendorBoothFeeBillingCron.ts's BOOTH_FEE_RETRY_DELAYS_DAYS/computeNextBoothFeeRetryAt,
 * reused here rather than a second, driftable copy of the same policy.
 *
 * Runs daily at 07:00 UTC -- an hour after the monthly billing run's 06:00 UTC slot (only
 * overlaps on the 1st of the month) to avoid any same-day race between "bill this new
 * period" and "retry a charge that failed a few days ago."
 *
 * *** WHAT ELSE IT PICKS UP (2026-12-28) ***
 * - PENDING_SQUARE_ONBOARDING: rent that waits for the organizer's Square connection. Charged once Square is connected, only after
 *   the vendor was told the amount and the days (laterChargeNoticeAt), and at most LATER_CHARGE_MAX_DAYS after it was recorded.
 * - A PROCESSING row Square never answered: Square is asked what became of that payment before anything is sent again.
 * - Any row whose agreement ended (booth no longer confirmed, automatic payment off or started again later): UNPAID. The days were
 *   used, so vendor and organizer are told once and the organizer marks it as paid by hand.
 * Every row is claimed before it is charged, so two servers running this together make one attempt.
 * - In the first days of a month, whatever the monthly run did not get to: the server may have been restarting at that hour.
 */

import cron from 'node-cron';
import { prisma } from '../lib/prisma';
import { cronGuard } from '../utils/cronGuard';
import {
  laterChargeUntil,
  notifyBoothRentChargedLater,
  notifyBoothRentChargeFailed,
  notifyBoothRentChargeFailedFinal,
  notifyBoothRentCharged,
  notifyBoothRentUnanswered,
  retryShareRaiseNotices,
} from '../services/vendorBoothLifecycleNotificationService';
import { resolveOrganizerSquareAccessToken, SquareOnboardingIncompleteError } from '../services/squarePaymentService';
import {
  chargeVendorBoothFeeOnHubOwnerAccount,
  findVendorBoothFeePayment,
  isSquareKeyReused,
  type SquareBoothFeeChargeResult,
} from '../services/squareVendorBoothCartService';
import { utcDay, utcMonth } from '../services/boothRentPeriod';
import { NOW_UNPAID, canMarkRentPaid, noticesSince, sendUnpaidRentNotices } from '../services/boothRentOwed';
import { isPayoutFlaggedForReview } from '../services/connectAccountGuard';
import { computeNextBoothFeeRetryAt, MAX_BOOTH_FEE_ATTEMPTS, runBoothFeeBilling } from './vendorBoothFeeBillingCron';

// P1 fix (2026-09-14 security review): a VendorBoothFeeCharge row is set to PROCESSING
// immediately before the Square call in vendorBoothFeeBillingCron.ts (and again, on retry,
// right here). If the process crashes/restarts between that write and the subsequent status
// update, the row is stuck at PROCESSING forever -- the monthly cron won't re-create it
// (VendorBoothFeeCharge's own unique-per-period constraint blocks that) and this sweep's
// query used to only look at FAILED_RETRYING, so nothing would ever look at it again. A live
// Square API call should never legitimately take this long, so a PROCESSING row older than
// this TTL is treated as abandoned and picked back up below: Square is asked for that payment first.
// Only when it has none is the attempt repeated, and that is safe because attemptCount moves on after
// an answered attempt alone and the idempotency key follows it (see squareVendorBoothCartService.ts):
// a payment Square does hold for the key is never made a second time.
const STUCK_PROCESSING_RETRY_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

export interface BoothFeeRetrySummary {
  checked: number;
  charged: number;
  failedRetrying: number;
  failedFinal: number;
  /** Agreement ended or waited too long for Square: now unpaid, both sides are told. */
  unpaid: number;
  pendingOnboarding: number;
}

/** The card may not be charged for this row any more. Both sides are told at the end of the sweep. */
async function markUnpaid(charge: { id: string; status: string }, summary: BoothFeeRetrySummary): Promise<void> {
  const { count } = await prisma.vendorBoothFeeCharge.updateMany({ where: { id: charge.id, status: charge.status }, data: NOW_UNPAID });
  summary.unpaid += count;
}

/** Tells the vendor that this rent is charged once Square is connected. With no address to tell, it is never charged. */
async function tellChargedLater(charge: { id: string }, summary: BoothFeeRetrySummary): Promise<void> {
  const told = await notifyBoothRentChargedLater(charge.id);
  if (told.undeliverable) await markUnpaid({ id: charge.id, status: 'PENDING_SQUARE_ONBOARDING' }, summary);
}

/**
 * Re-attempts every VendorBoothFeeCharge in FAILED_RETRYING whose nextRetryAt has arrived.
 * Idempotent per row the same way the billing cron is idempotent per period: a row can only
 * be in FAILED_RETRYING with a past-due nextRetryAt if its previous attempt actually failed
 * and scheduled this one, so re-running this sweep twice in a row for the same row (e.g. a
 * manual re-trigger) simply finds it already moved to COMPLETED/FAILED_FINAL/UNPAID and
 * does nothing.
 *
 * ALSO re-attempts any row stuck in PROCESSING past STUCK_PROCESSING_RETRY_TTL_MS (a crash
 * between the PROCESSING write and the next status update, below) -- see that constant's
 * own comment for why this is safe.
 */
export async function runBoothFeeRetrySweep(now: Date = new Date()): Promise<BoothFeeRetrySummary> {
  const summary: BoothFeeRetrySummary = {
    checked: 0,
    charged: 0,
    failedRetrying: 0,
    failedFinal: 0,
    unpaid: 0,
    pendingOnboarding: 0,
  };

  const stuckProcessingCutoff = new Date(now.getTime() - STUCK_PROCESSING_RETRY_TTL_MS);

  const dueCharges = await prisma.vendorBoothFeeCharge.findMany({
    where: {
      OR: [
        { status: 'FAILED_RETRYING', nextRetryAt: { lte: now } },
        { status: 'PENDING_SQUARE_ONBOARDING', OR: [{ noticeTriedAt: { not: null } }, { createdAt: { gte: noticesSince(now) } }] },
        // Recorded by a monthly run that was cut off before it charged.
        { status: 'PENDING', createdAt: { lte: stuckProcessingCutoff } },
        // Stuck-PROCESSING recovery (see STUCK_PROCESSING_RETRY_TTL_MS above): fall back to
        // updatedAt when lastAttemptAt was never set (a row that crashed before its first
        // post-attempt update never had lastAttemptAt written at all).
        {
          status: 'PROCESSING',
          OR: [
            { lastAttemptAt: { lte: stuckProcessingCutoff } },
            { lastAttemptAt: null, updatedAt: { lte: stuckProcessingCutoff } },
          ],
        },
      ],
    },
    include: {
      vendorBooth: { include: { hub: { include: { organizer: true } } } },
    },
  });

  for (const charge of dueCharges) {
    summary.checked += 1;
    const booth = charge.vendorBooth;

    try {
      const hubOwnerOrganizer = booth.hub.organizer;
      const cardId = booth.vendorSquareCardId;
      const unanswered = charge.status === 'PROCESSING';
      // The vendor's agreement covers this row only while the booth runs and the same run of automatic payment goes on.
      const agreed =
        booth.status === 'CONFIRMED' &&
        !booth.deletedAt &&
        !!booth.vendorSquarePlatformCustomerId &&
        !!cardId &&
        !!booth.rentAutoPaySince &&
        utcDay(booth.rentAutoPaySince) <= (charge.coversFrom ?? charge.periodStart);

      const waitedTooLong = charge.status === 'PENDING_SQUARE_ONBOARDING' && now > laterChargeUntil(charge.createdAt);
      if (!unanswered && (!agreed || waitedTooLong)) {
        await markUnpaid(charge, summary);
        continue;
      }

      let hubOwnerAccessToken: string | null = null;
      if (hubOwnerOrganizer.squareOnboarded && hubOwnerOrganizer.squareLocationId) {
        try {
          hubOwnerAccessToken = await resolveOrganizerSquareAccessToken(hubOwnerOrganizer);
        } catch (tokenErr) {
          if (!(tokenErr instanceof SquareOnboardingIncompleteError)) throw tokenErr;
        }
      }

      // Hub owner not connected to Square (any more): the rent waits, and no retry is used up. An unanswered payment keeps its status,
      // because only Square can say whether it went through.
      if (!hubOwnerAccessToken) {
        summary.pendingOnboarding += 1;
        if (unanswered) {
          if (canMarkRentPaid(charge, now)) await notifyBoothRentUnanswered(charge.id);
          continue;
        }
        if (charge.status !== 'PENDING_SQUARE_ONBOARDING') {
          const moved = await prisma.vendorBoothFeeCharge.updateMany({
            where: { id: charge.id, status: charge.status },
            // A vendor who was told before is not told again. The date stays set, because it keeps the row in the query above.
            data: { status: 'PENDING_SQUARE_ONBOARDING', nextRetryAt: null, noticeTriedAt: charge.laterChargeNoticeAt },
          });
          if (moved.count !== 1) continue;
        }
        await tellChargedLater(charge, summary);
        continue;
      }
      // The vendor hears the amount and the days first. The next sweep charges.
      if (charge.status === 'PENDING_SQUARE_ONBOARDING' && !charge.laterChargeNoticeAt) {
        await tellChargedLater(charge, summary);
        continue;
      }

      let answer: SquareBoothFeeChargeResult | null = null;
      if (unanswered) {
        const claim = await prisma.vendorBoothFeeCharge.updateMany({
          where: { id: charge.id, status: 'PROCESSING', lastAttemptAt: charge.lastAttemptAt },
          data: { lastAttemptAt: now },
        });
        if (claim.count !== 1) continue; // another server has it
        const found = await findVendorBoothFeePayment({
          hubOwnerAccessToken,
          locationId: charge.attemptLocationId ?? hubOwnerOrganizer.squareLocationId,
          chargeId: charge.id,
          since: charge.attemptStartedAt ?? charge.createdAt,
        });
        // The organizer's Square location is another one than the payment was sent to, so this may be another account, and "not found"
        // there says nothing about the first one. The row stays as it is; the organizer is told and can close it by hand.
        if (!found && charge.attemptLocationId && charge.attemptLocationId !== hubOwnerOrganizer.squareLocationId) {
          console.warn(`[vendor-booth-fee-retry] Charge ${charge.id} left open: the hub owner's Square location changed since the payment was sent`);
          if (canMarkRentPaid(charge, now)) await notifyBoothRentUnanswered(charge.id);
          continue;
        }
        if (found?.outcome === 'PAID') answer = { ok: true, paymentId: found.paymentId, status: 'COMPLETED' };
        else if (!agreed) {
          // Declined, or never reached Square. Nothing more is sent to a card.
          await markUnpaid(charge, summary);
          continue;
        } else if (found) answer = { ok: false, code: 'DECLINED', message: 'The payment did not go through' };
      }

      // Same hold the monthly run checks before it charges a vendor. The row stays due and is picked up once the hold is lifted.
      if (!answer && (await isPayoutFlaggedForReview('ORGANIZER', hubOwnerOrganizer.id))) {
        console.warn(`[vendor-booth-fee-retry] Charge ${charge.id} skipped: the hub owner's payout is on hold pending review`);
        continue;
      }

      const attemptNumber = charge.attemptCount + 1;
      // Original failure time, per vendorBoothFeeBillingCron.ts's own approximation:
      // the charge row's createdAt (created and first-attempted in the same cron run). Rent that waited for Square was not:
      // its first attempt is this one.
      const originalFailureAt = attemptNumber === 1 ? now : charge.createdAt;

      if (!answer) {
        // A repeat is the same attempt as before, so what that one sent stays on the row.
        const claim = await prisma.vendorBoothFeeCharge.updateMany({
          where: {
            id: charge.id,
            status: charge.status,
            attemptCount: charge.attemptCount,
            vendorBooth: { status: 'CONFIRMED', deletedAt: null, vendorSquareCardId: cardId },
          },
          data: {
            status: 'PROCESSING',
            lastAttemptAt: now,
            ...(unanswered ? {} : { attemptStartedAt: now, attemptCardId: cardId, attemptLocationId: hubOwnerOrganizer.squareLocationId, noticeTriedAt: null }),
          },
        });
        if (claim.count !== 1) continue; // taken by another server, marked as paid, or automatic payment just ended

        const send = (sharedCardId: string, hubOwnerSquareLocationId: string | null) =>
          chargeVendorBoothFeeOnHubOwnerAccount({
            hubOwnerAccessToken: hubOwnerAccessToken!,
            hubOwnerSquareLocationId,
            sharedCardId,
            amountCents: charge.amountCents,
            vendorBoothId: booth.id,
            hubId: booth.hubId,
            chargeId: charge.id,
            attemptNumber,
          });
        const locationId = (unanswered && charge.attemptLocationId) || hubOwnerOrganizer.squareLocationId;
        try {
          answer = await send(cardId!, locationId);
        } catch (err) {
          // The card was swapped and Square does hold the first request after all. Sending that exact request again makes no new
          // payment: Square answers with what became of the first one.
          if (!unanswered || !charge.attemptCardId || charge.attemptCardId === cardId || !isSquareKeyReused(err)) throw err;
          answer = await send(charge.attemptCardId, locationId);
        }
      }
      const result = answer;

      if (result.ok) {
        await prisma.vendorBoothFeeCharge.update({
          where: { id: charge.id },
          data: {
            squarePaymentId: result.paymentId,
            status: 'COMPLETED',
            attemptCount: attemptNumber,
            lastAttemptAt: now,
            nextRetryAt: null,
          },
        });
        summary.charged += 1;
        notifyBoothRentCharged(charge.id).catch(err =>
          console.warn('[booth-lifecycle] Rent receipt notification failed for charge (retry)', charge.id, err)
        );
        continue;
      }

      const failureReason = `${result.code}: ${result.message}`.slice(0, 500);
      const planned = computeNextBoothFeeRetryAt(originalFailureAt, attemptNumber);
      // Rent that waited for Square has an old createdAt: keep at least three days between tries.
      const nextRetryAt = planned && planned <= now ? computeNextBoothFeeRetryAt(now, 1) : planned;

      if (nextRetryAt && attemptNumber < MAX_BOOTH_FEE_ATTEMPTS) {
        summary.failedRetrying += 1;
        await prisma.vendorBoothFeeCharge.update({
          where: { id: charge.id },
          data: { status: 'FAILED_RETRYING', failureReason, attemptCount: attemptNumber, lastAttemptAt: now, nextRetryAt },
        });
        notifyBoothRentChargeFailed(charge.id).catch(err =>
          console.warn('[booth-lifecycle] Rent failure notification failed for charge (retry)', charge.id, err)
        );
      } else {
        // Retry budget exhausted -- terminal, will never auto-retry again. Notifies both
        // the vendor and the hub owner (resolved default, design doc §9 item 3).
        summary.failedFinal += 1;
        await prisma.vendorBoothFeeCharge.update({
          where: { id: charge.id },
          data: { status: 'FAILED_FINAL', failureReason, attemptCount: attemptNumber, lastAttemptAt: now, nextRetryAt: null },
        });
        notifyBoothRentChargeFailedFinal(charge.id).catch(err =>
          console.warn('[booth-lifecycle] Final dunning-failure notification failed for charge', charge.id, err)
        );
      }
    } catch (err) {
      console.error(`[vendor-booth-fee-retry] Unexpected error for charge ${charge.id}:`, err);
    }
  }

  await sendUnpaidRentNotices(undefined, now).catch((err) => console.error('[vendor-booth-fee-retry] Unpaid rent notices failed:', err));

  return summary;
}

/** How long after the 1st a monthly run that was missed or cut off is still made up for. */
const MONTHLY_RUN_CATCH_UP_DAYS = 7;

/**
 * Bills what is left of last month. Nothing is left when the monthly run was complete: a booth and month that have a row are skipped,
 * and the unique key on them keeps two runs from both making one.
 */
export async function catchUpMonthlyRun(now: Date): Promise<void> {
  if (now.getUTCDate() > MONTHLY_RUN_CATCH_UP_DAYS) return;
  try {
    const { start, end } = utcMonth(now, -1);
    console.log('[vendor-booth-fee-retry] Last month, booths the monthly run did not get to:', await runBoothFeeBilling(start, end));
  } catch (err) {
    console.error('[vendor-booth-fee-retry] Catching up on the monthly run failed:', err);
  }
}

/** Register the daily dunning sweep: 07:00 UTC, an hour after the monthly billing run. */
export function scheduleVendorBoothFeeRetryCron(): void {
  cron.schedule(
    '0 7 * * *',
    cronGuard({ jobName: 'vendorBoothFeeRetryCron' }, async () => {
      const now = new Date();
      console.log(`[vendor-booth-fee-retry] Starting daily dunning sweep at ${now.toISOString()}`);
      await catchUpMonthlyRun(now);
      const summary = await runBoothFeeRetrySweep(now);
      console.log('[vendor-booth-fee-retry] Sweep complete:', summary);
      await retryShareRaiseNotices();
    })
  );
  console.log('[vendor-booth-fee-retry] Cron registered — runs daily at 07:00 UTC (dunning sweep for open booth-rent charges, and booth notices that did not go out).');
}
