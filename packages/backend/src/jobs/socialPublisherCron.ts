import cron from 'node-cron';
import { cronGuard } from '../utils/cronGuard';
import { publishDuePosts } from '../services/social/socialPublisherService';
import { keepAlive } from '../services/social/tokenStore';
import { getPublisher } from '../services/social/platforms';

const KEEP_ALIVE_PLATFORMS = ['INSTAGRAM', 'THREADS', 'BLUESKY'] as const;

/** Renew idle tokens before they lapse. One platform failing never blocks another. */
async function keepTokensAlive(): Promise<void> {
  const failures: string[] = [];
  for (const platform of KEEP_ALIVE_PLATFORMS) {
    const publisher = getPublisher(platform);
    if (!publisher) continue;
    try {
      await keepAlive(platform, publisher.refresh);
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (failures.length) throw new Error(failures.join('; '));
}

/**
 * Social publisher cron (ADR-077 §3).
 *
 * Every 10 minutes, publishes any SocialPost rows whose scheduledFor has arrived.
 * The engine acts ONLY on DB rows derived from an APPROVED markdown item — it never
 * parses markdown at send-time (the human approval gate is upstream, ADR-077 §3).
 *
 * Wrapped in cronGuard so failures land in Sentry monitors exactly like the other
 * ~40 jobs. alertThreshold surfaces a warning after 3 consecutive failed runs.
 */
export function scheduleSocialPublisherCron(): void {
  cron.schedule(
    '8,18,28,38,48,58 * * * *', // staggered off reservationExpiryJob's */10 2026-08-04 cost-optimization batch
    cronGuard(
      { jobName: 'socialPublisher', alertThresholdConsecutiveFailures: 3 },
      async () => {
        await publishDuePosts(new Date());
      }
    )
  );

  cron.schedule(
    '23 9 * * *',
    cronGuard({ jobName: 'socialTokenKeepAlive', alertThresholdConsecutiveFailures: 1 }, keepTokensAlive)
  );

  console.log('[social-publisher-cron] Registered social publisher cron (every 10 minutes)');
}
