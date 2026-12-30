import cron from 'node-cron';
import { cronGuard } from '../utils/cronGuard';
import { prisma } from '../lib/prisma';
import { buildEmail } from '../services/emailTemplateService';
import {
  processBatchTierLapses,
  queueTierLapseWarnings,
  markTierLapseWarning,
} from '../services/tierLapseService';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { bulkEmailEnabled } from '../utils/bulkEmailGate';
import { suppressionService } from '../services/suppressionService';
import { escapeHtml } from '../utils/htmlEscape';

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://finda.sale';
const FROM_EMAIL = process.env.RESEND_FROM_EMAIL || 'FindA.Sale <noreply@finda.sale>';

/**
 * Send tier-lapse warning email to an organizer
 */
const sendTierLapseWarningEmail = async (
  email: string,
  name: string,
  tierName: string,
  daysUntilLapse: number
): Promise<void> => {
  const billingUrl = `${FRONTEND_URL}/organizer/subscription`; // 2026-09-29: was /organizer/billing, a page that does not exist

  const html = buildEmail({
    preheader: `Your ${tierName} subscription expires in ${daysUntilLapse} days`,
    headline: `Your ${tierName} subscription expires soon`,
    body: `<p>Hi ${escapeHtml(name)},</p><p>Your FindA.Sale <strong>${tierName}</strong> subscription will expire in <strong>${daysUntilLapse} day${daysUntilLapse > 1 ? 's' : ''}</strong>.</p><p>When your subscription expires, you'll be downgraded to SIMPLE tier and will lose access to PRO/TEAMS features.</p><p>To keep your subscription active, reactivate it now or update your payment method.</p>`,
    ctaText: 'Reactivate Subscription',
    ctaUrl: billingUrl,
    footerNote: `Or visit: ${billingUrl}`,
  });

  try {
    if (await suppressionService.isHardSuppressed(email)) {
      console.log(`[TierLapse] Skipping suppressed address: ${email}`);
      return;
    }
    await transactionalEmailService.emails.send({
      from: FROM_EMAIL,
      to: email,
      subject: `Action needed: Your ${tierName} subscription expires in ${daysUntilLapse} days`,
      html,
    });
    console.log(`✓ Tier-lapse warning email sent to ${email}`);
  } catch (err) {
    console.error(`✗ Failed to send tier-lapse warning email to ${email}:`, err);
    throw err;
  }
};

/**
 * Send "your subscription has lapsed" email — the actual-lapse counterpart to
 * sendTierLapseWarningEmail below. Notification-gap fix (S1195 sweep continuation,
 * 2026-08-08): processBatchTierLapsesJob previously only console.log'd a successful
 * downgrade -- the organizer who had already received the "expires in N days" warning
 * a week (GRACE_DAYS) earlier was never told the downgrade actually happened. Mirrors
 * sendTierLapseWarningEmail's template shape so the two emails read as one continuous
 * story rather than two unrelated system messages.
 */
const sendTierLapsedEmail = async (
  email: string,
  name: string,
  previousTier: string
): Promise<void> => {
  const billingUrl = `${FRONTEND_URL}/organizer/subscription`; // 2026-09-29: was /organizer/billing, a page that does not exist

  const html = buildEmail({
    preheader: `Your ${previousTier} subscription has ended`,
    headline: 'Your subscription has lapsed',
    body: `<p>Hi ${escapeHtml(name)},</p><p>Your FindA.Sale <strong>${previousTier}</strong> subscription has ended, and your account has been downgraded to <strong>SIMPLE</strong> tier.</p><p>You've lost access to ${previousTier}-only features (lower platform fees, higher photo and auto tag limits, automatic markdown cycles, and team member seats). Your existing sales and items are unaffected, and your markdown cycle settings are kept.</p><p>You can reactivate ${previousTier} at any time to restore full access.</p>`,
    ctaText: 'Reactivate Subscription',
    ctaUrl: billingUrl,
    footerNote: `Or visit: ${billingUrl}`,
  });

  try {
    if (await suppressionService.isHardSuppressed(email)) {
      console.log(`[TierLapse] Skipping suppressed address for lapse email: ${email}`);
      return;
    }
    await transactionalEmailService.emails.send({
      from: FROM_EMAIL,
      to: email,
      subject: 'Your FindA.Sale subscription has lapsed',
      html,
    });
    console.log(`✓ Tier-lapsed email sent to ${email}`);
  } catch (err) {
    console.error(`✗ Failed to send tier-lapsed email to ${email}:`, err);
    // Fail open: a failed notification email must not fail the downgrade itself,
    // which has already been committed to the DB by processTierLapse() at this point.
  }
};

