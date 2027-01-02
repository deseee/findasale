import { prisma } from '../lib/prisma';
import { refreshItemPages } from './itemPageRefreshService'; // the sale an item left, or joined, shows it no longer, or now
import { createNotification } from './notificationService'; // S1195 sweep continuation (2026-08-08): hold-released notification-gap fix

export interface InventoryFilters {
  search?: string;
  category?: string;
  condition?: string;
  minPrice?: number;
  maxPrice?: number;
  status?: string;
}

/** Highest price an item can be pulled into a sale at, in dollars. */
export const MAX_PULL_PRICE = 1_000_000;

/** An error whose message is written for the organizer. Anything else that is thrown gets a general message. */
export class InventoryError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'InventoryError';
  }
}

const ACTIVE_RESERVATION_STATUSES = ['PENDING', 'CONFIRMED', 'HOLD_IN_CART', 'INVOICE_ISSUED'];

/** Prisma where for an item that is free to move: for sale, not deleted, and not on hold for anyone. */
const FREE_TO_MOVE = {
  status: 'AVAILABLE',
  deletedAt: null,
  OR: [{ reservation: null }, { reservation: { status: { notIn: ACTIVE_RESERVATION_STATUSES } } }],
};

const NOT_FREE_MESSAGE = 'This item is on hold, sold or no longer available, so it cannot be moved.';

async function assertNoOpenInvoice(itemId: string): Promise<void> {
  const open = await prisma.holdInvoice.count({ where: { itemIds: { has: itemId }, status: 'PENDING' } });
  if (open > 0) throw new InventoryError(NOT_FREE_MESSAGE, 409);
}

/**
 * Add an item to the organizer's inventory.
 * Sets inInventory=true. saleId may be null for eBay-imported items.
 * Feature #300: removed saleId-based ownership check — items may have no saleId.
 */
export const addToInventory = async (itemId: string, organizerId: string) => {
  const item = await prisma.item.findUnique({ where: { id: itemId } });
  if (!item) throw new InventoryError('Item not found', 404);

  // Verify ownership directly on item (saleId may be null for eBay-imported items)
  if (item.organizerId !== organizerId) {
    // Fallback: check via sale if organizerId not denormalized
    if (item.saleId) {
      const sale = await prisma.sale.findUnique({
        where: { id: item.saleId },
        select: { organizerId: true },
      });
      if (!sale || sale.organizerId !== organizerId) {
        throw new InventoryError('Item not found', 404);
      }
    } else {
      throw new InventoryError('Item not found', 404);
    }
  }

  await assertNoOpenInvoice(itemId);
  // Conditional write: a hold or a sale that lands after the read above leaves the item where it is.
  const added = await prisma.item.updateMany({
    where: { id: itemId, saleId: item.saleId, ...FREE_TO_MOVE },
    data: {
      inInventory: true,
      libraryId: itemId, // self-referential — deprecated, keep for backward compat
    },
  });
  if (added.count !== 1) throw new InventoryError(NOT_FREE_MESSAGE, 409);
  return prisma.item.findUnique({ where: { id: itemId } });
};

/**
 * Remove an item from the organizer's inventory.
 * Sets inInventory=false.
 */
export const removeFromInventory = async (itemId: string) => {
  return prisma.item.update({
    where: { id: itemId },
    data: {
      inInventory: false,
      libraryId: null,
    },
  });
};

/**
 * Pull an item from the inventory into a sale.
 * Feature #300: MOVE not COPY — updates saleId on existing item (no new record created).
 * One item record per physical object, forever.
 */
