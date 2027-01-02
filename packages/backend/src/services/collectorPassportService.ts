/**
 * Feature #45: Collector Passport Service
 *
 * Manages identity-based collection tracking. Shoppers define what they collect
 * (keywords + categories) and get personalized alerts when matching items appear
 * in new sales.
 *
 * Fire-and-forget pattern: checkPassportMatchForNewSale() never blocks sale publishing.
 * Errors are caught and logged but never thrown back to caller.
 */

import { prisma } from '../lib/prisma';
import { HUNT_PASS_SELECT } from '../lib/huntPass';
import { RANK_SELECT, withHeldRank, shownXp } from '../lib/explorerRank';
import { publicItemWhere } from '../lib/publicSaleGate';
import { PUBLIC_ITEM_FILTER } from '../helpers/itemQueries';
import { visibleItemsForRecipient } from '../lib/messageSaleLocation';
import { sendPushNotification } from '../utils/webpush';
import { subscriberEmailService } from '../lib/subscriberEmailService';
import { suppressionService } from './suppressionService';
import { escapeHtml } from '../utils/htmlEscape';


/**
 * Get or create a collector passport for a user
 * Returns empty passport if not yet created
 */
export const getOrCreatePassport = async (userId: string): Promise<any> => {
  // NOTE: Prisma upsert is NOT race-safe — concurrent calls can produce P2002.
  // Fix: catch P2002 and fall back to findUnique (the concurrent create already succeeded).
  try {
    return await prisma.collectorPassport.upsert({
      where: { userId },
      create: {
        userId,
        bio: null,
        specialties: [],
        categories: [],
        keywords: [],
        notifyEmail: true,
        notifyPush: true,
        totalFinds: 0,
        isPublic: true,
      },
      update: {}, // no-op — just return the existing record
    });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      // Race condition: another concurrent call created the record first — just fetch it
      const existing = await prisma.collectorPassport.findUnique({ where: { userId } });
      if (existing) return existing;
    }
    throw err;
  }
};

/**
 * Update a user's collector passport
 * After update, checks if passport is now complete and awards XP if applicable
 */
export const updatePassport = async (
  userId: string,
  data: {
    bio?: string | null;
    specialties?: string[];
    categories?: string[];
    keywords?: string[];
    notifyEmail?: boolean;
    notifyPush?: boolean;
    isPublic?: boolean;
  }
): Promise<any> => {
  // Ensure passport exists first
  await getOrCreatePassport(userId);

  const updated = await prisma.collectorPassport.update({
    where: { userId },
    data: {
      ...(data.bio !== undefined && { bio: data.bio }),
      ...(data.specialties && { specialties: data.specialties }),
      ...(data.categories && { categories: data.categories }),
      ...(data.keywords && { keywords: data.keywords }),
      ...(data.notifyEmail !== undefined && { notifyEmail: data.notifyEmail }),
      ...(data.notifyPush !== undefined && { notifyPush: data.notifyPush }),
      ...(data.isPublic !== undefined && { isPublic: data.isPublic }),
      updatedAt: new Date(),
    },
  });

  // Fire-and-forget: check if passport is now complete and award XP if so
  // This is non-blocking and errors are caught internally
  checkAndAwardPassportCompletion(userId).catch((err) => {
    console.error('[collectorPassport] Error checking passport completion:', err);
  });

  return updated;
};

/**
 * Get a public collector passport by userId
 * Returns 404 if not found or user's passport is private
 * The XP balance is the member's own to see (viewerId), never another visitor's.
 */
export const getPublicPassport = async (userId: string, viewerId?: string): Promise<any> => {
  const passport = await prisma.collectorPassport.findUnique({
    where: { userId },
    select: {
      id: true,
      bio: true,
      specialties: true,
      categories: true,
      totalFinds: true,
      isPublic: true,
      createdAt: true,
      user: {
        select: { id: true, name: true, ...RANK_SELECT },
      },
    },
  });

  if (!passport) return null;

  // Check if public
  if (!passport.isPublic) return null;

  const { guildXp } = passport.user;
  return { ...passport, user: { ...withHeldRank(passport.user), ...(viewerId === userId ? { guildXp: shownXp(guildXp) } : {}) } };
};

/**
 * Match items in a new sale against all collector passports
 * Send email + push notifications to matching collectors
 *
 * Fire-and-forget: Never block sale publishing. Catch all errors.
 */
