// CD2 Phase 2: Personalized weekly email recommendations for shoppers
// Sends curated upcoming sale items based on purchase/browse history every Sunday at 6pm

import { prisma } from '../lib/prisma';
import { regionConfig } from '../config/regionConfig';
import { buildEmail } from './emailTemplateService';
import { QuotaExceededError } from '../lib/emailService';
import { subscriberEmailService } from '../lib/subscriberEmailService';
import { suppressionService } from './suppressionService';
import { publicItemWhere } from '../lib/publicSaleGate';
import { escapeHtml, safeHttpsUrl } from '../utils/htmlEscape';
import { datesAreDayOnly, saleTimeZone } from '../utils/saleTimeZone';

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://finda.sale';
// Gap between consecutive weekly-picks sends. The Sunday run mails every active shopper back to back;
// Gmail's per-user per-minute quota (Sentry FINDASALE-NODEJS-9S, 86 events since 2026-10-25) dropped ~40
// recipients a week. 600 ms keeps the run well under the per-minute cost limit (1,000 recipients ~ 10 min).
export const WEEKLY_PICKS_SEND_INTERVAL_MS = 600;
// Items per Sunday email. Kept short: in Yahoo inbox tests the longer picture-heavy version was filed as spam more often.
export const WEEKLY_PICKS_ITEM_COUNT = 3;
export const weeklySendPacing = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };


interface WeeklyPickItem {
  id: string;
  title: string;
  price?: number;
  category?: string;
  photoUrls?: string[];
  saleName: string;
  saleStartDate: Date;
  saleEndDate: Date;
  saleIsOngoing: boolean;
  saleTimeZone: string;
  saleDatesAreDayOnly: boolean;
  saleCity: string;
  saleId: string;
}

// Extract category preferences from user's recent purchase/favorite history
const extractCategoryPreferences = async (userId: string): Promise<Set<string>> => {
  const recentPurchases = await prisma.purchase.findMany({
    where: { userId },
    take: 30,
    orderBy: { createdAt: 'desc' },
    include: { item: { select: { category: true } } },
  });

  const recentFavorites = await prisma.favorite.findMany({
    where: { userId },
    take: 20,
    orderBy: { createdAt: 'desc' },
    include: { item: { select: { category: true } } },
  });

  const categories = new Set<string>();
  recentPurchases.forEach((p) => {
    if (p.item?.category) categories.add(p.item.category);
  });
  recentFavorites.forEach((f) => {
    if (f.item?.category) categories.add(f.item.category);
  });

  return categories;
};

// Build personalized picks for a shopper based on their history
const buildPersonalizedPicks = async (
  upcomingSales: any[],
  userCategories: Set<string>,
  limit: number = 8
): Promise<WeeklyPickItem[]> => {
  const picks: WeeklyPickItem[] = [];

  // Sales about to start come first (nearest first), then sales already running (ending soonest first,
  // permanent storefronts last), so a storefront cannot crowd out a sale with a date.
  const now = Date.now();
  const rank = (s: any): [number, number] => {
    const start = new Date(s.startDate).getTime();
    if (start >= now) return [0, start];
    return s.isOngoing ? [2, start] : [1, new Date(s.endDate).getTime()];
  };
  const sortedSales = [...upcomingSales].sort((a, b) => {
    const [ga, ta] = rank(a);
    const [gb, tb] = rank(b);
    return ga - gb || ta - tb;
  });

  for (const sale of sortedSales) {
    if (picks.length >= limit) break;

    // Prioritize items in user's preferred categories
    const itemsForSale = (sale.items || []).sort((a: any, b: any) => {
      const aCategoryMatch = userCategories.has(a.category);
      const bCategoryMatch = userCategories.has(b.category);
      if (aCategoryMatch && !bCategoryMatch) return -1;
      if (!aCategoryMatch && bCategoryMatch) return 1;
      return 0;
    });

    for (const item of itemsForSale) {
      if (picks.length >= limit) break;
      const photoUrl = item.photoUrls?.[0];
      picks.push({
        id: item.id,
        title: item.title || 'Sale Item',
        price: item.price,
        category: item.category,
        photoUrls: photoUrl ? [photoUrl] : undefined,
        saleName: sale.title || 'Sale',
        saleStartDate: new Date(sale.startDate),
        saleEndDate: new Date(sale.endDate),
        saleIsOngoing: !!sale.isOngoing,
        saleTimeZone: saleTimeZone(sale.state, sale.organizer?.timezone),
        saleDatesAreDayOnly: datesAreDayOnly(sale),
        saleCity: sale.city || regionConfig.city,
        saleId: sale.id,
      });
    }
  }

  return picks;
};

