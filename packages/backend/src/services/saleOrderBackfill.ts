/**
 * Prices of sales that were counted before their price was kept (2026-12-28).
 *
 * eBay and Etsy: the sale's own order is looked up. Marketplaces that only send mail: the sold emails are still in the
 * connected mailbox, so each is read once more, through the same sender checks as a new one, for its title, price and date.
 * Reading never sells an item: the reports below only take note of what the email says.
 */
import type { ImapFlow } from 'imapflow';
import { prisma } from '../lib/prisma';
import { ebayProxyHeaders, ebayProxyUrl, ebayUserHeaders } from './ebayHttp';
import { itemIdFromFasSku } from './ebayLiveListingsService';
import { classifyEbayOrderLine, ebayLineSalePrice, fetchEbayOrder, type EbayOrderShape } from './ebayOrderState';
import { ebaySaleKey, etsySaleKey } from './itemSaleRecords';
import { applySaleOrders, fillPricesByOrder, type SaleOrder, type SaleOrderChannel, type SaleOrderSummary } from './saleOrderImport';
import { getSaleFacts } from './saleFacts';
import { processFacebookMarketplaceOrderEmail } from './facebookMarketplaceEmailSoldDetection';
import { processGrailedSoldEmail } from './grailedSoldEmailDetection';
import { processMercariSoldEmail } from './mercariSoldEmailDetection';
import { processPoshmarkSoldEmail } from './poshmarkSoldEmailDetection';
import { processVintedSoldEmail } from './vintedSoldEmailDetection';
import type { ParsedInboundEmail, WindowMessageInfo } from './facebookMarketplaceEmailPollService';

const EBAY_LOOKUPS_PER_RUN = 25;
const ETSY_LOOKUPS_PER_RUN = 3;

const ofOrganizer = (organizerId: string) => ({ OR: [{ sale: { organizerId } }, { saleId: null, organizerId }] });
const orderDay = (v: string | null | undefined): Date | null => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/** `known` are the orders this run already has, so only older ones cost a request. Never throws. */
export async function fillEbayPrices(organizerId: string, accessToken: string, known: Map<string, EbayOrderShape>): Promise<void> {
  try {
    const rows = await prisma.ebaySoldEvent.findMany({
      where: { bulkReleasedAt: null, item: ofOrganizer(organizerId) },
      orderBy: { soldAt: 'desc' },
      select: { itemId: true, ebayOrderId: true, ebayLineItemId: true, quantitySold: true, bulkQuantity: true, soldAt: true },
    });
    await fillPricesByOrder({
      channel: 'EBAY',
      organizerId,
      limit: EBAY_LOOKUPS_PER_RUN,
      sales: rows.map((r) => ({
        itemId: r.itemId, key: ebaySaleKey(r.ebayOrderId, r.ebayLineItemId), quantity: r.bulkQuantity ?? r.quantitySold,
        orderId: r.ebayOrderId, lineId: r.ebayLineItemId, seenAt: r.soldAt,
      })),
      read: async (orderId, lineId) => {
        const order = known.get(orderId) ?? (await fetchEbayOrder(accessToken, orderId));
        if (!order) return undefined;
        const line = (order.lineItems || []).find((l) => l.lineItemId === lineId);
        if (!line || !classifyEbayOrderLine(order, line).counts) return null;
        return { price: ebayLineSalePrice(line), soldAt: orderDay(order.creationDate) };
      },
    });
  } catch (err: any) {
    console.warn(`[SaleOrders] eBay prices could not be filled for organizer ${organizerId}:`, err?.message || err);
  }
}

const EBAY_PAGE = 200;
const EBAY_MAX_PAGES = 10;
/** eBay keeps orders readable for two years. */
const EBAY_REACH_MS = 729 * 24 * 60 * 60 * 1000;