export const checkPassportMatchForNewSale = async (saleId: string): Promise<void> => {
  try {
    // Fetch all items in the sale
    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      include: {
        items: {
          // 2026-10-13: shopper-visible items only; early-access / rarity / Legendary windows are applied per
          // recipient below, so a match alert never names an item the collector cannot see yet.
          where: PUBLIC_ITEM_FILTER,
          select: {
            id: true,
            title: true,
            category: true,
            tags: true,
            price: true,
            photoUrls: true,
            rarity: true,
            createdAt: true,
            earlyAccessUntil: true,
            isLegendary: true,
            legendaryVisibleAt: true,
          },
        },
        organizer: {
          select: { businessName: true },
        },
      },
    });

    if (!sale || sale.items.length === 0) return;

    // Fetch all collector passports
    const passports = await prisma.collectorPassport.findMany({
      where: {
        OR: [{ notifyEmail: true }, { notifyPush: true }],
      },
      include: {
        user: {
          select: { id: true, email: true, pushSubscriptions: true, ...HUNT_PASS_SELECT },
        },
      },
    });

    if (passports.length === 0) return;
    const now = new Date();

    // Check each passport against items in the sale
    for (const passport of passports) {
      const matchedItems = findMatchingItems(
        visibleItemsForRecipient(sale.items, passport.user, now),
        passport.specialties,
        passport.categories,
        passport.keywords
      );

      if (matchedItems.length === 0) continue;

      // Send notifications
      if (passport.notifyEmail && passport.user.email) {
        sendMatchNotificationEmail(
          passport.user.email,
          passport.user.id,
          matchedItems,
          sale
        ).catch((err) => {
          console.error(
            `[collectorPassport] Failed to send email to ${passport.user.email}:`,
            err
          );
        });
      }

      if (passport.notifyPush && passport.user.pushSubscriptions.length > 0) {
        sendMatchNotificationPush(
          passport.user.id,
          passport.user.pushSubscriptions,
          matchedItems,
          sale
        ).catch((err) => {
          console.error(
            `[collectorPassport] Failed to send push to user ${passport.user.id}:`,
            err
          );
        });
      }
    }
  } catch (error) {
    console.error('[collectorPassport] checkPassportMatchForNewSale failed:', error);
    // Never throw — fire-and-forget
  }
};

/**
 * Find items matching passport specialties, categories, keywords
 * Matching is case-insensitive substring
 */
const findMatchingItems = (
  items: any[],
  specialties: string[],
  categories: string[],
  keywords: string[]
): any[] => {
  return items.filter((item) => {
    // Check category match
    if (categories.length > 0 && item.category) {
      if (categories.includes(item.category)) return true;
    }

    // Check keyword match (case-insensitive substring in title)
    if (keywords.length > 0) {
      const titleLower = item.title.toLowerCase();
      for (const keyword of keywords) {
        if (titleLower.includes(keyword.toLowerCase())) return true;
      }
    }

    // Check specialty match (case-insensitive substring in title or tags)
    if (specialties.length > 0) {
      const titleLower = item.title.toLowerCase();
      const tagsLower = (item.tags || []).map((t: string) => t.toLowerCase());

      for (const specialty of specialties) {
        const specialtyLower = specialty.toLowerCase();
        if (titleLower.includes(specialtyLower)) return true;
        if (tagsLower.some((t: string) => t.includes(specialtyLower))) return true;
      }
    }

    return false;
  });
};

/**
 * Send email notification to collector about matching items
 */
const sendMatchNotificationEmail = async (
  email: string,
  userId: string,
  matchedItems: any[],
  sale: any
): Promise<void> => {
  const itemList = matchedItems
    .slice(0, 5) // Show top 5 in email
    .map((item) => `- ${escapeHtml(item.title)} ($${escapeHtml(item.price ?? 'Contact for price')})`)
    .join('\n');

  const saleUrl = `${process.env.FRONTEND_URL || 'https://findasale.com'}/sales/${sale.id}`;

  // Suppression check
  const suppressed = await suppressionService.isSuppressed(email);
  if (suppressed) {
    console.log(`[collectorPassport] Suppressed: ${email}`);
    return;
  }

  // Real per-user unsubscribe token -- this email previously had NO unsubscribe
  // mechanism at all (not even the generic broken default) and no CAN-SPAM
  // physical address. Type 'all' -- no dedicated notificationPrefs field exists
  // for collector-passport match alerts specifically.
  const { generateUnsubscribeToken } = await import('../controllers/unsubscribeController');
  const unsubToken = await generateUnsubscribeToken(userId, 'all');
  const frontendUrl = process.env.FRONTEND_URL || 'https://finda.sale';
  const unsubUrl = `${frontendUrl}/unsubscribe?token=${unsubToken}`;
  const physicalAddress = process.env.OUTREACH_PHYSICAL_ADDRESS || '219 E Michigan Ave, Suite F, Paw Paw, MI 49079';

  const html = `
    <h2>Your Collection Matched! 🏺</h2>
    <p>Hi,</p>
    <p>We found ${matchedItems.length} item${matchedItems.length !== 1 ? 's' : ''} matching your collection interests in a new sale by <strong>${escapeHtml(sale.organizer.businessName)}</strong>.</p>

    <h3>Matching Items:</h3>
    <pre>${itemList}</pre>

    ${matchedItems.length > 5 ? `<p><em>...and ${matchedItems.length - 5} more item${matchedItems.length - 5 !== 1 ? 's' : ''}</em></p>` : ''}

    <p><a href="${escapeHtml(saleUrl)}">View the Sale</a></p>
    <p>Happy collecting!</p>
    <p style="font-size:12px;color:#999;margin-top:24px;"><a href="${escapeHtml(unsubUrl)}">Unsubscribe</a></p>
    <p style="font-size:11px;color:#bbb;">${escapeHtml(physicalAddress)}</p>
  `;

  await subscriberEmailService.emails.send({
    to: email,
    subject: `${matchedItems.length} item${matchedItems.length !== 1 ? 's' : ''} match your collection!`,
    html,
    jobName: 'collectorPassportService',
    listUnsubscribe: `<mailto:unsubscribe@finda.sale?subject=unsubscribe>, <${frontendUrl}/api/unsubscribe?token=${unsubToken}>`,
  });
};

