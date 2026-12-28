/**
 * PATCH /api/items/:id/sales -- the organizer sets or corrects where, when and for how much an item sold.
 *
 * Body: { key, channel?, soldOn?, soldPrice? }. `key` names the sale, as the item lists return it. A field left out stays
 * as it is, null clears it. Only the sale's details change: never stock, status or the item's own price. A sale paid
 * through FindA.Sale is refused (409), because the payment is its record.
 */
import { Response } from 'express';
import { z } from 'zod';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { resolveItemOwnerOrganizer } from '../utils/itemOwner';
import { editItemSale, PICKABLE_SALE_CHANNELS } from '../services/itemSaleRecords';
import { parseSaleDay } from '../services/saleFacts';

const bodySchema = z
  .object({
    key: z.string().min(1).max(200),
    channel: z.enum(PICKABLE_SALE_CHANNELS).nullable().optional(),
    soldOn: z.string().refine((v) => parseSaleDay(v) !== null).nullable().optional(),
    soldPrice: z.number().finite().positive().max(1_000_000).nullable().optional(),
  })
  .strict();

const FIELD_MESSAGES: Record<string, string> = {
  channel: 'Choose one of the listed marketplaces.',
  soldOn: 'The sold date must be a real day, not in the future.',
  soldPrice: 'The sold price must be more than 0.',
};

export const updateItemSale = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Authentication required' });
    if (!(req.user.roles?.includes('ORGANIZER') || req.user.role === 'ORGANIZER')) {
      return res.status(403).json({ message: 'Access denied. Organizer access required.' });
    }
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      const field = String(parsed.error.issues[0]?.path[0] ?? '');
      return res.status(400).json({ message: FIELD_MESSAGES[field] ?? 'That change could not be read.', ...(field ? { field } : {}) });
    }
    const { key, channel, soldOn, soldPrice } = parsed.data;

    const item = await prisma.item.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, status: true, lastSoldVia: true, stockTotal: true, stockSold: true, listingType: true, saleId: true, organizerId: true,
        sale: { select: { organizer: { select: { id: true, userId: true, subscriptionTier: true, lat: true, lng: true } } } },
      },
    });
    // The same answer for a missing item and someone else's item.
    if (!item || !(await resolveItemOwnerOrganizer(item, req.user.id))) return res.status(404).json({ message: 'Item not found' });

    const result = await editItemSale(item, key, {
      ...(channel !== undefined ? { channel } : {}),
      ...(soldOn !== undefined ? { soldAt: soldOn === null ? null : parseSaleDay(soldOn) } : {}),
      ...(soldPrice !== undefined ? { soldPrice: soldPrice === null ? null : Math.round(soldPrice * 100) / 100 } : {}),
    });
    if (!result.ok) return res.status(result.status).json({ message: result.message });
    return res.json({ ok: true, sales: result.sales });
  } catch (error) {
    console.error('Error updating item sale:', error);
    return res.status(500).json({ message: 'Server error while saving this sale' });
  }
};