/**
 * Daily task 1: Process batch tier lapses (11 PM UTC / 3 PM EST)
 * Catches any subscriptions that expired without firing a webhook
 */
export const processBatchTierLapsesJob = async (): Promise<void> => {
  console.log('[TierLapse] Starting batch tier lapse processing job...');

  try {
    const results = await processBatchTierLapses();

    console.log(
      `[TierLapse] Batch job complete. Processed: ${results.length}, Success: ${results.filter(r => r.status === 'success').length}, Errors: ${results.filter(r => r.status === 'error').length}`
    );

    // Log detailed results + notify organizers whose tier just actually lapsed
    for (const result of results) {
      if (result.status === 'success') {
        console.log(
          `[TierLapse] ✓ Tier lapsed for ${result.email}: tier now ${result.tier}`
        );
        // Only notify when this was an actual downgrade FROM a paid tier -- a
        // SIMPLE-tier subscription "lapsing" (e.g. a trial of a free tier expiring,
        // or a re-run finding nothing to change) has no PRO/TEAMS features to lose
        // and would produce a nonsensical "your SIMPLE subscription has ended,
        // downgraded to SIMPLE" email.
        if (result.previousTier && result.previousTier !== 'SIMPLE') {
          await sendTierLapsedEmail(
            result.email,
            result.organizerName || 'Organizer',
            result.previousTier
          );
        }
      } else {
        console.error(
          `[TierLapse] ✗ Failed to lapse ${result.email}: ${result.error}`
        );
      }
    }
  } catch (err) {
    console.error('[TierLapse] Batch job failed:', err);
    throw err;
  }
};

/**
 * Daily task 2: Queue and send tier-lapse warnings (8 AM UTC / 12 AM EST)
 * Sends emails 7 days before trial/subscription expiry
 */
export const queueTierLapseWarningsJob = async (): Promise<void> => {
  console.log('[TierLapse] Starting tier-lapse warning queue job...');

  try {
    const warnings = await queueTierLapseWarnings();

    console.log(
      `[TierLapse] Found ${warnings.length} subscriptions approaching lapse`
    );

    if (warnings.length === 0) {
      console.log('[TierLapse] No tier-lapse warnings to send, job complete');
      return;
    }

    let sent = 0;
    let errors = 0;

    // Send warning emails and mark as warned
    for (const warning of warnings) {
      try {
        const daysUntilLapse = warning.trialEndsAt
          ? Math.ceil(
              (warning.trialEndsAt.getTime() - Date.now()) / (1000 * 60 * 60 * 24)
            )
          : 7;

        await sendTierLapseWarningEmail(
          warning.email,
          warning.organizerName || 'Organizer',
          warning.tier,
          daysUntilLapse
        );

        // Mark warning as sent
        await markTierLapseWarning(warning.subscriptionId);

        sent++;
      } catch (err) {
        console.error(
          `[TierLapse] Failed to send warning for subscription ${warning.subscriptionId}:`,
          err
        );
        errors++;
      }
    }

    console.log(
      `[TierLapse] Warning job complete. Sent: ${sent}, Errors: ${errors}`
    );
  } catch (err) {
    console.error('[TierLapse] Warning job failed:', err);
    throw err;
  }
};

// Run batch lapse processing daily at 11 PM UTC (3 PM EST)
// Cron format: minute hour day-of-month month day-of-week
cron.schedule('0 23 * * *', cronGuard({ jobName: 'tierLapseJob' }, async () => {
  console.log('[TierLapse] Running batch tier lapse processing job...');
  await processBatchTierLapsesJob();
  console.log('[TierLapse] Batch tier lapse processing job completed successfully');
}));

// Run tier-lapse warning queue daily at 8 AM UTC (12 AM EST)
cron.schedule('0 8 * * *', cronGuard({ jobName: 'tierLapseJob' }, async () => {
  if (!bulkEmailEnabled()) { console.log('[tierLapseJob] Skipped — bulk email disabled (BULK_EMAIL_ENABLED!=true)'); return; }
  console.log('[TierLapse] Running tier-lapse warning queue job...');
  await queueTierLapseWarningsJob();
  console.log('[TierLapse] Tier-lapse warning queue job completed successfully');
}));
