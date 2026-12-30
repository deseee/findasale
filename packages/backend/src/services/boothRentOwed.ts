/**
 * Booth rent that no card is charged for. Every day of rent ends up in exactly one VendorBoothFeeCharge row: charged automatically,
 * or UNPAID / PENDING_PAYMENT_METHOD, told once to vendor and organizer and marked as paid by hand by the organizer.
 */
import { prisma } from '../lib/prisma';
import { MIN_CARD_SALE_CENTS } from '../utils/feeCalculator';
import { latestUtcDay, nextUtcDay, prorateRentCents, utcMonth, type RentChange } from './boothRentPeriod';
import { notifyBoothRentUnpaid, type RentSoFar } from './vendorBoothLifecycleNotificationService';

/** Statuses the organizer can turn into PAID_BY_HAND. */
const MARK_PAID_STATUSES = [
  'UNPAID', 'PENDING_PAYMENT_METHOD', 'PENDING_SQUARE_ONBOARDING', 'PENDING_STRIPE_ONBOARDING', 'FAILED', 'FAILED_RETRYING', 'FAILED_FINAL',
];
// A card payment Square still has not answered a day after it was sent can be closed by hand too, except while it is being looked up.
const unansweredSince = (now: Date) => new Date(now.getTime() - 24 * 60 * 60 * 1000);
const notRunningSince = (now: Date) => new Date(now.getTime() - 10 * 60 * 1000);

export function canMarkRentPaid(charge: { status: string; attemptStartedAt: Date | null; lastAttemptAt: Date | null }, now: Date = new Date()): boolean {
  if (charge.status !== 'PROCESSING') return MARK_PAID_STATUSES.includes(charge.status);
  return !!charge.attemptStartedAt && charge.attemptStartedAt < unansweredSince(now) && !!charge.lastAttemptAt && charge.lastAttemptAt < notRunningSince(now);
}

/** False when the row is no longer open: already paid, or a card payment for it is running. */
export async function markRentPaidByHand(chargeId: string, hubId: string, now: Date = new Date()): Promise<boolean> {
  const { count } = await prisma.vendorBoothFeeCharge.updateMany({
    where: {
      id: chargeId,
      hubId,
      OR: [
        { status: { in: MARK_PAID_STATUSES } },
        { status: 'PROCESSING', attemptStartedAt: { lt: unansweredSince(now) }, lastAttemptAt: { lt: notRunningSince(now) } },
      ],
    },
    data: { status: 'PAID_BY_HAND', paidByHandAt: now, nextRetryAt: null },
  });
  return count === 1;
}

/** Written when an open charge may no longer go to a card. The cleared try lets the unpaid notice go out right away. */
export const NOW_UNPAID = { status: 'UNPAID', nextRetryAt: null, noticeTriedAt: null };

/**
 * Rows from before these notices existed are left alone: only the organizer closes them. Two weeks covers every try of a new row.
 */
export const noticesSince = (now: Date): Date => new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

/** Tells both sides about unpaid rent they have not heard of. Safe to repeat: each row is claimed and stamped by the notice itself. */
export async function sendUnpaidRentNotices(boothId?: string, now: Date = new Date()): Promise<void> {
  const rows = await prisma.vendorBoothFeeCharge.findMany({
    where: {
      ...(boothId ? { vendorBoothId: boothId } : {}),
      unpaidNoticeAt: null,
      OR: [{ status: 'UNPAID' }, { status: 'PENDING_PAYMENT_METHOD', createdAt: { gte: noticesSince(now) } }],
    },
    select: { id: true },
  });
  for (const row of rows) await notifyBoothRentUnpaid(row.id);
}

/** Rent still waiting for a card charge is not charged any more. Never throws: the daily sweep makes the same change when this one is missed. */
async function stopOpenRentCharges(boothId: string): Promise<void> {
  try {
    await prisma.vendorBoothFeeCharge.updateMany({
      where: { vendorBoothId: boothId, status: { in: ['PENDING', 'FAILED_RETRYING', 'PENDING_SQUARE_ONBOARDING'] } },
      data: NOW_UNPAID,
    });
  } catch (err) {
    console.error(`[booth-rent] Could not close the open rent charges of booth ${boothId}:`, err);
  }
}

const tellInBackground = (boothId: string) =>
  void sendUnpaidRentNotices(boothId).catch((err) => console.warn('[booth-rent] Unpaid rent notices failed for booth', boothId, err));