async function readEbayOrders(accessToken: string, from: Date): Promise<EbayOrderShape[] | null> {
  const filter = encodeURIComponent(`creationdate:[${from.toISOString()}..${new Date().toISOString()}]`);
  const out: EbayOrderShape[] = [];
  for (let page = 0; page < EBAY_MAX_PAGES; page++) {
    const res = await fetch(
      ebayProxyUrl(encodeURIComponent(`/sell/fulfillment/v1/order?filter=${filter}&limit=${EBAY_PAGE}&offset=${page * EBAY_PAGE}`)),
      { method: 'GET', headers: { ...ebayUserHeaders(accessToken), ...ebayProxyHeaders() }, signal: AbortSignal.timeout(30000) },
    );
    if (!res.ok) {
      console.warn(`[SaleOrders] older eBay orders could not be read: HTTP ${res.status}`);
      return null;
    }
    const data = (await res.json()) as { orders?: EbayOrderShape[]; total?: number };
    out.push(...(data.orders || []));
    if (!data.orders?.length || out.length >= (data.total ?? 0)) break;
  }
  return out;
}

/** eBay orders as sales to match. Cancelled, unpaid and refunded ones are left out, and lines of several copies. Pure. */
export function ebaySaleOrders(orders: EbayOrderShape[]): SaleOrder[] {
  return orders.flatMap((o) => (o.lineItems || []).flatMap((l) => {
    const price = ebayLineSalePrice(l);
    if (!l.lineItemId || price === null || (l.quantity ?? 1) !== 1 || !classifyEbayOrderLine(o, l).counts) return [];
    return [{
      channel: 'EBAY' as const, orderId: `${o.orderId}:${l.lineItemId}`, title: l.title || '', price, source: 'ORDER_API' as const,
      soldAt: orderDay(o.creationDate), remoteListingId: l.legacyItemId || null, itemId: itemIdFromFasSku(l.sku || '') || null,
      saleKey: ebaySaleKey(o.orderId, l.lineItemId),
    }];
  }));
}

/**
 * The sold check looks back 90 days. Older orders, and sales that were marked by hand without saying they sold on eBay, are
 * read once here. Looked at again after a month, when the marker is pruned. Never throws.
 */
