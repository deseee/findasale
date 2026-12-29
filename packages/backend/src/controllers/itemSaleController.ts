/**
 * PATCH /api/items/:id/sales -- the organizer sets or corrects where, when and for how much an item sold.
 *
 * Body: { key, channel?, soldOn?, soldPrice? }. `key` names the sale, as the item lists return it. A field left out stays
 * as it is, null clears it. Only the sale's details change: never stock, status or the item's own price. A sale paid
 * through FindA.Sale is refused (409), because the payment is its record.
 *
 * DELETE /api/items/:id/sales -- a sale that did not happen (a cancelled order, one sale recorded twice). Body: { key }. The sale
 * leaves the list, its copy goes back in stock, and the live listings follow.
 */
import { Response } from 'express';
import { z } from 'zod';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { resolveItemOwnerOrganizer } from '../utils/itemOwner';
import { editItemSale, keepOffSale, PICKABLE_SALE_CHANNELS, removeItemSale } from '../services/itemSaleRecords';
import { parseSaleDay } from '../services/saleFacts';

const bodySchema = z
  .object({
    key: z.string().min(1).max(200),
    channel: z.enum(PICKABLE_SALE_CHANNELS).nullable().optional(),
    soldOn: z.string().refine((v) => parseSaleDay(v) !== null).nullable().optional(),
    soldPrice: z.number().finite().positive().max(1_000_000).nullable().optional(),
    copies: z.number().int().positive().max(100_000).optional(),
  })
  .strict();

const FIELD_MESSAGES: Record<string, string> = {
  channel: 'Choose one of the listed marketplaces.',
  soldOn: 'The sold date must be a real day, not in the future.',
  soldPrice: 'The sold price must be more than 0.',
  copies: 'The number of copies must be a whole number, 1 or more.',
};

const isOrganizer = (req: AuthRequest): boolean => !!req.user && (!!req.user.roles?.includes('ORGANIZER') || req.user.role === 'ORGANIZER');

/** The item when the caller owns it. Null for a missing item and for someone else's, so both get the same answer. */
async function ownItem(req: AuthRequest) {
  const item = await prisma.item.findUnique({
    where: { id: req.params.id },
    select: {
      id: true, status: true, lastSoldVia: true, stockTotal: true, stockSold: true, listingType: true, saleId: true, organizerId: true,
      sale: { select: { organizer: { select: { id: true, userId: true, subscriptionTier: true, lat: true, lng: true } } } },
    },
  });
  return item && (await resolveItemOwnerOrganizer(item, req.user!.id)) ? item : null;
}

export const updateItemSale = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Authentication required' });
    if (!isOrganizer(req)) return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      const field = String(parsed.error.issues[0]?.path[0] ?? '');
      return res.status(400).json({ message: FIELD_MESSAGES[field] ?? 'That change could not be read.', ...(field ? { field } : {}) });
    }
    const { key, channel, soldOn, soldPrice, copies } = parsed.data;

    const item = await ownItem(req);
    if (!item) return res.status(404).json({ message: 'Item not found' });

    const result = await editItemSale(item, key, {
      ...(channel !== undefined ? { channel } : {}),
      ...(soldOn !== undefined ? { soldAt: soldOn === null ? null : parseSaleDay(soldOn) } : {}),
      ...(soldPrice !== undefined ? { soldPrice: soldPrice === null ? null : Math.round(soldPrice * 100) / 100 } : {}),
      ...(copies !== undefined ? { copies } : {}),
    });
    if (!result.ok) return res.status(result.status).json({ message: result.message });
    return res.json({ ok: true, sales: result.sales });
  } catch (error) {
    console.error('Error updating item sale:', error);
    return res.status(500).json({ message: 'Server error while saving this sale' });
  }
};

export const deleteItemSale = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Authentication required' });
    if (!isOrganizer(req)) return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    const key = z.string().min(1).max(200).safeParse(req.body?.key);
    if (!key.success) return res.status(400).json({ message: 'That change could not be read.' });
    const item = await ownItem(req);
    if (!item) return res.status(404).json({ message: 'Item not found' });
    const result = await removeItemSale(item, key.data);
    if (!result.ok) return res.status(result.status).json({ message: result.message });
    // The copy is in stock again, so the live listings and the kits that hold it follow.
    import('../services/inventoryStockSync')
      .then((m) => m.syncItemStock(item.id, 'sale taken off the sold list'))
      .catch((err: unknown) => console.warn(`[ItemSale] stock sync failed for item ${item.id}:`, (err as Error)?.message ?? err));
    return res.json({ ok: true, sales: result.sales });
  } catch (error) {
    console.error('Error removing item sale:', error);
    return res.status(500).json({ message: 'Server error while taking this sale off' });
  }
};

/** POST /api/items/:id/sales/keep-off { key }: a returned copy that is not fit to sell. */
export const keepItemSaleOff = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Authentication required' });
    if (!isOrganizer(req)) return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    const key = z.string().min(1).max(200).safeParse(req.body?.key);
    if (!key.success) return res.status(400).json({ message: 'That change could not be read.' });
    const item = await ownItem(req);
    if (!item) return res.status(404).json({ message: 'Item not found' });
    const result = await keepOffSale(item, key.data);
    return result.ok ? res.json({ ok: true, sales: result.sales }) : res.status(result.status).json({ message: result.message });
  } catch (error) {
    console.error('Error keeping a returned item off sale:', error);
    return res.status(500).json({ message: 'Server error while saving this' });
  }
};
