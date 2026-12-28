/**
 * What the seller's own order pages say items sold for (2026-12-28). The extension asks which marketplaces have sales
 * without a price (GET /api/extension/sale-orders), reads those order pages, and sends the rows (POST). Rows only complete
 * sales this app already counted: nothing is sold, relisted or repriced here. See services/saleOrderImport.ts.
 */
import { Response } from 'express';
import { z } from 'zod';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { importSaleOrders, noteLatestSoldDays, SALE_ORDER_PAGE_CHANNELS, splitBundle, wantedSaleOrders, type SaleOrder } from '../services/saleOrderImport';
import { dismissUnmatchedSale, listUnmatchedSales } from '../services/unmatchedSales';
import { applyChatSales } from '../services/facebookChatSales';
import { cleanSalePrice, parseSaleDay } from '../services/saleFacts';

export const MAX_SALE_ORDERS = 300;
/** Orders whose listing id is asked for in one go. */
const MAX_LOOK_UP = 20;

const price = z.number().refine((n) => cleanSalePrice(n) !== null);
const title = z.string().trim().min(1).max(500);
const listingId = z.string().trim().max(80).optional();

/** "2026-11-04" or a full time. Null for anything else and for a time that has not come yet. */
function orderTime(v: string | undefined): Date | null {
  if (!v || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return parseSaleDay(v);
  const d = new Date(v);
  return !Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 2000 && d.getTime() <= Date.now() + 60 * 60 * 1000 ? d : null;
}

const bodySchema = z.object({
  platform: z.enum(SALE_ORDER_PAGE_CHANNELS),
  orders: z.array(z.object({
    orderId: z.string().trim().min(4).max(80).regex(/^[A-Za-z0-9-]+$/),
    title,
    price,
    soldOn: z.string().max(40).optional(),
    remoteListingId: listingId,
    canceled: z.boolean().optional(),
    /** With `canceled`: was it shipped before that, on which day did it end, and what did the buyer write. */
    undone: z.object({ state: z.enum(['CANCELED', 'RETURNED']).optional(), on: z.string().max(40).optional(), note: z.string().max(2000).optional() }).optional(),
    /** What was in a bundle, each at its listed price. */
    items: z.array(z.object({ title, price, remoteListingId: listingId })).max(50).optional(),
  })).max(MAX_SALE_ORDERS),
});

async function organizerIdOf(req: AuthRequest, res: Response): Promise<string | null> {
  if (!req.user?.id) { res.status(401).json({ message: 'Authentication required' }); return null; }
  const organizer = await prisma.organizer.findUnique({ where: { userId: req.user.id }, select: { id: true } });
  if (!organizer) { res.status(404).json({ message: 'Organizer profile not found' }); return null; }
  return organizer.id;
}

export const getWantedSaleOrders = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizerId = await organizerIdOf(req, res);
    if (!organizerId) return;
    await noteLatestSoldDays(organizerId).catch((err) => console.warn('[SaleOrders] last sold days could not be kept:', err?.message || err));
    res.json({ wanted: await wantedSaleOrders(organizerId) });
  } catch (err: any) {
    console.error('[SaleOrders] could not list the sales without a price:', err?.message || err);
    res.status(500).json({ message: 'Could not list the sales without a price' });
  }
};

export const reportSaleOrders = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizerId = await organizerIdOf(req, res);
    if (!organizerId) return;
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ message: 'These orders could not be read', reason: 'invalid_orders' }); return; }
    const { platform, orders } = parsed.data;
    const read = orders.flatMap((o): SaleOrder[] => {
      const order = {
        channel: platform, orderId: o.orderId, title: o.title, price: o.price, source: 'ORDER_PAGE' as const,
        soldAt: orderTime(o.soldOn), remoteListingId: o.remoteListingId ?? null,
        ...(o.canceled ? { canceled: true, undoneState: o.undone?.state ?? null, undoneAt: orderTime(o.undone?.on), undoneNote: o.undone?.note ?? null } : {}),
      };
      return o.items ? splitBundle(order, o.items) : [order];
    });
    const { summary, outcomes, undone } = await importSaleOrders(organizerId, read);
    // The listing may have another title here now. The extension looks up which listing these orders were for.
    const lookUp = read.filter((o, i) => outcomes[i] === 'no_item' && !o.remoteListingId).map((o) => o.orderId).slice(0, MAX_LOOK_UP);
    console.log(`[SaleOrders] ${platform} order page, organizer ${organizerId}: ${orders.length} order(s) ${JSON.stringify(summary)}`);
    res.json({ ok: true, summary, lookUp, putBack: undone.putBack.length });
  } catch (err: any) {
    console.error('[SaleOrders] report failed:', err?.message || err);
    res.status(500).json({ message: 'These orders could not be saved' });
  }
};

const chatSchema = z.object({
  chats: z.array(z.object({
    chatId: z.string().trim().min(4).max(60).regex(/^[A-Za-z0-9-]+$/),
    title,
    lastDay: z.string(),
    price: price.optional(),
  })).min(1).max(30),
});

/** POST /api/extension/chat-sales: Facebook chats whose buyer the seller sold to. See services/facebookChatSales.ts. */
export const reportChatSales = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizerId = await organizerIdOf(req, res);
    if (!organizerId) return;
    const parsed = chatSchema.safeParse(req.body);
    const chats = parsed.success
      ? parsed.data.chats.flatMap((c) => {
          const lastDay = parseSaleDay(c.lastDay);
          return lastDay ? [{ chatId: c.chatId, title: c.title, lastDay, price: c.price ?? null }] : [];
        })
      : [];
    if (!chats.length) { res.status(400).json({ message: 'These chats could not be read', reason: 'invalid_chats' }); return; }
    const summary = await applyChatSales(organizerId, chats);
    console.log(`[SaleOrders] Facebook chats, organizer ${organizerId}: ${chats.length} chat(s) ${JSON.stringify(summary)}`);
    res.json({ ok: true, summary });
  } catch (err: any) {
    console.error('[SaleOrders] chat report failed:', err?.message || err);
    res.status(500).json({ message: 'These chats could not be saved' });
  }
};

/** GET /api/organizers/me/unmatched-sales: marketplace sales that fit no item here. */
export const getUnmatchedSales = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizerId = await organizerIdOf(req, res);
    if (organizerId) res.json({ sales: await listUnmatchedSales(organizerId) });
  } catch (err: any) {
    console.error('[SaleOrders] unmatched sales could not be listed:', err?.message || err);
    res.status(500).json({ message: 'Could not load these sales' });
  }
};

/** DELETE /api/organizers/me/unmatched-sales/:id: the organizer has seen it. */
export const removeUnmatchedSale = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizerId = await organizerIdOf(req, res);
    if (!organizerId) return;
    if (await dismissUnmatchedSale(organizerId, req.params.id)) res.json({ ok: true });
    else res.status(404).json({ message: 'That sale is no longer on the list' });
  } catch (err: any) {
    console.error('[SaleOrders] unmatched sale could not be dismissed:', err?.message || err);
    res.status(500).json({ message: 'Could not save this' });
  }
};
