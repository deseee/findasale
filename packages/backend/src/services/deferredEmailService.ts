import * as Sentry from '@sentry/node';
import { prisma } from '../lib/prisma';
import { suppressionService } from './suppressionService';
import { sendOnResend, isResendQuotaError, isRateLimitError, SubscriberEmail } from '../lib/subscriberEmailService';
import { bulkEmailEnabled } from '../utils/bulkEmailGate';

/**
 * Sends the mail that lib/subscriberEmailService saved when the daily budget was used up, oldest first.
 *
 * A row is claimed ('sending') before it is sent and deleted once Resend accepts it. Resend cannot de-duplicate
 * a repeated request here, so a row whose outcome is unknown (error, or a restart mid-send) becomes 'failed'
 * and is kept for review instead of being sent again.
 */
const BATCH_SIZE = 200;
const STALE_SENDING_MS = 60 * 60 * 1000;
const SEND_INTERVAL_MS = 600;

export const deferredEmailPacing = {
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

async function markFailed(id: string, reason: string): Promise<void> {
  await prisma.deferredEmail.update({ where: { id }, data: { status: 'failed', lastError: reason.slice(0, 500) } });
  try {
    Sentry.captureMessage('Deferred email needs review', { level: 'warning', extra: { id, reason } });
  } catch { /* Sentry not initialised (tests/dev) */ }
}

export async function sendDeferredEmails(): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;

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

  for (const row of rows) {
    const message = row.payload as unknown as SubscriberEmail;
    const transactional = message.category === 'transactional';
    if (!transactional && (bulkBudgetSpent || !bulkEmailEnabled())) continue;

    // Another instance may be draining too: only the one that flips the row sends it.
    const claim = await prisma.deferredEmail.updateMany({ where: { id: row.id, status: 'pending' }, data: { status: 'sending' } });
    if (claim.count !== 1) continue;
    const release = () => prisma.deferredEmail.update({ where: { id: row.id }, data: { status: 'pending' } });

    try {
      const suppressed = transactional
        ? await suppressionService.isHardSuppressed(message.to)
        : await suppressionService.isSuppressed(message.to);
      if (suppressed) {
        // Unsubscribed or bounced since it was saved.
        await prisma.deferredEmail.delete({ where: { id: row.id } });
        continue;
      }

      const result = await sendOnResend(message);
      if (result.sent || result.reason === 'suppressed') {
        await prisma.deferredEmail.delete({ where: { id: row.id } });
        if (result.sent) sent++;
      } else {
        await release();
        if (result.reason !== 'daily_bulk_budget') break;
        bulkBudgetSpent = true;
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
