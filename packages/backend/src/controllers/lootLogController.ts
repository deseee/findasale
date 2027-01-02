import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { withSaleDateFields } from '../utils/saleTimeZone';

/**
 * Get authenticated user's loot log (PAID purchases only)
 */
export const getMyLootLog = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 12;
    const skip = (page - 1) * limit;

    const [purchases, total] = await Promise.all([
      prisma.purchase.findMany({
        where: {
          userId,
          status: 'PAID',
          isTestTransaction: false, // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
        },
        include: {
          item: {
            select: {
              id: true,
              title: true,
              price: true,
              category: true,
              photoUrls: true,
            },
          },
          sale: {
            select: {
              id: true,
              title: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.purchase.count({
        where: {
          userId,
          status: 'PAID',
          isTestTransaction: false, // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
        },
      }),
    ]);

    const totalPages = Math.ceil(total / limit);

    // Transform photoUrls array to imageUrl string (first photo)
    const transformedPurchases = purchases.map((p) => ({
      ...p,
      item: p.item ? {
        ...p.item,
        imageUrl: p.item.photoUrls?.[0] || null,
        photoUrls: undefined,
      } : null,
    }));

    res.json({
      purchases: transformedPurchases,
      total,
      page,
      totalPages,
    });
  } catch (error) {
    console.error('getMyLootLog error:', error);
    res.status(500).json({ message: 'Failed to fetch loot log' });
  }
};

/**
 * Get authenticated user's loot log statistics
 */
export const getLootLogStats = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Get all PAID purchases for this user
    // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
    const purchases = await prisma.purchase.findMany({
      where: {
        userId,
        status: 'PAID',
        isTestTransaction: false,
      },
      include: {
        item: {
          select: {
            category: true,
          },
        },
        sale: {
          select: {
            id: true,
          },
        },
      },
    });

    // Calculate stats
    const totalFinds = purchases.length;
    const totalSpent = purchases.reduce((sum, p) => sum + p.amount, 0);

    // Find favorite category (most purchased)
    const categoryCount: Record<string, number> = {};
    purchases.forEach((p) => {
      if (!p.item) return;
      const category = p.item.category || 'Uncategorized';
      categoryCount[category] = (categoryCount[category] || 0) + 1;
    });
    const favoriteCategory =
      Object.entries(categoryCount).sort(([, a], [, b]) => b - a)[0]?.[0] || null;

    // Count unique sales
    const uniqueSaleIds = new Set(purchases.map((p) => p.sale?.id).filter(Boolean));
    const uniqueSales = uniqueSaleIds.size;

    res.json({
      totalFinds,
      totalSpent: parseFloat(totalSpent.toFixed(2)),
      favoriteCategory,
      uniqueSales,
    });
  } catch (error) {
    console.error('getLootLogStats error:', error);
    res.status(500).json({ message: 'Failed to fetch loot log stats' });
  }
};

/**
 * Get single purchase detail (verify ownership)
 */
export const getLootLogItem = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { purchaseId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const purchase = await prisma.purchase.findUnique({
      where: { id: purchaseId },
      include: {
        item: {
          select: {
            id: true,
            title: true,
            category: true,
            description: true,
            photoUrls: true,
            price: true,
            condition: true,
          },
        },
        sale: {
          select: {
            id: true,
            title: true,
            startDate: true,
            endDate: true,
            state: true,
            sourceName: true,
            address: true,
            organizer: { select: { timezone: true } },
          },
        },
      },
    });

    if (!purchase) {
      return res.status(404).json({ message: 'Purchase not found' });
    }

    if (purchase.userId !== userId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    // Transform photoUrls array to imageUrl string (first photo)
    const transformedPurchase = {
      ...purchase,
      sale: purchase.sale && withSaleDateFields(purchase.sale),
      item: purchase.item ? {
        ...purchase.item,
        imageUrl: purchase.item.photoUrls?.[0] || null,
        photoUrls: undefined,
      } : null,
    };

    res.json(transformedPurchase);
  } catch (error) {
    console.error('getLootLogItem error:', error);
    res.status(500).json({ message: 'Failed to fetch purchase detail' });
  }
};

/**
 * Get public loot log for a user (optionalAuthenticate).
 * 2026-10-13 (privacy): honors User.purchasesVisible ("show/hide purchase history on public profile",
 * the same setting the public shopper profile and the live sale feed already respect). When it is off,
 * only the shopper themself or an admin sees the list; everyone else gets the same 404 the page shows
 * as "not found or is private". Page size is capped.
 */
export const getPublicLootLog = async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const page = Math.max(parseInt(req.query.page as string) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 12, 1), 50);
    const skip = (page - 1) * limit;
    const viewer = (req as any).user as { id?: string; role?: string; roles?: string[] } | undefined;

    // Check if user exists
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        purchasesVisible: true,
      },
    });

    if (!user) {
      return res.status(404).json({ message: 'User profile not found' });
    }
    const isSelfOrAdmin = Boolean(
      viewer?.id && (viewer.id === user.id || viewer.roles?.includes('ADMIN') || viewer.role === 'ADMIN')
    );
    if (!user.purchasesVisible && !isSelfOrAdmin) {
      return res.status(404).json({ message: 'Loot Log not found or is private' });
    }

    const [purchases, total] = await Promise.all([
      prisma.purchase.findMany({
        where: {
          userId,
          status: 'PAID',
          isTestTransaction: false, // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
        },
        // Only what the public page shows. The purchase row also holds delivery, payment and receipt details.
        select: {
          id: true,
          createdAt: true,
          item: {
            select: {
              id: true,
              title: true,
              category: true,
              photoUrls: true,
            },
          },
          sale: {
            select: {
              id: true,
              title: true,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.purchase.count({
        where: {
          userId,
          status: 'PAID',
          isTestTransaction: false, // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
        },
      }),
    ]);

    // Transform photoUrls array to imageUrl string (first photo)
    const publicPurchases = purchases.map((p) => ({
      id: p.id,
      createdAt: p.createdAt,
      sale: p.sale,
      item: p.item ? {
        ...p.item,
        imageUrl: p.item.photoUrls?.[0] || null,
        photoUrls: undefined,
      } : null,
    }));

    const totalPages = Math.ceil(total / limit);

    res.json({
      user: {
        id: user.id,
        name: user.name,
      },
      purchases: publicPurchases,
      total,
      page,
      totalPages,
    });
  } catch (error) {
    console.error('getPublicLootLog error:', error);
    res.status(500).json({ message: 'Failed to fetch public loot log' });
  }
};
