/**
 * accountWatchCron: keeps the address blocks current, and once an hour logs that the watch is running. If the line
 * "[accountWatch] ok" is missing from the server log for two hours, the watch has stopped.
 */
import cron from 'node-cron';
import { watchedNow } from '../middleware/accountWatch';
import { blockedSourceCount, loadSourceBlocks } from '../services/quarantineService';
import { cronGuard } from '../utils/cronGuard';

const reload = (): void => {
  loadSourceBlocks().catch((err) => console.error('[accountWatch] could not read the address blocks:', err));
};
reload();
cron.schedule('*/5 * * * *', reload);

cron.schedule('17 * * * *', cronGuard({ jobName: 'accountWatch' }, async () => {
  const ready = await loadSourceBlocks();
  const mode = ready && process.env.ACCOUNT_WATCH_OBSERVE_ONLY !== '1' ? 'acting' : 'observing';
  console.log(`[accountWatch] ok mode=${mode} watching=${watchedNow()} blocked=${blockedSourceCount()}`);
}));
