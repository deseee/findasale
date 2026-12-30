/**
 * Marketplace orders that did not end as a sale (2026-12-28).
 *
 *   Cancelled before it was shipped: the copy never left, so it goes back in stock and on sale by itself.
 *   Refunded after it was shipped:   the copy may be broken or gone, so it stays off sale until the organizer says it is back.
 *   The marketplace does not say:    treated like a refund, the organizer is asked.
 *
 * Either way it stops counting as a sale. A copy goes back once: the record that is closed then is the one the order names, and
 * a closed record is never looked at again.
 */
import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { orderKeysOfShop, removeItemSale, type SaleChannel, type UndoneState } from './itemSaleRecords';

/** Older news than this is shown on the list, without a notice. */
const NOTICE_WITHIN_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_NOTE = 300;
/** Above this, one notice for all of them. */
const NOTICES_EACH = 3;

export interface UndoneOrder {
  /** saleOrderKey() of the order. */
  orderKey?: string;
  /** Or the key of the sale it made, when the order is known by that (eBay's ledger). */
  saleKey?: string;
  state: UndoneState | null;
  at: Date;
  note?: string | null;
  /** The sale itself, for one that is only in a marketplace ledger and has no record yet. */
  sale?: { itemId: string; channel: SaleChannel; soldAt: Date | null; quantity: number };
}

export interface UndoneResult {
  /** Items with a copy back on sale. */
  putBack: string[];
  /** Items that wait for the organizer. */
  waiting: string[];
}

interface News { title: string; channel: string | null; state: UndoneState | null; back: boolean; saleId: string | null }

const ITEM = { id: true, title: true, status: true, lastSoldVia: true, stockTotal: true, stockSold: true, listingType: true, saleId: true } as const;
const LABEL: Record<string, string> = { EBAY: 'eBay', VINTED: 'Vinted', MERCARI: 'Mercari', POSHMARK: 'Poshmark', FACEBOOK: 'Facebook', GRAILED: 'Grailed', DISCOGS: 'Discogs', REVERB: 'Reverb', ETSY: 'Etsy' };

const ofOrganizer = (organizerId: string) => ({ deletedAt: null, OR: [{ sale: { organizerId, deletedAt: null } }, { saleId: null, organizerId }] });

/** A sale that only a ledger row proves gets its own record, so what happened to its order can be kept. */
async function ensureRecord(o: UndoneOrder): Promise<void> {
  if (!o.saleKey || !o.sale) return;
  await prisma.itemSaleRecord.createMany({
    data: [{ itemId: o.sale.itemId, channel: o.sale.channel, soldAt: o.sale.soldAt, soldAtBasis: o.sale.soldAt ? 'DETECTED' : null, quantity: o.sale.quantity, source: 'MARKETPLACE', externalKey: o.saleKey }],
    skipDuplicates: true,
  });
}

