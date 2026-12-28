import { transactionalEmailService } from './transactionalEmailService';
import { QuotaExceededError } from './emailService';
import { prisma } from './prisma';

/**
 * Mail to people who use FindA.Sale (digests, alerts, follow and hold notices). It goes out on the Resend
 * rail from the verified finda.sale sender, not from the mailbox used for cold outreach, so the two do not
 * share a sending reputation.
 *
 * The Resend plan has a small daily bulk budget, so each caller says what happens when it is used up:
 *   - 'queue' (default): save the message in DeferredEmail; services/deferredEmailService sends it later.
 *   - 'defer': throw QuotaExceededError; a resumable job (the weekly digest) stops and continues next run.
 * 'transactional' mail is never held back by the bulk budget. Nothing here falls back to the outreach mailbox.
 */
const DEFAULT_FROM = 'FindA.Sale <noreply@finda.sale>';
const RATE_LIMIT_RETRY_MS = [1000, 3000, 8000];

export const subscriberEmailBackoff = {
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

export interface SubscriberEmail {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
  /** A ready List-Unsubscribe header value. One-click headers are only added when this is given. */
  listUnsubscribe?: string;
  jobName?: string;
  category?: 'bulk' | 'transactional';
  overflow?: 'queue' | 'defer';
}

/** `queued` means the message was saved and will go out later, so callers treat it as handled. */
export type SubscriberSendResult = { sent: true; queued?: true } | undefined;

/** One attempt run on the Resend rail, retrying only when Resend says to slow down. Errors are thrown. */
export async function sendOnResend(message: SubscriberEmail): Promise<{ sent: boolean; reason?: string }> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await transactionalEmailService.emails.send({
        from: process.env.RESEND_FROM_EMAIL || DEFAULT_FROM,
        to: message.to,
        subject: message.subject,
        html: message.html,
        ...(message.replyTo ? { replyTo: message.replyTo } : {}),
        ...(message.listUnsubscribe
          ? { headers: { 'List-Unsubscribe': message.listUnsubscribe, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }
          : {}),
        jobName: message.jobName,
        category: message.category ?? 'bulk',
      });
    } catch (err: any) {
      if (!isRateLimitError(err) || attempt >= RATE_LIMIT_RETRY_MS.length) throw err;
      await subscriberEmailBackoff.sleep(RATE_LIMIT_RETRY_MS[attempt]);
    }
  }
}

/** Resend's own daily or monthly allowance is used up. */
export const isResendQuotaError = (err: any) => /(daily|monthly)[^.]*quota|quota[^.]*exceeded/i.test(String(err?.message ?? ''));
export const isRateLimitError = (err: any) => /too many requests|rate.?limit/i.test(String(err?.message ?? ''));

async function queueForLater({ overflow, ...message }: SubscriberEmail): Promise<SubscriberSendResult> {
  // A failed write throws, so the caller does not record the message as sent.
  await prisma.deferredEmail.create({ data: { toEmail: message.to, payload: { ...message } } });
  console.log(`[subscriberEmail] Saved for a later run (${message.jobName ?? 'unknown'})`);
  return { sent: true, queued: true };
}

export const subscriberEmailService = {
  emails: {
    /** Resolves to undefined when the recipient was not sent to (suppressed, or no rail configured for 'defer'). */
    send: async (message: SubscriberEmail): Promise<SubscriberSendResult> => {
      const overflow = message.overflow ?? 'queue';
      try {
        const result = await sendOnResend(message);
        if (result.sent) return { sent: true };
        if (result.reason === 'daily_bulk_budget') {
          if (overflow === 'queue') return queueForLater(message);
          throw new QuotaExceededError('Daily bulk email budget reached');
        }
        if (result.reason === 'not_configured' && overflow === 'queue') return queueForLater(message);
        return undefined;
      } catch (err: any) {
        if (err instanceof QuotaExceededError) throw err;
        if (isResendQuotaError(err)) {
          if (overflow === 'queue') return queueForLater(message);
          throw new QuotaExceededError('Resend sending quota reached');
        }
        // Still rate limited after the retries: Resend did not accept it, so it is safe to send later.
        if (isRateLimitError(err) && overflow === 'queue') return queueForLater(message);
        throw err;
      }
    },
  },
};
