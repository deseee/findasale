/**
 * Marketplace sales that fit no item here (2026-12-28), such as a listing the seller made on the marketplace itself for one
 * buyer. They are kept on the sold list until the organizer has seen them, so nothing sells without showing up somewhere.
 *
 * Two sources tell of one sale: the sold email (at once) and the order page (later, with the order's id). The order takes the
 * place of the email.
 */
import { prisma } from '../lib/prisma';
import { saleOrderKey } from './itemSaleRecords';
import type { SaleOrder } from './saleOrderImport';
import { cleanSalePrice } from './saleFacts';
import { soldEmailSourceHash } from './soldEmailSourceGuard';
import { normalizeListingTitle } from './vintedSoldDetectionService';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Older orders are history from before the shop used this list. */
const LATELY_MS = 60 * DAY_MS;
const SAME_SALE_MS = 3 * DAY_MS;
const MAX_TITLE = 300;
export const MAX_UNMATCHED_SHOWN = 20;

export interface UnmatchedSaleRow { id: string; channel: string; title: string; price: number | null; soldAt: string | null }

/** Orders that no item here belongs to. An order for an item that is here, sold or not, is never kept. Never throws. */
export async function noteUnmatchedSales(organizerId: string, orders: SaleOrder[], now: Date = new Date()): Promise<void> {
  try {
    let lately = orders.filter((o) => o.source !== 'ORDER_EMAIL' && o.soldAt && now.getTime() - o.soldAt.getTime() < LATELY_MS);
    if (!lately.length) return;
    const items = await prisma.item.findMany({ where: { OR: [{ sale: { organizerId } }, { saleId: null, organizerId }] }, select: { title: true } });
    const titles = new Set(items.map((i) => normalizeListingTitle(i.title)));
    lately = lately.filter((o) => !titles.has(normalizeListingTitle(o.title)));
    if (!lately.length) return;
    const known = await prisma.unmatchedSale.findMany({ where: { organizerId, channel: { in: [...new Set(lately.map((o) => o.channel as string))] } } });
    for (const o of lately) {
      const saleKey = saleOrderKey(o.channel, o.orderId);
      if (known.some((k) => k.saleKey === saleKey)) continue;
      const data = { saleKey, title: o.title.slice(0, MAX_TITLE), price: cleanSalePrice(o.price), soldAt: o.soldAt };
      const mail = known.find((k) => k.saleKey.startsWith('email:') && k.channel === o.channel && normalizeListingTitle(k.title) === normalizeListingTitle(o.title)
        && !!k.soldAt && Math.abs(k.soldAt.getTime() - o.soldAt!.getTime()) < SAME_SALE_MS);
      if (mail) {
        await prisma.unmatchedSale.update({ where: { id: mail.id }, data });
        mail.saleKey = saleKey;
      } else await prisma.unmatchedSale.createMany({ data: [{ ...data, organizerId, channel: o.channel }], skipDuplicates: true });
    }
  } catch (err: any) {
    console.warn(`[UnmatchedSales] organizer ${organizerId}: could not be kept:`, err?.message || err);
  }
}

/** A sold email whose title is no item's title. Never throws. */
export async function noteUnmatchedSoldEmail(organizerId: string, sale: { channel: string; emailKey: string; title: string | null; sentAt: Date | null }): Promise<void> {
  if (!sale.title) return;
  try {
    await prisma.unmatchedSale.createMany({
      data: [{ organizerId, channel: sale.channel.toUpperCase(), saleKey: `email:${soldEmailSourceHash(sale.emailKey)}`, title: sale.title.slice(0, MAX_TITLE), soldAt: sale.sentAt }],
      skipDuplicates: true,
    });
  } catch (err: any) {
    console.warn(`[UnmatchedSales] organizer ${organizerId}: a sold email could not be kept:`, err?.message || err);
  }
}

export async function listUnmatchedSales(organizerId: string): Promise<UnmatchedSaleRow[]> {
  if (!organizerId) throw new Error('organizerId required'); // never an unscoped lookup
  const rows = await prisma.unmatchedSale.findMany({ where: { organizerId, dismissedAt: null }, orderBy: [{ soldAt: 'desc' }], take: MAX_UNMATCHED_SHOWN });
  return rows.map((r) => ({ id: r.id, channel: r.channel, title: r.title, price: r.price === null ? null : Number(r.price), soldAt: r.soldAt?.toISOString() ?? null }));
}

export async function dismissUnmatchedSale(organizerId: string, id: string): Promise<boolean> {
  return (await prisma.unmatchedSale.updateMany({ where: { id, organizerId, dismissedAt: null }, data: { dismissedAt: new Date() } })).count === 1;
}