/** Marks the sales these orders made, and puts back the copies that never left. One order that fails never stops the others. */
export async function settleUndoneOrders(organizerId: string, orders: UndoneOrder[]): Promise<UndoneResult> {
  if (!organizerId) throw new Error('organizerId required'); // never an unscoped lookup
  const out: UndoneResult = { putBack: [], waiting: [] };
  const news: News[] = [];
  for (const o of orders) {
    try {
      if (!o.orderKey && !o.saleKey) continue;
      await ensureRecord(o);
      const row = await prisma.itemSaleRecord.findFirst({
        where: { ...(o.orderKey ? { orderKey: { in: orderKeysOfShop(o.orderKey, organizerId) } } : { externalKey: o.saleKey }), voidedAt: null, item: ofOrganizer(organizerId) },
        select: { id: true, itemId: true, channel: true, externalKey: true, orderCanceledAt: true, orderState: true, orderNote: true, notSellableAt: true, item: { select: ITEM } },
      });
      if (!row) continue;
      // What we know only grows: a later report that says less changes nothing.
      const state = o.state ?? (row.orderState as UndoneState | null);
      const note = o.note?.trim().slice(0, MAX_NOTE) || row.orderNote;
      const isNew = !row.orderCanceledAt || row.orderState !== state;
      if (isNew || note !== row.orderNote) {
        await prisma.itemSaleRecord.update({ where: { id: row.id }, data: { orderCanceledAt: o.at, orderState: state, orderNote: note } });
      }
      const recent = Date.now() - o.at.getTime() < NOTICE_WITHIN_MS;
      if (state === 'CANCELED' && !row.notSellableAt && row.item.status === 'AVAILABLE' && (row.item.stockTotal ?? 1) <= 1) {
        // The one copy is for sale already, so only its record is left to close.
        await prisma.itemSaleRecord.update({ where: { id: row.id }, data: { voidedAt: o.at } });
        continue;
      }
      if (state === 'CANCELED' && !row.notSellableAt) {
        const r = await removeItemSale(row.item, row.externalKey ?? `rec:${row.id}`, { unasked: true });
        if (r.ok) {
          out.putBack.push(row.itemId);
          if (recent) news.push({ title: row.item.title, channel: row.channel, state, back: true, saleId: row.item.saleId });
          continue;
        }
        if (isNew) console.warn(`[UndoneOrders] item ${row.itemId} was not put back by itself: ${r.message}`);
      }
      if (!row.notSellableAt) out.waiting.push(row.itemId);
      if (isNew && recent) news.push({ title: row.item.title, channel: row.channel, state, back: false, saleId: row.item.saleId });
    } catch (err: any) {
      console.warn(`[UndoneOrders] order ${o.orderKey ?? o.saleKey} could not be settled:`, err?.message || err);
    }
  }
  if (out.putBack.length || news.length) console.log(`[UndoneOrders] organizer ${organizerId}: ${out.putBack.length} back on sale, ${out.waiting.length} waiting for the organizer`);
  for (const itemId of new Set(out.putBack)) {
    // Loaded when needed: the stock sync reaches the marketplace connectors, which reach back here.
    import('./inventoryStockSync')
      .then((m) => m.syncItemStock(itemId, 'marketplace order cancelled'))
      .catch((err: unknown) => console.warn(`[UndoneOrders] stock sync failed for item ${itemId}:`, (err as Error)?.message ?? err));
  }
  await tell(organizerId, news);
  return out;
}

async function tell(organizerId: string, news: News[]): Promise<void> {
  if (!news.length) return;
  try {
    const organizer = await prisma.organizer.findUnique({ where: { id: organizerId }, select: { userId: true } });
    if (!organizer?.userId) return;
    const send = (title: string, body: string, saleId: string | null) =>
      createNotification({ userId: organizer.userId, type: 'SALE_UPDATE', title, body, link: saleId ? `/organizer/add-items/${saleId}` : '/organizer/inventory' });
    for (const back of [true, false]) {
      const group = news.filter((n) => n.back === back);
      if (group.length > NOTICES_EACH) {
        await send(
          back ? `${group.length} canceled orders, items back on sale` : `${group.length} orders did not end as a sale`,
          back ? 'Their buyers canceled before you shipped, so the items are back in stock.' : 'Open the Returned tab and say which items are back and good to sell.',
          group[0].saleId,
        );
        continue;
      }
      for (const n of group) {
        const place = LABEL[n.channel ?? ''] ?? 'marketplace';
        const how = n.state === 'RETURNED' ? 'refunded' : 'canceled';
        await (back
          ? send(`${place} order canceled, back on sale`, `The ${place} order for "${n.title}" was canceled before it shipped. The item is back in stock.`, n.saleId)
          : send(`${place} order ${how}`, `The ${place} order for "${n.title}" was ${how}, so it no longer counts as a sale. Is the item back and good to sell?`, n.saleId));
      }
    }
  } catch (err: any) {
    console.warn('[UndoneOrders] the organizer could not be told:', err?.message || err);
  }
}