export async function fillOlderEbayOrders(organizerId: string, accessToken: string): Promise<SaleOrderSummary | null> {
  const eventId = `sale-orders:ebay:${organizerId}:v1`;
  try {
    if (await prisma.processedWebhookEvent.findUnique({ where: { eventId }, select: { eventId: true } })) return null;
    const first = await prisma.item.findFirst({
      where: { deletedAt: null, ...ofOrganizer(organizerId), AND: { OR: [{ status: 'SOLD' }, { stockSold: { gt: 0 } }] } },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    if (!first) return null;
    const orders = await readEbayOrders(accessToken, new Date(Math.max(first.createdAt.getTime(), Date.now() - EBAY_REACH_MS)));
    if (!orders) return null; // the next run tries again
    const summary = await applySaleOrders(organizerId, ebaySaleOrders(orders));
    await prisma.processedWebhookEvent.create({ data: { eventId, status: 'COMPLETED' } });
    console.log(`[SaleOrders] eBay organizer ${organizerId}: ${orders.length} older order(s) ${JSON.stringify(summary)}`);
    return summary;
  } catch (err: any) {
    console.warn(`[SaleOrders] older eBay orders could not be matched for organizer ${organizerId}:`, err?.message || err);
    return null;
  }
}

/** Throws nothing, a used-up Etsy budget included: the next run goes on. */
export async function fillEtsyPrices(organizerId: string): Promise<void> {
  try {
    const rows = await prisma.etsySoldEvent.findMany({
      where: { itemId: { not: null } },
      orderBy: { soldAt: 'desc' },
      select: { itemId: true, transactionId: true, receiptId: true, quantity: true, soldAt: true },
    });
    if (!rows.length) return;
    const own = new Set(
      (await prisma.item.findMany({ where: { id: { in: rows.map((r) => r.itemId!) }, ...ofOrganizer(organizerId) }, select: { id: true } })).map((i) => i.id),
    );
    const settings = own.size ? await prisma.etsyShopSettings.findUnique({ where: { organizerId }, select: { shopId: true } }) : null;
    if (!settings) return;
    const { fetchEtsyReceipt } = await import('./marketplace/etsyReceipts');
    await fillPricesByOrder({
      channel: 'ETSY',
      organizerId,
      limit: ETSY_LOOKUPS_PER_RUN,
      sales: rows.filter((r) => own.has(r.itemId!)).map((r) => ({
        itemId: r.itemId!, key: etsySaleKey(r.transactionId), quantity: r.quantity, orderId: r.receiptId, lineId: r.transactionId, seenAt: r.soldAt,
      })),
      read: async (receiptId, transactionId) => {
        const res = await fetchEtsyReceipt({ organizerId, shopId: String(settings.shopId), receiptId });
        if (!res.ok) return res.status === 404 ? null : undefined;
        const tx = res.transactions.find((t) => t.transactionId === transactionId);
        return tx ? { price: tx.price ?? null, soldAt: tx.paidAt } : null;
      },
    });
  } catch (err: any) {
    console.warn(`[SaleOrders] Etsy prices could not be filled for organizer ${organizerId}:`, err?.code || err?.name || 'error');
  }
}

// ---------------------------------------------------------------------------------------------
// Sold emails
// ---------------------------------------------------------------------------------------------

export type SoldMailLabel = 'Vinted' | 'Mercari' | 'Poshmark' | 'Grailed' | 'Facebook';

export interface MailedSale {
  organizerId: string;
  order: SaleOrder;
}

/** Newest emails read per marketplace. */
const MAX_MAILS = 400;
const NOT_SPAM = '-in:spam -in:trash';

/** The same senders and subjects the poll looks for, without its 3-day window. */
export const SOLD_MAIL_QUERIES: Record<SoldMailLabel, string> = {
  Vinted: `(from:no-reply@vinted.com subject:sold) ${NOT_SPAM}`,
  Mercari: `(from:no-reply@alerts.us.mercari.com subject:"made a sale") ${NOT_SPAM}`,
  Poshmark: `(from:orders@poshmark.com subject:"just sold to") ${NOT_SPAM}`,
  Grailed: `(from:help@grailed.com (subject:sold OR subject:sale)) ${NOT_SPAM}`,
  Facebook: `(from:noreply@marketplace.facebook.com (subject:"New Marketplace order for" OR subject:"Shipping label for your Marketplace order")) ${NOT_SPAM}`,
};

/** What one sold email says about a sale, or null when it is not a sold email this app accepts or it names no price. */
export async function readMailedSale(
  label: SoldMailLabel,
  email: ParsedInboundEmail,
  info: Pick<WindowMessageInfo, 'sentAt'> & { key: string },
  resolveOrganizerIdByToken?: (token: string) => Promise<string | null>,
): Promise<MailedSale | null> {
  const got: MailedSale[] = [];
  const channel = label.toUpperCase() as SaleOrderChannel;
  const note = (organizerId: string, title: string, remoteListingId?: string | null) => {
    const facts = getSaleFacts();
    if (facts?.price) {
      got.push({
        organizerId,
        order: {
          channel, title, price: facts.price, source: 'ORDER_EMAIL', orderId: facts.orderId || `mail:${info.key}`, emailKey: info.key,
          soldAt: facts.lateNotice ? null : info.sentAt ?? null, remoteListingId: remoteListingId || null,
        },
      });
    }
    return { title, remoteListingId: '', itemId: 'read-only', result: 'alreadySold' as const };
  };
  const token = resolveOrganizerIdByToken ? { resolveOrganizerIdByToken } : {};
  switch (label) {
    case 'Vinted':
      await processVintedSoldEmail(email, { ...token, processTitleReport: async (o, t) => ({ ...note(o, t), vintedId: '', matched: true }) });
      break;
    case 'Mercari':
      await processMercariSoldEmail(email, { ...token, processReport: async (o, t, id) => ({ ...note(o, t, id), platform: 'MERCARI' }) });
      break;
    case 'Poshmark':
      await processPoshmarkSoldEmail(email, { ...token, processReport: async (o, t, _order, id) => ({ ...note(o, t, id), platform: 'POSHMARK' }) });
      break;
    case 'Grailed':
      await processGrailedSoldEmail(email, { ...token, processReport: async (o, t) => ({ ...note(o, t), platform: 'GRAILED' }) });
      break;
    case 'Facebook':
      await processFacebookMarketplaceOrderEmail(email, {
        ...token,
        // Never the listing-id route: its report has no title. The title is matched below like every other marketplace's.
        resolveItemIdForListingId: async () => null,
        commitSale: async () => ({ alreadyCommitted: true }),
        isListingCounted: async () => false,
        markListingCounted: async () => undefined,
        processTitleReport: async (o, t) => ({ ...note(o, t), platform: 'FACEBOOK' }),
      });
      break;
  }
  return got[0] ?? null;
}

/** An order email and its later shipping-label email are one order: the one that carries the day is kept. */
export function oneMailPerOrder(sales: MailedSale[]): MailedSale[] {
  const byOrder = new Map<string, MailedSale>();
  for (const s of sales) {
    const k = `${s.organizerId}|${s.order.orderId}`;
    const had = byOrder.get(k);
    if (!had || (!had.order.soldAt && s.order.soldAt)) byOrder.set(k, s);
  }
  return [...byOrder.values()];
}

const mailMarker = (label: SoldMailLabel) => `sale-price-mail:${label}:v1`;

/**
 * Reads one marketplace's old sold emails per call, until each has been read. The marker is pruned after a month, and a
 * second reading changes nothing. Never throws: it runs after the poll that finds new sales.
 */
export async function backfillOneSoldMailbox(
  client: ImapFlow,
  poll: {
    parse: (raw: Buffer) => Promise<ParsedInboundEmail>;
    info: (client: ImapFlow, uids: number[], label: string) => Promise<WindowMessageInfo[] | null>;
    eventKey: (label: string, info: WindowMessageInfo) => string;
  },
): Promise<{ label: SoldMailLabel; read: number; summary: SaleOrderSummary | null } | null> {
  let label: SoldMailLabel | undefined;
  try {
    const labels = Object.keys(SOLD_MAIL_QUERIES) as SoldMailLabel[];
    const done = await prisma.processedWebhookEvent.findMany({ where: { eventId: { in: labels.map(mailMarker) } }, select: { eventId: true } });
    label = labels.find((l) => !done.some((d) => d.eventId === mailMarker(l)));
    if (!label) return null;

    const found = (await client.search({ gmraw: SOLD_MAIL_QUERIES[label] }, { uid: true })) || [];
    const uids = [...found].sort((a, b) => a - b).slice(-MAX_MAILS);
    const infos = uids.length ? await poll.info(client, uids, label) : [];
    if (!infos) return null; // the next poll tries again
    const sales: MailedSale[] = [];
    for (const info of infos) {
      try {
        const msg: any = await client.fetchOne(info.uid, { source: true }, { uid: true });
        if (!msg?.source) continue;
        const sale = await readMailedSale(label, await poll.parse(msg.source as Buffer), { key: poll.eventKey(label, info), sentAt: info.sentAt });
        if (sale) sales.push(sale);
      } catch (err: any) {
        console.warn(`[SaleOrders] ${label} email UID ${info.uid} could not be read for its price:`, err?.message || err);
      }
    }
    let summary: SaleOrderSummary | null = null;
    const byOrganizer = new Map<string, SaleOrder[]>();
    for (const s of oneMailPerOrder(sales)) byOrganizer.set(s.organizerId, [...(byOrganizer.get(s.organizerId) ?? []), s.order]);
    for (const [organizerId, orders] of byOrganizer) {
      summary = await applySaleOrders(organizerId, orders);
      console.log(`[SaleOrders] ${label} mail, organizer ${organizerId}: ${orders.length} sale(s) ${JSON.stringify(summary)}`);
    }
    await prisma.processedWebhookEvent.create({ data: { eventId: mailMarker(label), status: 'COMPLETED' } });
    console.log(`[SaleOrders] ${label}: read ${infos.length} sold email(s), ${sales.length} with a price`);
    return { label, read: infos.length, summary };
  } catch (err: any) {
    console.warn(`[SaleOrders] ${label ?? 'sold'} emails could not be read for their prices:`, err?.message || err);
    return null;
  }
}