/** Automatic payment ended: turned off by the vendor, or by a higher rent. The days of the running month are recorded by the monthly run. */
export async function endRentAutoPay(boothId: string): Promise<void> {
  await stopOpenRentCharges(boothId);
  tellInBackground(boothId);
}

type EndingBooth = { id: string; hubId: string; boothFee: unknown; confirmedAt: Date | null; createdAt: Date };
type RecordedDays = { periodStart: Date; periodEnd: Date };

/** The days of one month up to `to` (not counted) that the booth was used and no row holds yet, with their rent. Null when there are none. */
function openDays(booth: EndingBooth, month: { start: Date; end: Date }, to: Date, changes: RentChange[], rows: RecordedDays[]): { from: Date; to: Date; amountCents: number } | null {
  const recorded = rows.filter((r) => r.periodStart >= month.start && r.periodStart < month.end).map((r) => r.periodEnd);
  const from = latestUtcDay(month.start, booth.confirmedAt ?? booth.createdAt, ...recorded);
  if (from >= to) return null;
  const amountCents = prorateRentCents(Math.round(Number(booth.boothFee) * 100), from, month.start, month.end, changes, to);
  return amountCents > 0 ? { from, to, amountCents } : null;
}

/** Rent changes and recorded days of a booth since `since`. */
const rentHistory = (boothId: string, since: Date) =>
  Promise.all([
    prisma.vendorBoothRentChange.findMany({ where: { vendorBoothId: boothId, changedAt: { gte: since } } }),
    prisma.vendorBoothFeeCharge.findMany({ where: { vendorBoothId: boothId, periodStart: { gte: since } }, select: { periodStart: true, periodEnd: true } }),
  ]);

/**
 * For the organizer's notice when automatic payment ends: this month's rent for the days used so far, today included. Nothing is
 * recorded or charged here; the monthly run records the whole month. Null when there is none. Never throws.
 */
export async function rentSoFarThisMonth(booth: EndingBooth, now: Date = new Date()): Promise<RentSoFar | null> {
  try {
    const month = utcMonth(now);
    const [changes, rows] = await rentHistory(booth.id, month.start);
    return openDays(booth, month, nextUtcDay(now), changes, rows);
  } catch (err) {
    console.error(`[booth-rent] Could not work out this month's rent so far for booth ${booth.id}:`, err);
    return null;
  }
}

/** A confirmed booth was cancelled, rejected or removed: its used days are recorded as unpaid and nothing is charged any more. */
export async function endBoothRent(booth: EndingBooth, now: Date = new Date()): Promise<void> {
  await recordRentAtBoothEnd(booth, now);
  await stopOpenRentCharges(booth.id);
  tellInBackground(booth.id);
}

/**
 * The days it was used and nobody billed yet, this month's and last month's if the monthly run has
 * not been there, are recorded as unpaid, today included. A booth without rent leaves nothing behind. Never throws.
 */
async function recordRentAtBoothEnd(booth: EndingBooth, now: Date): Promise<void> {
  try {
    const months = [utcMonth(now, -1), utcMonth(now)];
    const [changes, rows] = await rentHistory(booth.id, months[0].start);
    const used = nextUtcDay(now);
    for (const month of months) {
      const open = openDays(booth, month, used < month.end ? used : month.end, changes, rows);
      if (!open) continue;
      try {
        await prisma.vendorBoothFeeCharge.create({
          data: unpaidRentRow(booth, { periodStart: month.start, periodEnd: open.to, from: open.from, amountCents: open.amountCents }),
        });
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err; // recorded by another request
      }
    }
  } catch (err) {
    console.error(`[booth-rent] Could not record the unpaid days of booth ${booth.id}:`, err);
  }
}

/** A row for days no card is charged for. A few cents are kept in the history without bothering anyone, like in the monthly run. */
export function unpaidRentRow(booth: { id: string; hubId: string }, days: { periodStart: Date; periodEnd: Date; from: Date; amountCents: number }) {
  const { periodStart, periodEnd, from, amountCents } = days;
  return {
    vendorBoothId: booth.id,
    hubId: booth.hubId,
    periodStart,
    periodEnd,
    coversFrom: from > periodStart ? from : null,
    amountCents,
    status: amountCents < MIN_CARD_SALE_CENTS ? 'CANCELLED' : 'UNPAID',
    processor: 'SQUARE',
  };
}
