import { prisma } from '../lib/prisma';
import type { ActivityFeedItem } from '../types/activityFeed';

/**
 * Get recent activity across organizer's sales
 * Aggregates: favorites, purchases, RSVPs, messages, reviews, holds
 */
export async function getOrganizerActivityFeed(
  organizerId: string,
  saleIds?: string[],
  limit: number = 20
): Promise<ActivityFeedItem[]> {
  const activities: ActivityFeedItem[] = [];

  try {
    // The feed only ever covers this organizer's own sales. saleIds can narrow that set, never widen it.
    const organizerSales = await prisma.sale.findMany({
      where: { organizerId, ...(saleIds && saleIds.length > 0 ? { id: { in: saleIds } } : {}) },
      select: { id: true },
    });
    const salesInScope = organizerSales.map((s) => s.id);

    if (salesInScope.length === 0) {
      return [];
    }

    // Fetch recent favorites (last 24 hours)
    const recentFavorites = await prisma.favorite.findMany({
      where: {
        saleId: { in: salesInScope },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      include: { sale: { select: { title: true } } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    activities.push(
      ...recentFavorites.map((fav) => ({
        id: `fav-${fav.id}`,
        type: 'favorite' as const,
        saleName: fav.sale?.title || 'Unknown Sale',
        saleId: fav.saleId || '',
        message: 'New favorite',
        timestamp: fav.createdAt.toISOString(),
      }))
    );

    // Fetch recent purchases (last 24 hours)
    // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
    const recentPurchases = await prisma.purchase.findMany({
      where: {
        saleId: { in: salesInScope },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        status: { in: ['PAID', 'PENDING'] },
        isTestTransaction: false,
      },
      include: { sale: { select: { title: true } } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    activities.push(
      ...recentPurchases.map((purch) => ({
        id: `purch-${purch.id}`,
        type: 'purchase' as const,
        saleName: purch.sale?.title || 'Unknown Sale',
        saleId: purch.saleId || '',
        message: `Purchase ${purch.status === 'PAID' ? 'completed' : 'pending'}`,
        amount: purch.amount,
        timestamp: purch.createdAt.toISOString(),
      }))
    );

    // Fetch recent RSVPs (last 24 hours)
    const recentRSVPs = await prisma.saleRSVP.findMany({
      where: {
        saleId: { in: salesInScope },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      include: { sale: { select: { title: true } } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    activities.push(
      ...recentRSVPs.map((rsvp) => ({
        id: `rsvp-${rsvp.id}`,
        type: 'rsvp' as const,
        saleName: rsvp.sale.title,
        saleId: rsvp.saleId,
        message: 'New RSVP',
        timestamp: rsvp.createdAt.toISOString(),
      }))
    );

    // Fetch recent messages (last 24 hours)
    const recentMessages = await prisma.message.findMany({
      where: {
        conversation: {
          saleId: { in: salesInScope },
        },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      include: {
        conversation: {
          select: { saleId: true, sale: { select: { title: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    activities.push(
      ...recentMessages.map((msg) => ({
        id: `msg-${msg.id}`,
        type: 'message' as const,
        saleName: msg.conversation.sale?.title || 'Unknown Sale',
        saleId: msg.conversation.saleId || '',
        message: 'New message',
        timestamp: msg.createdAt.toISOString(),
      }))
    );

    // Fetch recent reviews (last 48 hours)
    const recentReviews = await prisma.review.findMany({
      where: {
        saleId: { in: salesInScope },
        createdAt: { gte: new Date(Date.now() - 48 * 60 * 60 * 1000) },
      },
      include: { sale: { select: { title: true } } },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    activities.push(
      ...recentReviews.map((review) => ({
        id: `review-${review.id}`,
        type: 'review' as const,
        saleName: review.sale.title,
        saleId: review.saleId,
        message: `${review.rating}-star review`,
        timestamp: review.createdAt.toISOString(),
      }))
    );

    // Fetch recent holds (last 24 hours) — items with pending/confirmed reservations
    const recentHolds = await prisma.itemReservation.findMany({
      where: {
        item: {
          saleId: { in: salesInScope },
        },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        status: { in: ['PENDING', 'CONFIRMED'] },
      },
      include: {
        item: { select: { saleId: true, sale: { select: { title: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });

    activities.push(
      ...recentHolds.map((hold) => ({
        id: `hold-${hold.id}`,
        type: 'hold' as const,
        saleName: hold.item.sale?.title || 'Unknown Sale',
        saleId: hold.item.saleId || '',
        message: `Item held, expires in ${Math.ceil((hold.expiresAt.getTime() - Date.now()) / 60 / 60 / 1000)}h`,
        timestamp: hold.createdAt.toISOString(),
      }))
    );

    // Sort by timestamp (newest first) and take top N
    const sorted = activities.sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    return sorted.slice(0, limit);
  } catch (error) {
    console.error('Error fetching organizer activity feed:', error);
    return [];
  }
}
