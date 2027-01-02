// Phase 30: Weekly curator email
// Runs every Monday at 8 AM — sends followers a digest of upcoming sales
// for each organizer they follow.

import cron from 'node-cron';
import { prisma } from '../lib/prisma';
import { cronGuard } from '../utils/cronGuard';
import { regionConfig } from '../config/regionConfig';
import { subscriberEmailService } from '../lib/subscriberEmailService';
import { bulkEmailEnabled } from '../utils/bulkEmailGate';
import { suppressionService } from '../services/suppressionService';
import { escapeHtml } from '../utils/htmlEscape';
import { formatSaleDateRange } from '../utils/saleTimeZone';
import { isDateUnconfirmed } from '../lib/dateUnconfirmed';

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://finda.sale';

// ─── Email template ──────────────────────────────────────────────────────────────────────────────────────────────────

interface UpcomingSale {
  id: string;
  title: string;
  city: string;
  state: string;
  startDate: Date;
  endDate: Date;
  sourceName: string | null;
  isOngoing: boolean;
  scrapedMetadata?: unknown;
}

const buildDigestHtml = (
  organizer: { name: string; timezone: string | null },
  sales: UpcomingSale[],
  unsubToken: string
): string => {
  const organizerName = organizer.name;

  const saleRows = sales
    .map(
      (s) => `
      <tr>
        <td style="padding: 14px 0; border-bottom: 1px solid #e8e0d8;">
          <a href="${FRONTEND_URL}/sales/${s.id}"
             style="font-size:15px; font-weight:600; color:#1a1a1a; text-decoration:none;">
            ${escapeHtml(s.title)}
          </a><br/>
          <span style="font-size:13px; color:#6b5f52;">
            📍 ${escapeHtml(s.city)}, ${escapeHtml(s.state)} &nbsp;·&nbsp;
            ${s.isOngoing ? 'Always open' : formatSaleDateRange({ ...s, organizer })}
            ${isDateUnconfirmed(s.scrapedMetadata) ? '<br/>Check date with organizer' : ''}
          </span>
        </td>
        <td style="padding:14px 0; border-bottom:1px solid #e8e0d8; text-align:right; white-space:nowrap;">
          <a href="${FRONTEND_URL}/sales/${s.id}"
             style="background:#d97706; color:#fff; padding:8px 16px; border-radius:6px;
                    text-decoration:none; font-size:13px; font-weight:600;">
            View Sale
          </a>
        </td>
      </tr>`
    )
    .join('');

  return `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0; padding:0; background:#f9f7f4; font-family:Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f7f4; padding:32px 16px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0"
               style="background:#ffffff; border-radius:12px; overflow:hidden;
                      box-shadow:0 1px 4px rgba(0,0,0,.08);">

          <!-- Header -->
          <tr>
            <td style="background:#d97706; padding:24px 32px;">
              <span style="font-size:22px; font-weight:700; color:#fff;">FindA.Sale</span>
              <p style="margin:6px 0 0; font-size:14px; color:#fde68a;">
                Weekly picks from ${escapeHtml(organizerName)}
              </p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:28px 32px;">
              <p style="font-size:16px; color:#3d342a; margin:0 0 20px;">
                Here are the upcoming sales from
                <strong>${escapeHtml(organizerName)}</strong> this week:
              </p>

              <table width="100%" cellpadding="0" cellspacing="0">
                ${saleRows}
              </table>

              <p style="margin:28px 0 0; font-size:14px; color:#6b5f52;">
                Want to see all sales in ${regionConfig.city}?
                <a href="${FRONTEND_URL}"
                   style="color:#d97706; text-decoration:underline;">Browse FindA.Sale →</a>
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:20px 32px; background:#f9f7f4; border-top:1px solid #e8e0d8;">
              <p style="font-size:12px; color:#9e8f82; margin:0;">
                You're receiving this because you follow ${escapeHtml(organizerName)} on FindA.Sale.<br/>
                <a href="${FRONTEND_URL}/unsubscribe?token=${unsubToken}"
                   style="color:#9e8f82;">Unsubscribe</a>
              </p>
              <p style="font-size:11px; color:#c4b8ab; margin:8px 0 0;">
                ${process.env.OUTREACH_PHYSICAL_ADDRESS || '219 E Michigan Ave, Suite F, Paw Paw, MI 49079'}
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};

// ─── Core logic ───────────────────────────────────────────────────────────────────────────────────────────────────

export const sendWeeklyCuratorDigest = async (): Promise<void> => {
  const now = new Date();
  const sevenDaysOut = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  // Find all organizers that have:
  //  - at least one follower with notifyEmail = true
  //  - at least one upcoming PUBLISHED sale in the next 7 days
  const organizers = await prisma.organizer.findMany({
    where: {
      followers: { some: { notifyEmail: true } },
      sales: {
        some: {
          status: 'PUBLISHED',
          deletedAt: null,
          startDate: { gte: now, lte: sevenDaysOut },
        },
      },
    },
    include: {
      user: { select: { name: true } },
      followers: {
        where: { notifyEmail: true },
        include: {
          user: { select: { email: true, notificationPrefs: true } },
        },
      },
      sales: {
        where: {
          status: 'PUBLISHED',
          deletedAt: null,
          startDate: { gte: now, lte: sevenDaysOut },
        },
        orderBy: { startDate: 'asc' },
        select: { id: true, title: true, city: true, state: true, startDate: true, endDate: true, sourceName: true, isOngoing: true, scrapedMetadata: true },
      },
    },
  });

  // VOLUME FUSE (May 18 2026 organizer-digest incident, same-pattern hardening):
  // recipients here are real followers (Follow.notifyEmail=true), so scraped orgs
  // can't be swept in — but follower volume is unbounded. The Google Workspace
  // account caps at 2,000 sends/day; no job may exceed 1,000 sends/run. Abort
  // entirely rather than partially sending so a re-run doesn't double-send.
  const MAX_CURATOR_SENDS = 1000;
  const prospectiveSends = organizers.reduce(
    (total, o) => total + (o.sales.length ? o.followers.filter(f => f.user?.email).length : 0),
    0
  );
  if (prospectiveSends > MAX_CURATOR_SENDS) {
    console.error(
      `✗ Curator digest VOLUME FUSE TRIPPED: ${prospectiveSends} prospective sends ` +
      `(limit ${MAX_CURATOR_SENDS}). Aborting without sending — verify recipient growth ` +
      `is legitimate before raising the cap.`
    );
    return;
  }

  let sentCount = 0;

  for (const organizer of organizers) {
    if (!organizer.sales.length || !organizer.followers.length) continue;

    const organizerName =
      organizer.businessName ||
      organizer.user.name;

    for (const follow of organizer.followers) {
      const recipientEmail = follow.user?.email;
      const recipientId = follow.userId;
      if (!recipientEmail) continue;
      // The unsubscribe link in this mail switches this preference off.
      if ((follow.user.notificationPrefs as Record<string, unknown> | null)?.emailNewSalesFromFollowed === false) continue;

      if (await suppressionService.isSuppressed(recipientEmail)) {
        console.log(`[curatorEmailJob] Skipping suppressed recipient: ${recipientEmail}`);
        continue;
      }

      try {
        const { generateUnsubscribeToken } = await import('../controllers/unsubscribeController');
        const unsubToken = await generateUnsubscribeToken(recipientId, 'newSales'); // FIX (findasale-hacker 2026-09-05): 'emailNewSalesFromFollowed' is a TYPE_TO_PREF_MAP *value*, not a key -- always 400'd on click. 'newSales' is the correct key.
        const html = buildDigestHtml({ name: organizerName, timezone: organizer.timezone }, organizer.sales, unsubToken);

        await subscriberEmailService.emails.send({
          to: recipientEmail,
          subject: `This week from ${organizerName} on FindA.Sale`,
          html,
          jobName: 'curatorEmailJob',
          listUnsubscribe: `<mailto:unsubscribe@finda.sale?subject=unsubscribe>, <${FRONTEND_URL}/api/unsubscribe?token=${unsubToken}>`,
        });
        sentCount++;
      } catch (err) {
        console.error(`✗ Curator digest failed → ${recipientEmail}:`, err);
      }
    }
  }

  console.log(`✓ Weekly curator digest: sent ${sentCount} emails across ${organizers.length} organizers`);
};

// ─── Schedule: every Monday at 8 AM ───────────────────────────────────────────────────────────────────────────────────

cron.schedule('0 8 * * 1', cronGuard({ jobName: 'curatorEmailJob' }, async () => {
  if (!bulkEmailEnabled()) { console.log('[curatorEmailJob] Skipped — bulk email disabled (BULK_EMAIL_ENABLED!=true)'); return; }
  console.log('📧 Running weekly curator email digest…');
  await sendWeeklyCuratorDigest();
}));