export const pullFromInventory = async (
  inventoryItemId: string,
  saleId: string,
  organizerId: string,
  priceOverride?: number | null
) => {
  if (
    priceOverride != null &&
    (typeof priceOverride !== 'number' || !Number.isFinite(priceOverride) || priceOverride < 0 || priceOverride > MAX_PULL_PRICE)
  ) {
    throw new InventoryError('The price must be a number from 0 to 1,000,000.', 400);
  }

  const item = await prisma.item.findUnique({ where: { id: inventoryItemId } });

  if (!item || !item.inInventory || item.organizerId !== organizerId) {
    throw new InventoryError('That item was not found in your inventory', 404);
  }

  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    select: { organizerId: true, deletedAt: true },
  });

  if (!sale || sale.deletedAt || sale.organizerId !== organizerId) {
    throw new InventoryError('That sale was not found', 404);
  }

  // Dedup: item already pulled into this sale
  if (item.saleId === saleId) {
    throw new InventoryError('This item has already been pulled into this sale', 409);
  }

  await assertNoOpenInvoice(inventoryItemId);
  // MOVE (update in place) — no copy created. Conditional write: a hold, a sale or a second pull that lands after the
  // read above leaves the item where it is.
  const moved = await prisma.item.updateMany({
    where: { id: inventoryItemId, organizerId, inInventory: true, saleId: item.saleId, ...FREE_TO_MOVE },
    data: {
      saleId,
      inInventory: false,
      lastSaleId: item.saleId ?? (item as any).lastSaleId, // preserve history
      price: priceOverride ?? item.price,
    },
  });
  if (moved.count !== 1) throw new InventoryError(NOT_FREE_MESSAGE, 409);
  const movedItem = await prisma.item.findUnique({ where: { id: inventoryItemId } });
  void refreshItemPages([item], movedItem ? [movedItem] : []);

  if (movedItem?.price) {
    await prisma.itemPriceHistory.create({
      data: {
        itemId: movedItem.id,
        price: movedItem.price,
        changedBy: 'inventory_pulled',
        note: `Pulled to sale ${saleId}`,
      },
    });
  }

  return movedItem;
};

/**
 * Return items from an ENDED sale back to the organizer's inventory.
 * Feature #300: Sets saleId=null, inInventory=true, lastSaleId=oldSaleId.
 * Skips SOLD, DONATED, INVOICE_ISSUED items.
 * Cancels active reservations and notifies shoppers.
 * Clears waitlists.
 */
export const returnItemsToInventory = async (
  saleId: string,
  itemIds: string[],
  organizerId: string
) => {
  const sale = await prisma.sale.findUnique({
    where: { id: saleId },
    select: { organizerId: true, status: true },
  });

  if (!sale || sale.organizerId !== organizerId) {
    throw new Error('Unauthorized');
  }

  if (sale.status !== 'ENDED') {
    throw new Error('Sale must be ENDED to return items to inventory');
  }

  const query =
    itemIds.length > 0
      ? { id: { in: itemIds }, saleId }
      : { saleId, status: { notIn: ['SOLD', 'DONATED'] as string[] } };

  const items = await prisma.item.findMany({ where: query, take: 10000 });

  let returned = 0;
  const returnedItems: typeof items = [];
  const skipped: Array<{ id: string; title: string; reason: string }> = [];

  for (const item of items) {
    if (['SOLD', 'DONATED'].includes(item.status)) {
      skipped.push({ id: item.id, title: item.title, reason: item.status });
      continue;
    }
    if (item.status === 'INVOICE_ISSUED') {
      skipped.push({ id: item.id, title: item.title, reason: 'INVOICE_ISSUED' });
      continue;
    }

    // Cancel active reservation + notify shopper
    const reservation = await prisma.itemReservation.findUnique({
      where: { itemId: item.id },
    });
    if (
      reservation &&
      ['PENDING', 'CONFIRMED', 'HOLD_IN_CART'].includes(reservation.status)
    ) {
      await prisma.itemReservation.update({
        where: { id: reservation.id },
        data: { status: 'EXPIRED' },
      });
      // Notification-gap fix (S1195 sweep continuation, 2026-08-08): same event class as
      // saleController.ts's cancelSale hold-release fix earlier this session (a shopper's
      // active hold disappears out from under them because the sale ended) -- previously
      // in-app-only via a raw prisma.notification.create with no email path available.
      // sendEmail: true for consistency with that sibling fix.
      createNotification(
        reservation.userId,
        'RESERVATION_CANCELLED',
        'Hold released',
        `A hold on "${item.title}" was released: the sale has ended.`,
        undefined,
        'OPERATIONAL',
        true,
        'Hold released'
      ).catch((err: unknown) => console.error(`[itemInventoryService] Failed to create RESERVATION_CANCELLED notification for user ${reservation.userId}:`, err));
    }

    // Clear waitlist
    await prisma.itemWaitlist.deleteMany({ where: { itemId: item.id } });

    // Its hold was just released, or its auction ended with no purchase: it is for sale again, so it can be pulled later.
    const forSaleAgain =
      item.status === 'RESERVED' ||
      (item.status === 'AUCTION_ENDED' &&
        (await prisma.purchase.count({ where: { itemId: item.id, status: { in: ['PENDING', 'PAID'] } } })) === 0);

    // Return to inventory
    await prisma.item.update({
      where: { id: item.id },
      data: {
        ...(forSaleAgain ? { status: 'AVAILABLE' } : {}),
        inInventory: true,
        returnedToInventoryAt: new Date(),
        saleId: null,
        lastSaleId: item.saleId,
      },
    });

    await prisma.itemPriceHistory.create({
      data: {
        itemId: item.id,
        price: item.price ?? 0,
        changedBy: 'returned_from_sale',
        note: `Returned to inventory from sale ${saleId}`,
      },
    });

    returned++;
    returnedItems.push(item);
  }

  void refreshItemPages(returnedItems, returnedItems.map((item) => ({ ...item, saleId: null })));
  return { returned, skipped };
};

