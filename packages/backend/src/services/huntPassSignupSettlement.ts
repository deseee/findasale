/**
 * A Hunt Pass sign-up charge that Square never answered, for someone who has the pass included with their rank.
 * Everyone else settles it by trying again (routes/streaks.ts repeats the same charge). An included member has nothing
 * to buy, and a repeat could take $4.99 if Square never got the first one, so here Square is only ever ASKED what
 * became of it:
 *   paid         recorded like a normal sign-up, but set not to renew
 *   not_charged  the row is closed, so nothing can send that charge again
 *   unknown      the row stays, untouched, and is looked at again on the next daily run
 */
import { prisma } from '../lib/prisma';
import { HUNT_PASS_SIGNUP_NOTICE_PREFIX, rankHuntPassWhere } from '../lib/huntPass';
import { addDaysUtc } from '../utils/billingPeriod';
import { BILLING_INTERVAL_DAYS, findStoredCardPayment } from './squareBillingService';
import { completeBillingCharge, failBillingCharge, readUnansweredCharge, UNANSWERED_SIGNUP_WHERE } from './organizerBillingLedger';

export type SignupOutcome = 'none' | 'paid' | 'not_charged' | 'unknown';

/** Square lists a payment within minutes. Not listed after a day means that it never got the request. */
const NOT_FOUND_IS_FINAL_MS = 24 * 60 * 60 * 1000;

export const SIGNUP_PAID_TEXT =
  'An earlier Hunt Pass sign-up payment of $4.99 did go through. It will not renew. If you want that payment refunded, write to support@finda.sale.';
export const SIGNUP_UNKNOWN_TEXT =
  'We never got an answer about an earlier Hunt Pass sign-up payment, so your card may or may not have been charged $4.99. We will not charge it again. If you see that charge, write to support@finda.sale.';

type SignupRow = { id: string; organizerId: string; tier: string; failureReason: string | null; createdAt: Date; updatedAt: Date };
const ROW_SELECT = { id: true, organizerId: true, tier: true, failureReason: true, createdAt: true, updatedAt: true } as const;

async function settleRow(row: SignupRow, now: Date): Promise<Exclude<SignupOutcome, 'none'>> {
  const userId = row.organizerId; // Hunt Pass rows keep the shopper's user id there
  try {
    const charge = readUnansweredCharge(row)!.charge;
    const found = await findStoredCardPayment(charge, row.createdAt);
    if (found?.outcome === 'PAID') {
      // Same record as a normal sign-up, except that it never renews. Someone already billed for a pass keeps that one.
      await prisma.user.updateMany({
        where: {
          id: userId,
          OR: [{ huntPassActive: false }, { huntPassBillingProcessor: null }, { huntPassBillingProcessor: { not: 'square' } }],
        },
        data: {
          huntPassActive: true,
          huntPassExpiry: addDaysUtc(now, BILLING_INTERVAL_DAYS),
          huntPassBillingProcessor: 'square',
          huntPassSquareCustomerId: charge.customerId,
          huntPassSquareCardId: charge.cardId,
          huntPassCancelledAt: null,
          huntPassCancelAtPeriodEnd: true,
          huntPassDunningFailCount: 0,
          huntPassNextRetryAt: null,
          huntPassGraceEndsAt: null,
          huntPassLastFailureReason: null,
        },
      });
      await completeBillingCharge(row.id, found.paymentId);
      return 'paid';
    }
    if (found || now.getTime() - row.updatedAt.getTime() > NOT_FOUND_IS_FINAL_MS) {
      await failBillingCharge(row.id, found ? 'Square shows no money taken' : 'Square has no such payment');
      return 'not_charged';
    }
  } catch (err) {
    console.error(`[huntPassSignupSettlement] could not settle sign-up charge ${row.id} of user ${userId}, leaving it as it is:`, err);
  }
  return 'unknown';
}

/** Settles one included member's unanswered sign-up charge. Never charges and never throws. */
export async function settleUnansweredSignup(userId: string, now: Date = new Date()): Promise<SignupOutcome> {
  try {
    const rows = await prisma.organizerBillingCharge.findMany({
      where: { organizerId: userId, ...UNANSWERED_SIGNUP_WHERE },
      select: ROW_SELECT,
    });
    const outcomes = new Set<SignupOutcome>();
    for (const row of rows) outcomes.add(await settleRow(row, now));
    // What matters most to the member first.
    return (['paid', 'unknown', 'not_charged'] as const).find((outcome) => outcomes.has(outcome)) ?? 'none';
  } catch (err) {
    console.error(`[huntPassSignupSettlement] could not read the sign-up charges of user ${userId}:`, err);
    return 'none';
  }
}

/**
 * One in-app notice per charge and outcome: the id is fixed, so a second one cannot be written. The inbox keeps the row
 * when the member deletes the notice (notificationInboxController isOnceEverNotice), so that holds after a delete too.
 */
async function tellOnce(rowId: string, userId: string, outcome: 'paid' | 'unknown'): Promise<void> {
  await prisma.notification.createMany({
    data: [
      {
        id: `huntpass-signup-${outcome}-${rowId}`,
        userId,
        type: `${HUNT_PASS_SIGNUP_NOTICE_PREFIX}${outcome}`,
        title: outcome === 'paid' ? 'Your earlier Hunt Pass payment went through' : 'Please check your card for a Hunt Pass charge',
        body: `${outcome === 'paid' ? SIGNUP_PAID_TEXT : SIGNUP_UNKNOWN_TEXT} Hunt Pass is included free with your Grandmaster rank.`,
        link: '/shopper/hunt-pass',
        channel: 'OPERATIONAL',
      },
    ],
    skipDuplicates: true,
  });
}

/** Daily: included members see no subscribe button, so nobody would settle their unanswered sign-up charge otherwise. */
export async function settleIncludedMembersSignups(now: Date = new Date()): Promise<void> {
  const rows = await prisma.organizerBillingCharge.findMany({ where: UNANSWERED_SIGNUP_WHERE, select: ROW_SELECT });
  if (rows.length === 0) return;
  const included = await prisma.user.findMany({
    where: { id: { in: rows.map((row) => row.organizerId) }, ...rankHuntPassWhere() },
    select: { id: true },
  });
  const includedIds = new Set(included.map((user) => user.id));

  for (const row of rows.filter((r) => includedIds.has(r.organizerId))) {
    try {
      const outcome = await settleRow(row, now);
      // A fresh charge may simply not be readable yet: only say "we do not know" once a day has passed.
      const tell = outcome === 'paid' || (outcome === 'unknown' && now.getTime() - row.createdAt.getTime() > NOT_FOUND_IS_FINAL_MS);
      if (tell) await tellOnce(row.id, row.organizerId, outcome === 'paid' ? 'paid' : 'unknown');
    } catch (err) {
      console.error(`[huntPassSignupSettlement] daily settle of ${row.id} failed:`, err);
    }
  }
}
