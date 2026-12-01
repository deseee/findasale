import cron from 'node-cron';
import { cronGuard } from '../utils/cronGuard';
import { sendDigestConfirmReminders } from '../services/weekendDigestSignupService';

/**
 * Weekend sales email: one reminder to signups still unconfirmed a day after signing up (2026-12-01).
 * Hourly at :41. Each signup gets at most one reminder, only while it is still unconfirmed
 * (see sendDigestConfirmReminders).
 */
export function scheduleWeekendDigestReminderCron(): void {
  cron.schedule(
    '41 * * * *',
    cronGuard({ jobName: 'weekendDigestReminderJob' }, async () => {
      await sendDigestConfirmReminders();
    })
  );
  console.log('[weekendDigestReminderJob] Registered cron (hourly at :41)');
}
