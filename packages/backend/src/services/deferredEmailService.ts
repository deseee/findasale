import * as Sentry from '@sentry/node';
import { prisma } from '../lib/prisma';
import { suppressionService } from './suppressionService';
import { sendOnResend, isResendQuotaError, isRateLimitError, SubscriberEmail } from '../lib/subscriberEmailService';
import { bulkEmailEnabled } from '../utils/bulkEmailGate';
import { emailTypeEnabled, unsubscribeTokenIn } from '../utils/unsubscribeTypes';

/**
 * Sends the mail that lib/subscriberEmailService saved when the daily budget was used up, oldest first.
 *
 * Before a message goes out it is checked again: is it still current, does the account still exist, and does the person
 * still want this type of mail? If not, it is dropped.
 *
 * A row is claimed ('sending') before it is sent and deleted once Resend accepts it. Resend cannot de-duplicate
 * a repeated request here, so a row whose outcome is unknown (error, or a restart mid-send) becomes 'failed'
 * and is kept for review for 30 days instead of being sent again.
 *
 * Rows can disappear at any time (an account is deleted), so every write here also accepts finding none.
 */
const BATCH_SIZE = 200;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const STALE_SENDING_MS = HOUR_MS;
const FAILED_KEPT_MS = 30 * DAY_MS;
const SEND_INTERVAL_MS = 600;

/**
 * Alerts are about something that is happening now, so by default a message lasts until the next day's sending hours are
 * under way: saved just after 00:00 UTC, its first chance is 13:20 UTC a day later, over 37 hours on. These last longer.
 */
const DEFAULT_MAX_AGE_MS = 38 * HOUR_MS;
const MAX_AGE_MS: Record<string, number> = {
  weeklyEmailService: 4 * DAY_MS,
  curatorEmailJob: 4 * DAY_MS,
  organizerAnalyticsService: 6 * DAY_MS,
  monthlyTrendReport: 14 * DAY_MS,
  postSaleRecap: 14 * DAY_MS,
  organizerTestimonialAsk: 14 * DAY_MS,
  shopperReviewAsk: 14 * DAY_MS,
  organizerWinBack: 14 * DAY_MS,
};
const maxAge = (message: SubscriberEmail): number => MAX_AGE_MS[message.jobName ?? ''] ?? DEFAULT_MAX_AGE_MS;

export const deferredEmailPacing = {
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

const setStatus = (id: string, data: { status: string; lastError?: string }) => prisma.deferredEmail.updateMany({ where: { id }, data });
const remove = (id: string) => prisma.deferredEmail.deleteMany({ where: { id } });

async function markFailed(id: string, reason: string): Promise<void> {
  await setStatus(id, { status: 'failed', lastError: reason.slice(0, 500) });
  try {
    Sentry.captureMessage('Deferred email needs review', { level: 'warning', extra: { id, reason } });
  } catch { /* Sentry not initialised (tests/dev) */ }
}

/**
 * Does the person still want this mail? The message's own unsubscribe link says whose it is and which type.
 * The link stops working once it is used. When someone used it and later switched that mail on again, it is put back, so
 * the link in this message works too.
 */
async function stillWanted(message: SubscriberEmail): Promise<boolean> {
  const token = message.unsub?.token ?? unsubscribeTokenIn(message);
  if (!token) return true; // no type to look up; the suppression check still applies
  const live = await prisma.unsubscribeToken.findUnique({ where: { token }, select: { type: true, userId: true } });
  const owner = live ?? message.unsub;
  // Saved without its type, and the link was used or the account is gone: either way it is not wanted any more.
  if (!owner) return false;
  const user = await prisma.user.findUnique({ where: { id: owner.userId }, select: { notificationPrefs: true, deletedAt: true } });
  if (!user || user.deletedAt || !emailTypeEnabled(owner.type, user.notificationPrefs)) return false;
  if (!live) await prisma.unsubscribeToken.create({ data: { token, type: owner.type, userId: owner.userId } });
  return true;
}

export async function sendDeferredEmails(): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;

  await prisma.deferredEmail.deleteMany({ where: { status: 'failed', updatedAt: { lt: new Date(Date.now() - FAILED_KEPT_MS) } } });

  const stale = await prisma.deferredEmail.findMany({
    where: { status: 'sending', updatedAt: { lt: new Date(Date.now() - STALE_SENDING_MS) } },
    select: { id: true },
  });
  for (const row of stale) {
    await markFailed(row.id, 'interrupted while sending; may already have been delivered');
    failed++;
  }

  const rows = await prisma.deferredEmail.findMany({
    where: { status: 'pending' },
    orderBy: { createdAt: 'asc' },
    take: BATCH_SIZE,
  });
  let bulkBudgetSpent = false;
  let noticeBudgetSpent = false;

  for (const row of rows) {
    const message = row.payload as unknown as SubscriberEmail;
    if (Date.now() - new Date(row.createdAt).getTime() > maxAge(message)) {
      await prisma.deferredEmail.deleteMany({ where: { id: row.id, status: 'pending' } });
      continue;
    }
    const bulk = message.category !== 'transactional' && message.category !== 'notice';
    if (bulk && (bulkBudgetSpent || !bulkEmailEnabled())) continue;
    if (message.category === 'notice' && noticeBudgetSpent) continue;

    // Another instance may be draining too: only the one that flips the row sends it.
    const claim = await prisma.deferredEmail.updateMany({ where: { id: row.id, status: 'pending' }, data: { status: 'sending' } });
    if (claim.count !== 1) continue;
    const release = () => setStatus(row.id, { status: 'pending' });

    try {
      const suppressed = bulk
        ? await suppressionService.isSuppressed(message.to)
        : await suppressionService.isHardSuppressed(message.to);
      if (suppressed || !(await stillWanted(message))) {
        // Unsubscribed, bounced or account deleted since it was saved.
        await remove(row.id);
        continue;
      }
    } catch (err: any) {
      // Nothing was sent yet, so the next run can simply try again.
      console.warn(`[deferredEmail] Could not check ${row.id}, left for the next run:`, err?.message ?? err);
      await release();
      continue;
    }

    try {
      const result = await sendOnResend(message);
      if (result.sent || result.reason === 'suppressed') {
        await remove(row.id);
        if (result.sent) sent++;
      } else {
        await release();
        if (result.reason === 'daily_bulk_budget') bulkBudgetSpent = true;
        else if (result.reason === 'daily_notice_budget') noticeBudgetSpent = true;
        else break;
      }
    } catch (err: any) {
      if (isResendQuotaError(err) || isRateLimitError(err)) {
        await release();
        break;
      }
      await markFailed(row.id, String(err?.message ?? err));
      failed++;
    }
    await deferredEmailPacing.sleep(SEND_INTERVAL_MS);
  }

  return { sent, failed };
}