/**
 * Send push notification to collector about matching items
 */
const sendMatchNotificationPush = async (
  userId: string,
  pushSubscriptions: any[],
  matchedItems: any[],
  sale: any
): Promise<void> => {
  const message = {
    title: `${matchedItems.length} items match your collection!`,
    body: `Found in ${sale.organizer.businessName}'s sale`,
    tag: `collector-match-${sale.id}`,
    data: {
      saleId: sale.id,
      action: 'view-sale',
    },
  };

  for (const subscription of pushSubscriptions) {
    await sendPushNotification(subscription, message, { userId, type: 'COLLECTOR_PASSPORT_MATCH' }).catch((err) => {
      console.error('[collectorPassport] Push notification failed:', err);
    });
  }
};

/**
 * Get matching items from published sales (recent 30 days) for a passport
 */
export const getMatchingItems = async (passportId: string): Promise<any[]> => {
  const passport = await prisma.collectorPassport.findUnique({
    where: { id: passportId },
  });

  if (!passport) return [];

  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const items = await prisma.item.findMany({
    where: {
      sale: {
        status: 'PUBLISHED',
        deletedAt: null,
        createdAt: { gte: thirtyDaysAgo },
      },
      inInventory: false,
      deletedAt: null,
      // 2026-10-13: public item filter + no early-access / embargoed items in shopper-facing matches
      ...publicItemWhere(new Date()),
    },
    include: {
      sale: {
        select: { id: true, title: true, organizerId: true },
      },
    },
    take: 100,
    orderBy: { createdAt: 'desc' },
  });

  return findMatchingItems(
    items,
    passport.specialties,
    passport.categories,
    passport.keywords
  );
};

/**
 * Increment totalFinds counter when user purchases a matched item
 */
export const incrementTotalFinds = async (userId: string): Promise<void> => {
  try {
    await prisma.collectorPassport.update({
      where: { userId },
      data: { totalFinds: { increment: 1 } },
    });
  } catch (error) {
    console.error('[collectorPassport] incrementTotalFinds failed:', error);
  }
};

/**
 * Check if passport is "complete" — defined as having at least one entry in each of:
 * specialties, categories, and keywords
 * If complete and user hasn't earned the award yet, grant 50 XP via xpService
 * Fire-and-forget: errors logged but never thrown
 */
export const checkAndAwardPassportCompletion = async (userId: string): Promise<void> => {
  try {
    const { awardXp } = await import('./xpService');

    // Get the user's passport and current state
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { passportCompleted: true },
    });

    if (!user) return;

    // If already awarded, skip
    if (user.passportCompleted) return;

    // Get passport
    const passport = await prisma.collectorPassport.findUnique({
      where: { userId },
      select: { specialties: true, categories: true, keywords: true },
    });

    if (!passport) return;

    // Check if all three are non-empty
    const isComplete =
      passport.specialties.length > 0 &&
      passport.categories.length > 0 &&
      passport.keywords.length > 0;

    if (isComplete) {
      // Award 50 XP and mark completed
      const xpResult = await awardXp(userId, 'COLLECTOR_PASSPORT_COMPLETE', 50, {
        description: 'Collector Passport completed: specialties + categories + keywords defined',
        idempotencyKey: `COLLECTOR_PASSPORT_COMPLETE:${userId}`,
      });

      if (xpResult) {
        // Mark user as passport completed
        await prisma.user.update({
          where: { id: userId },
          data: { passportCompleted: true },
        });

        console.log(
          `[collectorPassport] Passport completion awarded to user ${userId}: +50 XP, new total: ${xpResult.newXp}`
        );
      }
    }
  } catch (error) {
    console.error('[collectorPassport] checkAndAwardPassportCompletion failed:', error);
    // Fire-and-forget: never throw
  }
};