/** When the sale is on, in its own time zone. A start in the past reads as running, never as "Today". */
export const formatPickDate = (
  sale: Pick<WeeklyPickItem, 'saleStartDate' | 'saleEndDate' | 'saleIsOngoing' | 'saleTimeZone' | 'saleDatesAreDayOnly'>,
  now: Date = new Date(),
): string => {
  // A date with no time of day stays in UTC: shifting it into a US zone would show the day before.
  const zone = sale.saleDatesAreDayOnly ? 'UTC' : sale.saleTimeZone;
  const dayKey = (d: Date, timeZone: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const label = (d: Date, timeZone: string) => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone });
  const today = dayKey(now, sale.saleTimeZone);
  const startDay = dayKey(sale.saleStartDate, zone);
  const daysUntil = Math.round((Date.parse(startDay) - Date.parse(today)) / 86400000);

  // A day with no time starts at its midnight UTC, which is still the evening before at the sale.
  if (sale.saleDatesAreDayOnly ? daysUntil <= 0 : sale.saleStartDate.getTime() <= now.getTime()) {
    if (sale.saleIsOngoing) return 'Open now';
    return dayKey(sale.saleEndDate, zone) === today ? 'On now, ends today' : `On now through ${label(sale.saleEndDate, zone)}`;
  }
  if (daysUntil === 0) return `${label(sale.saleStartDate, zone)} (Today)`;
  if (daysUntil === 1) return `${label(sale.saleStartDate, zone)} (Tomorrow)`;
  return `${label(sale.saleStartDate, zone)} (In ${daysUntil} days)`;
};

// Build HTML email using the FindA.Sale design system
export const buildEmailHtml = (name: string, picks: WeeklyPickItem[], unsubToken: string): string => {
  const itemCardsHtml = picks.map((item) => {
    const price = item.price ? item.price : 0; // Item.price is dollars (Float), not cents
    const priceStr = price > 0 ? `$${price.toFixed(2)}` : '';
    const photoUrl = safeHttpsUrl(item.photoUrls?.[0]);
    const photoHtml = photoUrl
      ? `<img src="${escapeHtml(photoUrl)}" alt="${escapeHtml(item.title)}" style="width:100%; max-height:160px; object-fit:cover; border-radius:6px; margin-bottom:10px; display:block;" />`
      : '';
    return `
<div style="border:1px solid #E8E2D8; border-radius:8px; padding:14px; margin-bottom:12px; background:#ffffff;">
  ${photoHtml}
  <div style="font-weight:600; font-size:15px; color:#1A1814; margin-bottom:4px;">${escapeHtml(item.title)}</div>
  ${priceStr ? `<div style="color:#C8552B; font-weight:700; font-size:16px; margin-bottom:4px;">${priceStr}</div>` : ''}
  ${item.category ? `<div style="color:rgba(26,24,20,0.62); font-size:13px; margin-bottom:6px;">${escapeHtml(item.category)}</div>` : ''}
  <div style="color:rgba(26,24,20,0.62); font-size:12px; margin-bottom:10px;">${escapeHtml(item.saleName)} &middot; ${escapeHtml(item.saleCity)} &middot; ${formatPickDate(item)}</div>
  <a href="${FRONTEND_URL}/items/${item.id}" style="display:inline-block; padding:6px 14px; background-color:#C8552B; color:#ffffff; border-radius:6px; text-decoration:none; font-size:13px; font-weight:600;">View Item</a>
</div>`;
  }).join('');

  const priceMin = picks.some(p => p.price) ? Math.min(...picks.filter(p => p.price).map(p => p.price!)) : 0;
  const priceMax = picks.some(p => p.price) ? Math.max(...picks.filter(p => p.price).map(p => p.price!)) : 0;
  const priceRange = picks.some(p => p.price) ? ` Prices from $${priceMin.toFixed(0)} to $${priceMax.toFixed(0)}.` : '';

  return buildEmail({
    preheader: `${picks.length} sale find${picks.length !== 1 ? 's' : ''} this week picked for you.`,
    headline: `Your picks this week, ${name}.`,
    body: `
<p style="margin:0 0 16px; color:rgba(26,24,20,0.62);">
  We found <strong>${picks.length} item${picks.length !== 1 ? 's' : ''}</strong> across this week's sales that match what you've been looking at.${priceRange} First dibs goes quickly.
</p>
${itemCardsHtml}
    `,
    ctaText: 'Browse all sales',
    ctaUrl: FRONTEND_URL,
    unsubLabel: 'Unsubscribe from weekly picks',
    unsubUrl: `${FRONTEND_URL}/unsubscribe?token=${unsubToken}`,
  });
};

