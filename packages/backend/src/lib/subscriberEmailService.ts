import { transactionalEmailService } from './transactionalEmailService';
import { emailService, QuotaExceededError } from './emailService';

/**
 * Mail to people who use FindA.Sale (digests, alerts, follow and hold notices). It goes out on the Resend
 * rail from the verified finda.sale sender, not from the mailbox used for cold outreach, so the two do not
 * share a sending reputation.
 *
 * The Resend plan has a small daily bulk budget, so each caller says what happens when it is used up:
 *   - 'gmail' (default): send on the Gmail rail instead, so a one-off alert is not lost.
 *   - 'defer': throw QuotaExceededError; a resumable job (the weekly digest) stops and continues next run.
 * 'transactional' mail is never held back by the bulk budget.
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
  overflow?: 'gmail' | 'defer';
}

const gmailFrom = () => process.env.GMAIL_FROM_EMAIL || process.env.SES_FROM_EMAIL || 'find@outreach.finda.sale';

async function sendOnGmail({ category, overflow, ...message }: SubscriberEmail): Promise<{ sent: true } | undefined> {
  const result = await emailService.emails.send({ ...message, from: gmailFrom(), retryOnRateLimit: true });
  return result ? { sent: true } : undefined;
}

export const subscriberEmailService = {
  emails: {
    /** Resolves to undefined when the recipient was not sent to (suppressed, or no rail configured). */
    send: async (message: SubscriberEmail): Promise<{ sent: true } | undefined> => {
      const overflow = message.overflow ?? 'gmail';
      if (!process.env.RESEND_API_KEY && overflow === 'gmail') return sendOnGmail(message);

      for (let attempt = 0; ; attempt++) {
        try {
          const result = await transactionalEmailService.emails.send({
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
          if (result.sent) return { sent: true };
          if (result.reason === 'daily_bulk_budget') {
            if (overflow === 'gmail') return sendOnGmail(message);
            throw new QuotaExceededError('Daily bulk email budget reached');
          }
          return undefined;
        } catch (err: any) {
          const errorText = String(err?.message ?? '');
          // Resend's own daily or monthly allowance is used up: same choice as the bulk budget.
          if (/(daily|monthly)[^.]*quota|quota[^.]*exceeded/i.test(errorText)) {
            if (overflow === 'gmail') return sendOnGmail(message);
            throw new QuotaExceededError('Resend sending quota reached');
          }
          const rateLimited = /too many requests|rate.?limit/i.test(errorText);
          if (!rateLimited || attempt >= RATE_LIMIT_RETRY_MS.length) throw err;
          await subscriberEmailBackoff.sleep(RATE_LIMIT_RETRY_MS[attempt]);
        }
      }
    },
  },
};
