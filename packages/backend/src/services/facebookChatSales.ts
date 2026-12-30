/**
 * Facebook deals agreed in a chat (2026-12-28). They have no order: the seller marks the listing sold and Facebook then
 * offers to rate that buyer. The extension reports such a chat when the seller has it open (title, days, an amount only when
 * one single amount was named). Never the buyer's name or what was written.
 *
 * A chat only completes a sale this app already counted: the marketplace, the day and, when it was named, the price.
 */
import { prisma } from '../lib/prisma';
import { keyBesideOtherShop, recordItemSale, saleOrderKey, type ItemSaleRow } from './itemSaleRecords';
import { cleanSalePrice } from './saleFacts';
import { loadImportItems, type ImportItem } from './saleOrderImport';
import { normalizeListingTitle } from './vintedSoldDetectionService';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ChatSale {
  /** Facebook's id of the chat, or the extension's own mark for it. */
  chatId: string;
  title: string;
  /** Day of the last message before the rating. */
  lastDay: Date;
  price: number | null;
}

export type ChatSaleOutcome = 'filled' | 'known' | 'no_item' | 'elsewhere';

export type ChatSalePlan =
  | { outcome: 'filled'; itemId: string; row: ItemSaleRow; soldAt: Date | null; price: number | null }
  | { outcome: Exclude<ChatSaleOutcome, 'filled'> };

/** Pure. Which recorded sale this chat explains. */
export function planChatSale(items: ImportItem[], chat: ChatSale): ChatSalePlan {
  const key = normalizeListingTitle(chat.title);
  const found = items.filter((i) => normalizeListingTitle(i.title) === key && (i.stockTotal ?? 1) <= 1);
  if (found.length !== 1 || !found[0].sales.length) return { outcome: 'no_item' };
  const item = found[0];
  const row = item.sales[0];
  const gap = row.soldAt ? new Date(row.soldAt).getTime() - chat.lastDay.getTime() : null;
  if (!row.editable) {
    // Paid at the register or by a payment link: the payment stays the record, the chat says where the buyer came from.
    if (row.paidVia) return { outcome: 'known' };
    return gap !== null && Math.abs(gap) <= 3 * DAY_MS ? { outcome: 'filled', itemId: item.id, row, soldAt: null, price: null } : { outcome: 'elsewhere' };
  }
  if (row.channel !== null && row.channel !== 'OFF_PLATFORM' && row.channel !== 'FACEBOOK') return { outcome: 'elsewhere' };
  // A chat that ended well after the sale was already on record is about something else.
  if (gap !== null && gap < -7 * DAY_MS) return { outcome: 'elsewhere' };
  const price = row.soldPrice === null ? cleanSalePrice(chat.price) : null;
  // "On or before" and "not recorded" give way to the day of the deal, when that is earlier.
  const soldAt = row.soldAt === null || (row.soldAtBasis === 'BY' && gap! > 0) ? chat.lastDay : null;
  return row.channel === 'FACEBOOK' && price === null && !soldAt ? { outcome: 'known' } : { outcome: 'filled', itemId: item.id, row, soldAt, price };
}

/** Payments taken together with this one: the rest of the same deal. */
async function sameTicket(purchaseId: string): Promise<Array<{ id: string; itemId: string | null }>> {
  const p = await prisma.purchase.findUnique({ where: { id: purchaseId }, select: { id: true, itemId: true, clientTransactionId: true, squarePaymentLinkId: true, stripePaymentIntentId: true } });
  if (!p) return [];
  const same = [
    ...(p.clientTransactionId ? [{ clientTransactionId: p.clientTransactionId }] : []),
    ...(p.squarePaymentLinkId ? [{ squarePaymentLinkId: p.squarePaymentLinkId }] : []),
    ...(p.stripePaymentIntentId ? [{ stripePaymentIntentId: p.stripePaymentIntentId }] : []),
  ];
  return same.length ? prisma.purchase.findMany({ where: { OR: same }, select: { id: true, itemId: true } }) : [p];
}

export async function applyChatSales(organizerId: string, chats: ChatSale[]): Promise<Record<ChatSaleOutcome, number>> {
  const summary: Record<ChatSaleOutcome, number> = { filled: 0, known: 0, no_item: 0, elsewhere: 0 };
  if (!chats.length) return summary;
  const items = await loadImportItems(organizerId);
  for (const chat of chats) {
    const plan = planChatSale(items, chat);
    if (plan.outcome !== 'filled') { summary[plan.outcome]++; continue; }
    const { row, itemId } = plan;
    if (!row.editable) {
      for (const p of await sameTicket(row.key.slice('purchase:'.length))) {
        if (p.itemId) await recordItemSale({ itemId: p.itemId, channel: 'FACEBOOK', soldAt: null, soldAtBasis: 'DETECTED', source: 'MARKETPLACE', externalKey: `purchase:${p.id}` });
      }
      summary.filled++;
      continue;
    }
    const chatKey = saleOrderKey('FACEBOOK', `chat-${chat.chatId}`);
    const data = {
      channel: 'FACEBOOK', orderKey: (await keyBesideOtherShop(itemId, chatKey, prisma)) ?? chatKey,
      ...(plan.price !== null ? { soldPrice: plan.price, priceSource: 'CHAT' } : {}),
      ...(plan.soldAt ? { soldAt: plan.soldAt, soldAtBasis: 'DETECTED' } : {}),
    };
    try {
      const where = row.key.startsWith('rec:') ? { id: row.key.slice(4) } : { externalKey: row.key };
      const kept = await prisma.itemSaleRecord.updateMany({ where: { ...where, itemId, voidedAt: null }, data });
      if (!kept.count && !row.key.startsWith('rec:')) {
        const shown = row.soldAt ? { soldAt: new Date(row.soldAt), soldAtBasis: row.soldAtBasis } : {};
        await prisma.itemSaleRecord.create({ data: { ...shown, ...data, itemId, quantity: row.quantity, source: 'MARKETPLACE', externalKey: row.key } });
      }
      summary.filled++;
    } catch (err: any) {
      if (err?.code !== 'P2002') console.warn(`[SaleOrders] could not save the Facebook chat sale of item ${itemId}:`, err?.message || err);
      summary.known++;
    }
  }
  return summary;
}