/**
 * Get all inventory items for an organizer with optional filters.
 * status SOLD lists what sold: a sold item leaves the inventory, so the ones in it are not the answer. An item with stock left
 * that sold some copies is listed too.
 */
export const getInventoryItems = async (organizerId: string, filters: InventoryFilters = {}) => {
  const where: any = {
    inInventory: true,
    OR: [
      { organizerId },
      { sale: { organizerId } },
    ],
  };

  if (filters.search) {
    where.title = { contains: filters.search, mode: 'insensitive' };
  }

  if (filters.category) {
    where.category = filters.category;
  }

  if (filters.condition) {
    where.condition = filters.condition;
  }

  if (filters.minPrice !== undefined) {
    where.price = { gte: filters.minPrice };
  }

  if (filters.maxPrice !== undefined) {
    if (where.price) {
      where.price.lte = filters.maxPrice;
    } else {
      where.price = { lte: filters.maxPrice };
    }
  }

  if (filters.status === 'SOLD') {
    delete where.inInventory;
    where.deletedAt = null;
    where.listingType = { not: 'CONSIGNOR_TAG' };
    where.AND = [{ OR: [{ status: 'SOLD' }, { stockTotal: { gt: 1 }, stockSold: { gt: 0 } }] }];
  } else if (filters.status) {
    where.status = filters.status;
  }

  return prisma.item.findMany({
    where,
    orderBy: { updatedAt: 'desc' },
    include: {
      priceHistory: {
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
  });
};

/**
 * Get price history for an item.
 */
export const getPriceHistory = async (itemId: string) => {
  return prisma.itemPriceHistory.findMany({
    where: { itemId },
    orderBy: { createdAt: 'desc' },
  });
};

/**
 * Get pricing suggestion for an item in a sale.
 * Returns suggested price based on similar items sold in same category.
 * For now, returns item.price ± 10% (ML stub for Phase 5).
 */
export const getPricingSuggestion = async (itemId: string, saleId: string) => {
  const item = await prisma.item.findUnique({
    where: { id: itemId },
  });

  if (!item) {
    throw new Error('Item not found');
  }

  // Stub: return price ± 10%
  const basePrice = item.price || 0;
  const minPrice = basePrice * 0.9;
  const maxPrice = basePrice * 1.1;
  const suggested = basePrice;

  return { suggested, min: minPrice, max: maxPrice };
};
