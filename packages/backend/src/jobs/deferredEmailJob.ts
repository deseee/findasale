// Sends mail saved when the daily bulk email budget was used up (services/deferredEmailService).
// Hourly through the US daytime, so carried-over mail goes out the next morning, not overnight.

import cron from 'node-cron';
import { cronGuard } from '../utils/cronGuard';
import { sendDeferredEmails } from '../services/deferredEmailService';

cron.schedule('20 13-23 * * *', cronGuard({ jobName: 'deferredEmailJob' }, async () => {
  try {
    const { sent, failed } = await sendDeferredEmails();
    if (sent || failed) console.log(`[deferredEmailJob] ${sent} sent, ${failed} need review`);
  } catch (error) {
    console.error('[deferredEmailJob] Failed:', error);
  }
}));
