import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import { withSaleDateFields } from '../utils/saleTimeZone';
import { viewerMaySeeItem, ITEM_VISIBILITY_SALE_SELECT } from './itemController';
import { PURCHASABLE_ITEM_SELECT } from '../helpers/purchasableItem';
import { isItemEmbargoedForViewer } from '../lib/saleLocationPrivacy';
import { isOrganizerStaff } from '../utils/saleStaffAccess';

export const toggleItemFavorite = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { id: itemId } = req.params;

    // Check if favorite already exists
    const existingFavorite = await prisma.favorite.findUnique({
      where: {
        userId_itemId: {
          userId: req.user.id,
          itemId: itemId,
        },
      },
    });

    if (existingFavorite) {
      // Remove from favorites
      await prisma.favorite.deleteMany({
        where: {
          userId: req.user.id,
          itemId: itemId,
        },
      });
      res.json({ message: 'Item removed from favorites', isFavorited: false });
    } else {
      // Add to favorites. An item this shopper cannot see (early access, unpublished) is a 404: the favorites list
      // returns its title and photo.
      const item = await prisma.item.findUnique({
        where: { id: itemId },
        select: {
          ...PURCHASABLE_ITEM_SELECT,
          status: true,
          listingType: true,
          organizerId: true,
          sale: { select: ITEM_VISIBILITY_SALE_SELECT },
        },
      });
      // An item with no sale is public once PUBLISHED (same rule as GET /items/:id).
      const publicWithoutSale = Boolean(item && !item.sale && item.draftStatus === 'PUBLISHED' && item.isActive === true
        && item.listingType !== 'CONSIGNOR_TAG' && !isItemEmbargoedForViewer(item, req.user));
      if (!item || !(publicWithoutSale || await viewerMaySeeItem(item as any, req.user))) {
        return res.status(404).json({ message: 'Item not found' });
      }

      const favorite = await prisma.favorite.create({
        data: {
          userId: req.user.id,
          itemId: itemId,
        },
      });

      res.json({ message: 'Item added to favorites', isFavorited: true });
    }
  } catch (error) {
    console.error('Favorite toggle error:', error);
    res.status(500).json({ message: 'Server error while toggling favorite' });
  }
};

// GET /api/favorites?category=X — list all favorited items AND sales for the logged-in user
// Optional ?category=furniture (any Item.category value). Returns items + sales with relevant info.
export const getUserFavorites = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { category } = req.query as { category?: string };

    // Fetch item-level favorites
    const itemFavorites = await prisma.favorite.findMany({
      where: {
        userId: req.user.id,
        itemId: { not: null },
        ...(category ? { item: { is: { category } } } : {}),
      },
      include: {
        item: {
          select: {
            id: true,
            title: true,
            price: true,
            status: true,
            category: true,
            condition: true,
            photoUrls: true,
            createdAt: true, rarity: true, earlyAccessUntil: true, isLegendary: true, legendaryVisibleAt: true, organizerId: true, // early-access gate
            sale: {
              select: {
                id: true,
                title: true,
                startDate: true,
                endDate: true,
                state: true,
                sourceName: true,
                status: true,
                organizer: { select: { id: true, businessName: true, timezone: true, userId: true } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    // Fetch sale-level favorites (Bug #201: these were missing from the response)
    const saleFavorites = await prisma.favorite.findMany({
      where: {
        userId: req.user.id,
        saleId: { not: null },
        itemId: null, // sale-only favorites (not item favorites that have a sale via item)
      },
      include: {
        sale: {
          select: {
            id: true,
            title: true,
            startDate: true,
            endDate: true,
            status: true,
            city: true,
            state: true,
            photoUrls: true,
            saleType: true,
            saleSubtype: true,
            isCharitySale: true,
            sourceName: true,
            organizer: { select: { id: true, businessName: true, timezone: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    // Pull distinct categories from all user item favorites (for tab building)
    const allFavs = await prisma.favorite.findMany({
      where: { userId: req.user.id, itemId: { not: null } },
      select: { item: { select: { category: true } } },
    });
    const categories = [...new Set(
      allFavs.map(f => f.item?.category).filter(Boolean) as string[]
    )].sort();

    // A favorite on an item that is held right now (switch turned on later, or an older favorite) is left out until it
    // opens for this shopper. The favorite itself is kept.
    // Held items show to the owner and their workspace staff. Staff is looked up once per organizer, and only for held items.
    const staffOf = new Map<string, boolean>();
    for (const { item } of itemFavorites as any[]) {
      if (!item || !isItemEmbargoedForViewer(item, req.user)) continue;
      const organizerId = item.sale?.organizer?.id ?? item.organizerId;
      if (organizerId && !staffOf.has(organizerId)) staffOf.set(organizerId, await isOrganizerStaff(req.user.id, organizerId));
    }
    const visibleFavorites = itemFavorites.flatMap(({ item }) => {
      if (!item) return [];
      const { createdAt, rarity, earlyAccessUntil, isLegendary, legendaryVisibleAt, organizerId, sale, ...rest } = item as any;
      const { userId: ownerUserId, ...organizer } = sale?.organizer ?? {};
      const insider = ownerUserId === req.user.id || staffOf.get(sale?.organizer?.id ?? organizerId) === true;
      if (!insider && isItemEmbargoedForViewer(item, req.user)) return [];
      return [{ ...rest, sale: sale && withSaleDateFields({ ...sale, organizer: sale.organizer && organizer }) }];
    });

    res.json({
      favorites: visibleFavorites,
      saleFavorites: saleFavorites.flatMap(({ sale }) => (sale ? [withSaleDateFields(sale)] : [])),
      categories,
      total: visibleFavorites.length,
      saleTotal: saleFavorites.length,
    });
  } catch (error) {
    console.error('Get user favorites error:', error);
    res.status(500).json({ message: 'Server error while fetching favorites' });
  }
};

export const getItemFavoriteStatus = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { id: itemId } = req.params;

    const favorite = await prisma.favorite.findUnique({
      where: {
        userId_itemId: {
          userId: req.user.id,
          itemId: itemId,
        },
      },
    });

    res.json({ isFavorited: !!favorite });
  } catch (error) {
    console.error('Favorite status error:', error);
    res.status(500).json({ message: 'Server error while fetching favorite status' });
  }
};

export const toggleSaleFavorite = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { id: saleId } = req.params;

    const existingFavorite = await prisma.favorite.findUnique({
      where: {
        userId_saleId: {
          userId: req.user.id,
          saleId: saleId,
        },
      },
    });

    if (existingFavorite) {
      await prisma.favorite.deleteMany({
        where: {
          userId: req.user.id,
          saleId: saleId,
        },
      });
      res.json({ message: 'Sale removed from favorites', isFavorited: false });
    } else {
      await prisma.favorite.create({
        data: {
          userId: req.user.id,
          saleId: saleId,
        },
      });
      res.json({ message: 'Sale added to favorites', isFavorited: true });
    }
  } catch (error) {
    console.error('Sale favorite toggle error:', error);
    res.status(500).json({ message: 'Server error while toggling sale favorite' });
  }
};

export const getSaleFavoriteStatus = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { id: saleId } = req.params;

    const favorite = await prisma.favorite.findUnique({
      where: {
        userId_saleId: {
          userId: req.user.id,
          saleId: saleId,
        },
      },
    });

    res.json({ isFavorited: !!favorite });
  } catch (error) {
    console.error('Sale favorite status error:', error);
    res.status(500).json({ message: 'Server error while fetching sale favorite status' });
  }
};