// Send weekly picks email to a single user
const sendWeeklyPicksEmail = async (email: string, userId: string, name: string, picks: WeeklyPickItem[]): Promise<void> => {
  const { generateUnsubscribeToken } = await import('../controllers/unsubscribeController');
  const unsubToken = await generateUnsubscribeToken(userId, 'weekly');
  const html = buildEmailHtml(name, picks, unsubToken);

  try {
    await subscriberEmailService.emails.send({
      to: email,
      subject: `${picks.length} New Sale Find${picks.length !== 1 ? 's' : ''} This Week`,
      html,
      jobName: 'weeklyEmailService',
      // Reuse the token already generated above for the in-body link -- the
      // RFC 8058 header previously had no listUnsubscribe passed at all here,
      // so it fell back to emailService's generic, non-functional default.
      listUnsubscribe: `<mailto:unsubscribe@finda.sale?subject=unsubscribe>, <${FRONTEND_URL}/api/unsubscribe?token=${unsubToken}>`,
    });
    console.log(`✓ Weekly picks email sent to ${email}`);
  } catch (err) {
    console.error(`✗ Failed to send weekly picks email to ${email}:`, err);
    throw err;
  }
};

// Main job: send weekly emails to all active shoppers
export const sendWeeklyEmails = async (): Promise<void> => {
  console.log('[WeeklyEmail] Starting weekly shopper email job...');

  try {
    // Get users active in last 30 days (at least one purchase, favorite, or profile update)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const activeUsers = await prisma.user.findMany({
      where: {
        role: 'USER', // Only regular shoppers, not organizers
        updatedAt: { gte: thirtyDaysAgo },
        // Only addresses their owner has confirmed: unconfirmed ones may be mistyped, dead or not theirs
        emailVerified: true,
      },
      select: {
        id: true,
        email: true,
        name: true,
        notificationPrefs: true,
      },
    });

    console.log(`[WeeklyEmail] Found ${activeUsers.length} active users to email`);

    // VOLUME FUSE (May 18 2026 organizer-digest incident, same-pattern hardening):
    // the Google Workspace sending account caps at 2,000 emails/day; no single job
    // may be able to exceed 1,000 sends/run. If the active-shopper list legitimately
    // grows past this, raise the cap deliberately alongside a sending-infra upgrade.
    const MAX_WEEKLY_EMAIL_RECIPIENTS = 1000;
    if (activeUsers.length > MAX_WEEKLY_EMAIL_RECIPIENTS) {
      console.error(
        `[WeeklyEmail] VOLUME FUSE TRIPPED: query matched ${activeUsers.length} users ` +
        `(limit ${MAX_WEEKLY_EMAIL_RECIPIENTS}). Aborting without sending — verify the ` +
        `recipient query has not regressed before raising the cap.`
      );
      return;
    }

    // Get upcoming sales in next 14 days with items
    const twoWeeksFromNow = new Date();
    twoWeeksFromNow.setDate(twoWeeksFromNow.getDate() + 14);

    const runAt = new Date();
    // 2026-10-13: weekly picks never include an item still in an early-access / rarity / Legendary window
    // (one shared list for every recipient, so the public / no-early-access rule applies).
    const pickableItem = { AND: [{ status: 'AVAILABLE' }, publicItemWhere(runAt)] };
    // Sales starting in the next 14 days, plus those already running (including permanent storefronts).
    // Only sales with something to show are loaded: most published sales are directory listings without items.
    const upcomingSales = await prisma.sale.findMany({
      where: {
        status: 'PUBLISHED',
        deletedAt: null,
        items: { some: pickableItem },
        OR: [
          { startDate: { gte: runAt, lte: twoWeeksFromNow } },
          { startDate: { lt: runAt }, OR: [{ isOngoing: true }, { endDate: { gte: runAt } }] },
        ],
      },
      include: {
        organizer: { select: { timezone: true } },
        items: {
          where: pickableItem,
          take: 50,
          select: { id: true, title: true, price: true, category: true, photoUrls: true },
        },
      },
      orderBy: { startDate: 'asc' },
    });

    console.log(`[WeeklyEmail] Found ${upcomingSales.length} upcoming sales`);

    if (upcomingSales.length === 0) {
      console.log('[WeeklyEmail] No upcoming sales found, skipping email sends');
      return;
    }

    let sent = 0;
    let errors = 0;

    // Send personalized emails to each user
    for (const user of activeUsers) {
      try {
        // Opt-out check: notificationPrefs.emailWeeklyDigest === false means explicit opt-out.
        // null/undefined/true all mean opted-in (conservative default).
        const prefs = (user.notificationPrefs as Record<string, unknown> | null) ?? {};
        if (prefs['emailWeeklyDigest'] === false) {
          console.log(`[WeeklyEmail] Skipped ${user.email} — opted out of weekly digest`);
          continue;
        }

        // Suppression check: covers hard bounces, soft bounces, complaints, and manual opt-outs
        // from the outreach pipeline (shared EmailSuppression table).
        const isSuppressed = await suppressionService.isSuppressed(user.email);
        if (isSuppressed) {
          console.log(`[WeeklyEmail] Skipped ${user.email} — suppressed (bounce/complaint/opt-out)`);
          continue;
        }

        // Extract category preferences from user's history
        const userCategories = await extractCategoryPreferences(user.id);

        // Build personalized picks
        const picks = await buildPersonalizedPicks(upcomingSales, userCategories, WEEKLY_PICKS_ITEM_COUNT);

        // Skip users with no relevant items
        if (picks.length === 0) {
          console.log(`[WeeklyEmail] No relevant items for ${user.email}, skipping`);
          continue;
        }

        // Send email
        await sendWeeklyPicksEmail(user.email, user.id, user.name || 'Shopper', picks);
        sent++;
        // Pace the run: one send every WEEKLY_PICKS_SEND_INTERVAL_MS, not a burst.
        await weeklySendPacing.sleep(WEEKLY_PICKS_SEND_INTERVAL_MS);
      } catch (err) {
        console.error(`[WeeklyEmail] Failed to send to ${user.email}:`, err);
        errors++;
        // The daily sending quota is gone: every remaining recipient would fail the same way, so stop
        // instead of grinding through the rest of the list.
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof QuotaExceededError || /daily user sending|sending limit exceeded/i.test(msg)) {
          console.error(`[WeeklyEmail] Sending quota exhausted — stopping the run after ${sent} sent (${activeUsers.length - sent - errors} not attempted).`);
          break;
        }
      }
    }

    console.log(
      `[WeeklyEmail] Job complete. Sent: ${sent}, Skipped: ${activeUsers.length - sent - errors}, Errors: ${errors}`
    );
  } catch (err) {
    console.error('[WeeklyEmail] Job failed:', err);
    throw err;
  }
};
