/**
 * Fills in what a sale brought in, and when, from the marketplace's own orders (2026-12-28).
 *
 * Orders come from four places: a marketplace's API, a sold email, and the seller's own order page read by the extension.
 * Each order is matched to a sale this app already counted. Nothing here sells an item, moves stock or changes a price.
 *
 * What is never done: a price is only written when one order can mean one sale and no other. Two orders for one sale, two
 * items with one title, a bundle, or an order older than the item leave the sale as it was. A price the organizer typed, or
 * one that is already there, is never replaced.
 */
import { createHash } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { loadItemSales, orderKeysOfShop, saleOrderKey, SHOP_OF_ITEM, shopOfItem, shopOrderKey, takeCopiesOff, type ItemSaleRow, type SaleChannel, type SaleTx, type SoldAtBasis, type SoldInfoItem, type UndoneState } from './itemSaleRecords';
import { cleanSalePrice, type SalePriceSource } from './saleFacts';
import { poshmarkCartTitle, truncatePoshmarkTitle } from './poshmarkTitle';
import { SOLD_EMAIL_SRC_TAG, soldEmailSourceHash } from './soldEmailSourceGuard';
import { settleUndoneOrders, type UndoneResult } from './undoneOrders';
import { noteUnmatchedSales } from './unmatchedSales';
import { normalizeListingTitle } from './vintedSoldDetectionService';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_TITLE = 8;
/** A cut-off title must still be long enough to name one listing. */
const MIN_CUT_TITLE = 40;

/** Marketplaces whose orders are matched here. Etsy sales always carry their order's id, see fillPricesByOrder. */
export const SALE_ORDER_CHANNELS = ['EBAY', 'VINTED', 'MERCARI', 'POSHMARK', 'FACEBOOK', 'GRAILED', 'DISCOGS', 'REVERB'] as const;
export type SaleOrderChannel = (typeof SALE_ORDER_CHANNELS)[number];

/** Marketplaces whose order page the extension can read. */
export const SALE_ORDER_PAGE_CHANNELS = ['VINTED', 'MERCARI', 'POSHMARK', 'FACEBOOK'] as const;
export type SaleOrderPageChannel = (typeof SALE_ORDER_PAGE_CHANNELS)[number];

export interface SaleOrder {
  channel: SaleOrderChannel;
  /** The marketplace's own id of the order. */
  orderId: string;
  title: string;
  price: number;
  source: SalePriceSource;
  /** The day it sold, when the source says so. */
  soldAt?: Date | null;
  remoteListingId?: string | null;
  /** The item itself, when the order names it (the SKU this app gave its eBay listing). */
  itemId?: string | null;
  /** Key of the sale row this order already made here (eBay's ledger). */
  saleKey?: string | null;
  /** The marketplace took the order back. It explains a sale recorded here, and completes none. */
  canceled?: boolean;
  /** With `canceled`: CANCELED when it was never shipped, RETURNED when it was refunded after that. Left out when the marketplace does not say. */
  undoneState?: UndoneState | null;
  /** With `canceled`: when, and what the buyer wrote about it. */
  undoneAt?: Date | null;
  undoneNote?: string | null;
  /** Marker key of the sold email, which the listing row it closed also carries. */
  emailKey?: string | null;
}

export type SaleOrderOutcome =
  | 'filled'
  /** This order, or the same sale from another source, is already on record. */
  | 'known'
  | 'no_item'
  /** The item is here but this marketplace is not where it sold, or it has not sold. */
  | 'no_open_sale'
  /** The order is for an item that is still for sale here. */
  | 'for_sale'
  /** The item is recorded as sold somewhere else. */
  | 'elsewhere'
  /** A sale recorded here whose order was cancelled. */
  | 'canceled'
  /** More than one item or sale fits. */
  | 'unclear'
  /** The sale already has another price. */
  | 'other_price';

export interface ImportItem extends SoldInfoItem {
  title: string;
  createdAt: Date;
  sales: ItemSaleRow[];
  /** Marketplaces this app ever listed the item on. */
  listedOn: Set<string>;
  /** "<CHANNEL>:<listing id>" */
  remoteIds: Set<string>;
  /** Hash of a sold email to the key of the sale it made. */
  emailSales: Map<string, string>;
  /** Keys of the sales whose own order is known. No other order can be theirs. */
  ordered?: Set<string>;
}

export interface SaleFill {
  itemId: string;
  /** The sale to complete, or null to add one that was only known as "sold, not recorded". */
  key: string | null;
  quantity: number;
  channel: SaleOrderChannel;
  orderKey: string;
  /** Null when the price is already there and only the date is new. */
  soldPrice: number | null;
  priceSource: SalePriceSource;
  soldAt: Date | null;
  /** Mark the sale: its order was cancelled. Nothing else about it is filled. */
  canceledOn?: Date;
  /** The day the sale already shows, for a sale read from an older record that gets its own row now. */
  shown: { soldAt: string | null; soldAtBasis: SoldAtBasis | null };
}

const isBundle = (title: string): boolean =>
  /^bundle\b/i.test(title.trim()) || /\bbundle (?:of )?\d+ items?\b/i.test(title) || /^\d+ items? in bundle$/i.test(title.trim());

const cutTitle = (t: string): string => t.replace(/\s*(?:\.{3}|…)\s*$/, '');

/** Every form of the item's title a marketplace may show. */
function titleKeys(title: string): string[] {
  const cart = poshmarkCartTitle(title);
  return [...new Set([title, cart, truncatePoshmarkTitle(cart)].map(normalizeListingTitle).filter((k) => k.length >= MIN_TITLE))];
}

function itemsForOrder(order: SaleOrder, items: ImportItem[], byTitle: Map<string, ImportItem[]>): ImportItem[] {
  if (order.saleKey) {
    const own = items.filter((i) => i.sales.some((r) => r.key === order.saleKey));
    if (own.length) return own;
  }
  if (order.itemId) {
    const own = items.filter((i) => i.id === order.itemId);
    if (own.length) return own;
  }
  if (order.emailKey) {
    const hash = soldEmailSourceHash(order.emailKey);
    const own = items.filter((i) => i.emailSales.has(hash));
    if (own.length) return own;
  }
  if (order.remoteListingId) {
    const own = items.filter((i) => i.remoteIds.has(`${order.channel}:${order.remoteListingId}`));
    if (own.length) return own;
  }
  const key = normalizeListingTitle(cutTitle(order.title));
  if (key.length < MIN_TITLE) return [];
  const exact = byTitle.get(key);
  if (exact) return exact;
  // A marketplace may cut a long title. The rest of it must then belong to one item only.
  const cut = key.length >= MIN_CUT_TITLE ? items.filter((i) => titleKeys(i.title).some((t) => t.startsWith(key))) : [];
  return cut.length ? cut : renamedItem(order, key, items);
}

const titleWords = (key: string): Set<string> => new Set(key.split(' ').filter((w) => w.length > 2 || /\d/.test(w)).map((w) => w.replace(/(?<=[a-z]{3})s$/, '')));

/**
 * The title was changed here after the listing was made. The order still names one item when that item has an open sale on
 * this marketplace on the order's own day, nearly all of the order's words and every number are in its title, and no other
 * such item comes close.
 */
function renamedItem(order: SaleOrder, key: string, items: ImportItem[]): ImportItem[] {
  const words = titleWords(key);
  if (!order.soldAt || words.size < 3) return [];
  const scored = items
    .filter((i) => i.sales.some((r) => r.channel === order.channel && openPrice(r) && !!r.soldAt && noticedSoon(order, r)))
    .map((i) => {
      const own = titleWords(normalizeListingTitle(i.title));
      const kept = [...words].filter((w) => own.has(w));
      return { i, share: [...words].every((w) => !/\d/.test(w) || own.has(w)) ? kept.length / words.size : 0 };
    })
    .sort((a, b) => b.share - a.share);
  return scored[0]?.share >= 0.75 && scored[0].share - (scored[1]?.share ?? 0) >= 0.1 ? [scored[0].i] : [];
}

/** Could an order of this day be this sale? A sale is noticed after it happens, never before. */
function dayFits(order: SaleOrder, row: ItemSaleRow): boolean {
  if (!order.soldAt || !row.soldAt) return true;
  const gap = new Date(row.soldAt).getTime() - order.soldAt.getTime();
  if (row.soldAtBasis === 'DETECTED' && hasTime(order.soldAt)) return gap >= -5 * MINUTE_MS;
  return row.soldAtBasis === 'ORDER' || row.soldAtBasis === 'EDITED' ? Math.abs(gap) <= 2 * DAY_MS : gap >= -2 * DAY_MS;
}

const openPrice = (r: ItemSaleRow): boolean => r.editable && r.soldPrice === null && !r.canceled;

const MINUTE_MS = 60 * 1000;
const NOTICED_WITHIN_MS = 4 * DAY_MS;
/** A bundle's email names no items, so its sales were sometimes recorded weeks later. */
const NOTICED_LATE_MS = 21 * DAY_MS;
/** Two orders this close to one sale cannot be told apart by time. */
const SAME_TIME_MS = 30 * MINUTE_MS;

/** A date alone is kept as noon UTC (parseSaleDay), so an order from such a page has a day but no time. */
const hasTime = (d: Date): boolean => d.getTime() % DAY_MS !== DAY_MS / 2;

const gapOf = (o: SaleOrder, r: ItemSaleRow): number => new Date(r.soldAt!).getTime() - o.soldAt!.getTime();

/** The sale was recorded on the order's day or in the few days after it. */
const noticedSoon = (o: SaleOrder, r: ItemSaleRow, within = NOTICED_WITHIN_MS): boolean => dayFits(o, r) && gapOf(o, r) <= within;

/** What an order makes of the sale it belongs to. */
const worth = (o: SaleOrder): string => (o.canceled ? 'canceled' : String(o.price));

/**
 * Pairs dated orders with the dated sales of the same item and marketplace, nearest in time first. A sale that two orders
 * with different prices fit equally well stays open. Gives back the orders that could still be one of the open sales.
 */
function pairByTime(ids: number[], orders: SaleOrder[], open: ItemSaleRow[], fill: (i: number, r: ItemSaleRow) => void, within = NOTICED_WITHIN_MS): number[] {
  let left = [...ids];
  let rows = [...open];
  const fits = (i: number, r: ItemSaleRow) => noticedSoon(orders[i], r, within);
  const near = (i: number, r: ItemSaleRow) => Math.abs(gapOf(orders[i], r));
  const take = (i: number, r: ItemSaleRow) => {
    fill(i, r);
    left = left.filter((x) => x !== i);
    rows = rows.filter((x) => x !== r);
  };
  for (let again = true; again; ) {
    again = false;
    const pairs = left.flatMap((i) => rows.filter((r) => fits(i, r)).map((r) => ({ i, r, d: near(i, r) }))).sort((a, b) => a.d - b.d);
    for (const { i, r, d } of pairs) {
      const rival = left.some((x) => x !== i && worth(orders[x]) !== worth(orders[i]) && fits(x, r) && near(x, r) - d < SAME_TIME_MS);
      if (rival) continue;
      take(i, r);
      again = true;
      break;
    }
  }
  // As many orders as sales on the same few days, all at one price: which is which makes no difference.
  const stuck = left.filter((i) => rows.some((r) => fits(i, r)));
  const their = rows.filter((r) => stuck.some((i) => fits(i, r)));
  if (stuck.length && stuck.length === their.length && new Set(stuck.map((i) => worth(orders[i]))).size === 1) {
    const os = stuck.sort((a, b) => orders[a].soldAt!.getTime() - orders[b].soldAt!.getTime());
    const rs = their.sort((a, b) => a.soldAt!.localeCompare(b.soldAt!));
    if (os.every((i, n) => fits(i, rs[n]))) { os.forEach((i, n) => fill(i, rs[n])); return []; }
  }
  return stuck;
}

/**
 * Pure: which sales these orders complete. `usedOrderKeys` are orders already on record, closed sales included, so an order
 * that was cancelled here is not read as the next sale.
 */
export function planSaleFills(
  items: ImportItem[],
  orders: SaleOrder[],
  usedOrderKeys: Set<string>,
): { fills: SaleFill[]; outcomes: SaleOrderOutcome[] } {
  const byTitle = new Map<string, ImportItem[]>();
  for (const item of items) for (const k of titleKeys(item.title)) byTitle.set(k, [...(byTitle.get(k) ?? []), item]);

  const fills: SaleFill[] = [];
  const outcomes: SaleOrderOutcome[] = orders.map(() => 'no_item');
  const groups = new Map<string, { item: ImportItem; channel: SaleOrderChannel; orders: number[] }>();
  const seen = new Set<string>();

  orders.forEach((order, i) => {
    const orderKey = saleOrderKey(order.channel, order.orderId);
    if (usedOrderKeys.has(orderKey) || seen.has(orderKey)) return void (outcomes[i] = 'known');
    seen.add(orderKey);
    if (order.canceled && !order.soldAt) return void (outcomes[i] = 'known');
    if (isBundle(order.title) || (cleanSalePrice(order.price) === null && !order.canceled)) return void (outcomes[i] = 'unclear');
    let found = itemsForOrder(order, items, byTitle);
    // The item came into the app after this order: the order is about something sold before.
    found = found.filter((it) => !order.soldAt || order.soldAt.getTime() >= it.createdAt.getTime() - DAY_MS);
    if (found.length > 1) {
      // Several items share the title. The order still means one of them when only one sold there.
      const soldThere = found.filter((it) => it.sales.some((r) => r.channel === order.channel));
      if (soldThere.length !== 1) return void (outcomes[i] = 'unclear');
      found = soldThere;
    }
    if (!found.length) return;
    const g = `${found[0].id}|${order.channel}`;
    if (!groups.has(g)) groups.set(g, { item: found[0], channel: order.channel, orders: [] });
    groups.get(g)!.orders.push(i);
  });

  for (const { item, channel, orders: idx } of groups.values()) {
    const taken = new Set<string>();
    let left = idx;
    const fill = (i: number, row: ItemSaleRow | null, priceToo: boolean) => {
      const o = orders[i];
      if (o.canceled) {
        if (!row) return;
        taken.add(row.key);
        outcomes[i] = 'canceled';
        fills.push({
          itemId: item.id, key: row.key, quantity: row.quantity, channel, orderKey: saleOrderKey(channel, o.orderId), soldPrice: null,
          priceSource: o.source, soldAt: null, canceledOn: o.undoneAt ?? o.soldAt ?? new Date(), shown: { soldAt: row.soldAt, soldAtBasis: row.soldAtBasis },
        });
        return;
      }
      const better = !!o.soldAt && (!row || (row.soldAtBasis !== 'ORDER' && row.soldAtBasis !== 'EDITED'));
      if (row) taken.add(row.key);
      outcomes[i] = priceToo || better ? 'filled' : 'known';
      if (!priceToo && !better) return;
      fills.push({
        itemId: item.id, key: row ? row.key : null, quantity: row ? row.quantity : 1, channel,
        orderKey: saleOrderKey(channel, o.orderId), soldPrice: priceToo ? cleanSalePrice(o.price) : null, priceSource: o.source,
        soldAt: better ? o.soldAt! : null,
        shown: { soldAt: row?.soldAt ?? null, soldAtBasis: row?.soldAtBasis ?? null },
      });
    };

    // 1. The email or order that made the sale names it exactly.
    left = left.filter((i) => {
      const key = orders[i].saleKey && item.sales.some((r) => r.key === orders[i].saleKey) ? orders[i].saleKey! : orders[i].emailKey ? item.emailSales.get(soldEmailSourceHash(orders[i].emailKey!)) : undefined;
      const row = key ? item.sales.find((r) => r.key === key && !taken.has(r.key)) : undefined;
      if (!row || row.quantity !== 1) return true;
      if (openPrice(row)) fill(i, row, true);
      else if (row.soldPrice === cleanSalePrice(orders[i].price)) fill(i, row, false);
      else { taken.add(row.key); outcomes[i] = 'other_price'; }
      return false;
    });

    // 2. The same sale heard of twice (email, then order page): same marketplace, same price, a day that fits.
    const priced = item.sales.filter((r) => r.channel === channel && r.soldPrice !== null);
    const gap = (i: number, r: ItemSaleRow) => (orders[i].soldAt && r.soldAt ? Math.abs(gapOf(orders[i], r)) : Infinity);
    const samePriceSale = (i: number) => priced.filter((r) => (
      !taken.has(r.key) && r.quantity === 1 && !r.canceled && r.soldPrice === cleanSalePrice(orders[i].price) && dayFits(orders[i], r)
      // An order that was undone later may only take a sale that is close to it and that no other order made. When both times
      // are known it is the same moment or another sale: taking a neighbour would put a copy back that really sold.
      && (!orders[i].canceled || (r.editable && !!r.soldAt && !item.ordered?.has(r.key) && noticedSoon(orders[i], r)
        && (r.soldAtBasis !== 'ORDER' || !hasTime(orders[i].soldAt!) || !hasTime(new Date(r.soldAt)) || gap(i, r) <= SAME_TIME_MS)))
    )).reduce<ItemSaleRow | undefined>((best, r) => (best && gap(i, best) <= gap(i, r) ? best : r), undefined);
    for (const undone of [false, true]) {
      left = left.filter((i) => {
        const row = !!orders[i].canceled === undone ? samePriceSale(i) : undefined;
        if (!row) return true;
        fill(i, row, false);
        return false;
      });
    }
    if (!left.length) continue;

    // 3. Sales of this marketplace that still need a price.
    const open = item.sales.filter((r) => r.channel === channel && openPrice(r) && r.quantity === 1 && !taken.has(r.key));
    if (open.length) {
      const dated = left.every((i) => orders[i].soldAt) && open.every((r) => r.soldAt && r.soldAtBasis !== 'BY');
      if (dated) {
        const pair = (within: number) => pairByTime(left.filter((i) => outcomes[i] === 'no_item'), orders, open.filter((r) => !taken.has(r.key)), (x, r) => fill(x, r, true), within);
        pair(NOTICED_WITHIN_MS);
        for (const i of pair(NOTICED_LATE_MS)) outcomes[i] = 'unclear';
      } else if ((left = left.filter((i) => !orders[i].canceled || (outcomes[i] = 'known', false))).length) {
        const samePrice = new Set(left.map((i) => orders[i].price)).size === 1;
        const pairs = left.map((i, n) => [i, open[n]] as const);
        // Without days, only equal numbers can be paired, and only when the pairing makes no difference.
        if (left.length === open.length && (samePrice || left.length === 1) && pairs.every(([i, r]) => dayFits(orders[i], r))) for (const [i, r] of pairs) fill(i, r, true);
        else for (const i of left) outcomes[i] = 'unclear';
      }
      left = left.filter((i) => outcomes[i] === 'no_item');
    }
    // A cancelled order that no sale here belongs to needs nothing.
    left = left.filter((i) => !orders[i].canceled || (outcomes[i] = 'known', false));
    if (!left.length) continue;

    // 4. A sale nobody recorded the marketplace of. The order proves it when this app had the item listed there, or when the
    //    order's day is known and falls in the item's time here. Several units need the day: older orders may be from before.
    const blank = item.sales.find((r) => openPrice(r) && (r.channel === null || r.channel === 'OFF_PLATFORM') && !taken.has(r.key));
    const total = item.stockTotal ?? 1;
    // An email never says that the order was cancelled later, so it is no proof for a sale recorded without a marketplace.
    const lasting = left.every((i) => orders[i].source !== 'ORDER_EMAIL');
    if (blank && lasting && total <= 1 && blank.quantity === 1 && left.length === 1 && (item.listedOn.has(channel) || orders[left[0]].soldAt) && dayFits(orders[left[0]], blank)) {
      fill(left[0], blank, true);
      continue;
    }
    if (blank && lasting && total > 1 && blank.key.startsWith('item:') && left.length <= blank.quantity && left.every((i) => orders[i].soldAt)) {
      for (const i of left) fill(i, blank.quantity === 1 ? blank : null, true);
      continue;
    }
    const wrongPrice = item.sales.some((r) => r.channel === channel && r.soldPrice !== null && !taken.has(r.key));
    const lastUnit = total <= 1 && !priced.length && !item.sales.some((r) => r.channel === channel);
    const other: SaleOrderOutcome = !lastUnit ? 'no_open_sale' : item.sales.length ? 'elsewhere' : 'for_sale';
    for (const i of left) outcomes[i] = wrongPrice ? 'other_price' : blank ? 'unclear' : other;
  }
  return { fills, outcomes };
}

// ---------------------------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------------------------

const ownItems = (organizerId: string) => ({
  deletedAt: null,
  listingType: { not: 'CONSIGNOR_TAG' },
  OR: [{ sale: { organizerId, deletedAt: null } }, { saleId: null, organizerId }],
});

/** Every item of one organizer with its sales. Items that have not sold are kept: they decide whether a title is unique. */
export async function loadImportItems(organizerId: string): Promise<ImportItem[]> {
  if (!organizerId) throw new Error('organizerId required'); // never an unscoped lookup
  const items = await prisma.item.findMany({
    where: ownItems(organizerId),
    select: {
      id: true, title: true, status: true, createdAt: true, lastSoldVia: true, stockTotal: true, stockSold: true, listingType: true,
      discogsListingId: true, reverbListingId: true,
    },
  });
  const sold = items.filter((i) => i.status === 'SOLD' || (i.stockSold ?? 0) > 0);
  if (!sold.length) return [];
  const [sales, jobs, withOrder] = await Promise.all([
    loadItemSales(sold),
    prisma.marketplaceListingJob.findMany({
      where: { itemId: { in: sold.map((i) => i.id) } },
      select: { id: true, itemId: true, platform: true, action: true, status: true, remoteListingId: true, lastErrorMessage: true },
    }),
    prisma.itemSaleRecord.findMany({
      where: { itemId: { in: sold.map((i) => i.id) }, orderKey: { not: null }, voidedAt: null },
      select: { id: true, itemId: true, externalKey: true, orderKey: true },
    }),
  ]);
  const orderedOf = new Map<string, typeof withOrder>();
  for (const r of withOrder) if (!namesEmailOnly(r.orderKey)) orderedOf.set(r.itemId, [...(orderedOf.get(r.itemId) ?? []), r]);
  const jobsOf = new Map<string, typeof jobs>();
  for (const j of jobs) jobsOf.set(j.itemId, [...(jobsOf.get(j.itemId) ?? []), j]);
  return items.map((i) => {
    const own = jobsOf.get(i.id) ?? [];
    const remoteIds = new Set(own.filter((j) => j.remoteListingId).map((j) => `${j.platform}:${j.remoteListingId}`));
    if (i.discogsListingId) remoteIds.add(`DISCOGS:${i.discogsListingId}`);
    if (i.reverbListingId) remoteIds.add(`REVERB:${i.reverbListingId}`);
    const emailSales = new Map<string, string>();
    for (const j of own) {
      const at = String(j.lastErrorMessage ?? '').lastIndexOf(SOLD_EMAIL_SRC_TAG);
      if (at >= 0 && j.action === 'REMOVE' && j.status === 'REMOVED') emailSales.set(j.lastErrorMessage!.slice(at + SOLD_EMAIL_SRC_TAG.length), `job:${j.id}`);
    }
    return {
      ordered: new Set((orderedOf.get(i.id) ?? []).map((r) => r.externalKey ?? `rec:${r.id}`)),
      id: i.id, title: i.title, status: i.status, createdAt: i.createdAt, lastSoldVia: i.lastSoldVia, stockTotal: i.stockTotal,
      stockSold: i.stockSold, listingType: i.listingType, sales: sales.get(i.id) ?? [], remoteIds, emailSales,
      listedOn: new Set<string>(own.filter((j) => j.action === 'POST' && j.status === 'POSTED').map((j) => j.platform)),
    };
  });
}

/**
 * A sold email that does not name its order leaves the key of the email on the sale (saleOrderBackfill.ts). Vinted's emails
 * until November 2026 name it by an old number that its order page no longer knows, which is no better.
 */
const namesEmailOnly = (orderKey: string | null): boolean => /^(?:[A-Z]+:mail:|VINTED:\d+(?:@shop:|$))/.test(orderKey ?? '');

/** Gives a sale its real order. The email's key stays on record as used, so a second reading of the email makes no other sale. */
async function setOrder(row: { id: string; itemId: string; orderKey: string | null }, data: Prisma.ItemSaleRecordUpdateManyMutationInput & { orderKey: string }): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const kept = await tx.itemSaleRecord.updateMany({ where: { id: row.id, voidedAt: null, orderKey: row.orderKey }, data });
    if (kept.count !== 1) return false;
    if (row.orderKey) await tx.itemSaleRecord.create({ data: { itemId: row.itemId, source: 'EDIT', orderKey: row.orderKey, voidedAt: new Date() } });
    return true;
  });
}

/** A line of its own for a copy that so far was on the line of several copies without details: the others stay on that line. */
async function oneOffTheLine(itemId: string, copies: number, tx: SaleTx): Promise<boolean> {
  const item = await tx.item.findUniqueOrThrow({ where: { id: itemId }, select: { id: true, status: true, lastSoldVia: true, stockTotal: true, stockSold: true, listingType: true } });
  const rows = (await loadItemSales([item])).get(itemId) ?? [];
  const line = rows.find((r) => r.key.startsWith('item:') && r.quantity > copies && openPrice(r));
  return !line || !!(await takeCopiesOff(item, rows, line, copies, tx));
}

/** Saves one planned fill. False when the sale changed in between, which leaves it as it is. */
async function saveFill(f: SaleFill): Promise<boolean> {
  const data = {
    channel: f.channel,
    orderKey: f.orderKey,
    ...(f.soldPrice !== null ? { soldPrice: f.soldPrice, priceSource: f.priceSource } : {}),
    ...(f.soldAt ? { soldAt: f.soldAt, soldAtBasis: 'ORDER' } : {}),
    ...(f.canceledOn ? { orderCanceledAt: f.canceledOn } : {}),
  };
  const key = f.key ?? `order:${f.orderKey}`;
  try {
    const where = key.startsWith('rec:') ? { id: key.slice(4), itemId: f.itemId } : { externalKey: key, itemId: f.itemId };
    const row = await prisma.itemSaleRecord.findFirst({ where });
    if (row) {
      if (row.voidedAt) return false;
      if (f.canceledOn && namesEmailOnly(row.orderKey)) return await setOrder(row, { orderKey: f.orderKey, orderCanceledAt: f.canceledOn });
      const kept = await prisma.itemSaleRecord.updateMany({
        where: { id: row.id, voidedAt: null, updatedAt: row.updatedAt, ...(f.soldPrice !== null ? { soldPrice: null } : {}) },
        data: { ...data, ...(row.orderKey ? { orderKey: row.orderKey } : {}) },
      });
      return kept.count === 1;
    }
    if (key.startsWith('rec:')) return false;
    const shown = f.shown.soldAt ? { soldAt: new Date(f.shown.soldAt), soldAtBasis: f.shown.soldAtBasis } : {};
    return await prisma.$transaction(async (tx) => {
      if (!f.key && !(await oneOffTheLine(f.itemId, f.quantity, tx))) return false;
      await tx.itemSaleRecord.create({ data: { ...shown, ...data, itemId: f.itemId, quantity: f.quantity, source: 'MARKETPLACE', externalKey: key } });
      return true;
    });
  } catch (err: any) {
    if (err?.code !== 'P2002') console.warn(`[SaleOrders] could not save the sale of item ${f.itemId}:`, err?.message || err);
    return false;
  }
}

export type SaleOrderSummary = Record<SaleOrderOutcome, number>;

const emptySummary = (): SaleOrderSummary => ({ filled: 0, known: 0, no_item: 0, no_open_sale: 0, for_sale: 0, elsewhere: 0, canceled: 0, unclear: 0, other_price: 0 });

export interface BundleLine { title: string; price: number; remoteListingId?: string | null }

/**
 * One order for several items, as one order per item. When the bundle sold for less than its items were listed at, each
 * gets its share of what the buyer paid, to the cent, and is marked as a share.
 */
export function splitBundle(order: SaleOrder, lines: BundleLine[]): SaleOrder[] {
  const paid = Math.round(order.price * 100);
  const listed = lines.map((l) => Math.round(l.price * 100));
  const sum = listed.reduce((a, b) => a + b, 0);
  if (lines.length < 2 || listed.some((c) => c <= 0) || paid <= 0 || paid > sum) return [];
  const cents = listed.map((c) => Math.floor((c * paid) / sum));
  // The cents that rounding left over go to the items that lost the most to it.
  const byLoss = listed.map((c, i) => ({ i, loss: (c * paid) / sum - cents[i] })).sort((a, b) => b.loss - a.loss);
  for (let n = 0, rest = paid - cents.reduce((a, b) => a + b, 0); n < rest; n++) cents[byLoss[n].i]++;
  return lines.map((l, i) => ({
    ...order, orderId: `${order.orderId}:${i + 1}`, title: l.title, remoteListingId: l.remoteListingId ?? null,
    price: cents[i] / 100, source: paid === sum ? order.source : 'ORDER_SHARE',
  }));
}

/**
 * Matches one organizer's marketplace orders to their recorded sales and fills in what is missing. `outcomes` says what
 * became of each order, in order.
 */
export async function applySaleOrders(organizerId: string, orders: SaleOrder[]): Promise<SaleOrderSummary> {
  return (await importSaleOrders(organizerId, orders)).summary;
}

/**
 * Until 2026-12-28 a cancelled order could not see the sale its own email had priced, so it was put on a neighbouring sale
 * without a price. It moves to its own sale, the one of its exact time and price, and the neighbour is a sale again.
 */
async function moveMisplacedOrders(organizerId: string, orders: SaleOrder[]): Promise<void> {
  for (const o of orders) {
    if (!o.soldAt || !hasTime(o.soldAt)) continue;
    const on = await prisma.itemSaleRecord.findFirst({
      where: {
        orderKey: { in: orderKeysOfShop(saleOrderKey(o.channel, o.orderId), organizerId) }, voidedAt: null, soldPrice: null,
        item: ownItems(organizerId) as Prisma.ItemWhereInput,
      },
      select: { id: true, itemId: true, orderKey: true, soldAt: true, orderCanceledAt: true },
    });
    if (!on?.orderKey || !on.soldAt || Math.abs(on.soldAt.getTime() - o.soldAt.getTime()) <= SAME_TIME_MS) continue;
    const near = 5 * MINUTE_MS;
    const own = (await prisma.itemSaleRecord.findMany({
      where: {
        itemId: on.itemId, channel: o.channel, voidedAt: null, quantity: 1, soldPrice: o.price,
        soldAt: { gte: new Date(o.soldAt.getTime() - near), lte: new Date(o.soldAt.getTime() + near) },
      },
      select: { id: true, itemId: true, orderKey: true },
    })).filter((r) => !r.orderKey || namesEmailOnly(r.orderKey));
    if (own.length !== 1) continue;
    await prisma.itemSaleRecord.update({ where: { id: on.id }, data: { orderKey: null, orderCanceledAt: null, orderState: null, orderNote: null } });
    await setOrder(own[0], { orderKey: on.orderKey, orderCanceledAt: on.orderCanceledAt });
    console.log(`[SaleOrders] item ${on.itemId}: a canceled ${o.channel} order moved to its own sale`);
  }
}

/** Canceled orders whose own sale the seller took off before the order was read: they have nothing left to undo. */
async function alreadyTakenOff(organizerId: string, orders: SaleOrder[]): Promise<SaleOrder[]> {
  const near = 5 * MINUTE_MS;
  const canceled = orders.filter((o) => o.canceled && o.soldAt && hasTime(o.soldAt));
  if (!canceled.length) return [];
  const off = await prisma.itemSaleRecord.findMany({
    where: {
      item: ownItems(organizerId) as Prisma.ItemWhereInput, voidedAt: { not: null }, soldPrice: { not: null },
      OR: canceled.map((o) => ({ channel: o.channel, soldAt: { gte: new Date(o.soldAt!.getTime() - near), lte: new Date(o.soldAt!.getTime() + near) } })),
    },
    select: { channel: true, soldAt: true, soldPrice: true, item: { select: { title: true } } },
  });
  return canceled.filter((o) => off.some((r) => (
    r.channel === o.channel && Number(r.soldPrice) === cleanSalePrice(o.price) && Math.abs(r.soldAt!.getTime() - o.soldAt!.getTime()) <= near
    && titleKeys(r.item.title).some((k) => titleKeys(o.title).includes(k))
  )));
}

export async function importSaleOrders(organizerId: string, orders: SaleOrder[]): Promise<{ summary: SaleOrderSummary; outcomes: SaleOrderOutcome[]; undone: UndoneResult }> {
  const summary = emptySummary();
  if (!orders.length) return { summary, outcomes: [], undone: { putBack: [], waiting: [] } };
  const items = await loadImportItems(organizerId);
  const orderKeys = orders.map((o) => saleOrderKey(o.channel, o.orderId));
  const found = await prisma.itemSaleRecord.findMany({
    where: {
      OR: [
        { orderKey: { in: orderKeys.flatMap((k) => orderKeysOfShop(k, organizerId)) } },
        { externalKey: { in: orders.flatMap((o) => (o.saleKey ? [o.saleKey] : [])) }, voidedAt: { not: null } },
      ],
    },
    select: { orderKey: true, externalKey: true, item: SHOP_OF_ITEM },
  });
  // What another shop recorded says nothing about this shop's orders. Its key is only taken, see shopOrderKey().
  const used = found.filter((r) => shopOfItem(r.item) === organizerId);
  const taken = new Set(found.filter((r) => shopOfItem(r.item) !== organizerId).map((r) => r.orderKey));
  const usedRaw = new Set(used.map((u) => u.orderKey));
  const usedKeys = new Set<string | null>(orderKeys.filter((k) => orderKeysOfShop(k, organizerId).some((form) => usedRaw.has(form))));
  const closed = new Set(used.map((u) => u.externalKey));
  for (const o of orders) if (o.saleKey && closed.has(o.saleKey)) usedKeys.add(saleOrderKey(o.channel, o.orderId));
  for (const o of await alreadyTakenOff(organizerId, orders)) usedKeys.add(saleOrderKey(o.channel, o.orderId));
  const { fills, outcomes } = planSaleFills(items, orders, new Set([...usedKeys].filter((k): k is string => !!k)));
  for (const o of outcomes) summary[o]++;
  for (const f of fills) {
    if (await saveFill(taken.has(f.orderKey) ? { ...f, orderKey: shopOrderKey(f.orderKey, organizerId) } : f)) continue;
    summary[f.canceledOn ? 'canceled' : 'filled']--;
    summary.unclear++;
  }
  await moveMisplacedOrders(organizerId, orders.filter((o) => o.canceled));
  // An order we already matched may be cancelled or refunded later, so every one of them is looked at.
  const undone = await settleUndoneOrders(organizerId, orders.filter((o) => o.canceled).map((o) => (
    { orderKey: saleOrderKey(o.channel, o.orderId), state: o.undoneState ?? null, at: o.undoneAt ?? o.soldAt ?? new Date(), note: o.undoneNote }
  )));
  await noteUnmatchedSales(organizerId, orders.filter((o, i) => outcomes[i] === 'no_item' && !o.canceled));
  const odd = orders.flatMap((o, i) => (o.source !== 'ORDER_EMAIL' && (outcomes[i] === 'for_sale' || outcomes[i] === 'elsewhere') ? [`${o.channel} order "${o.title.slice(0, 60)}": ${outcomes[i]}`] : []));
  if (odd.length) console.warn(`[SaleOrders] organizer ${organizerId}: ${odd.length} order(s) do not fit our records: ${odd.slice(0, 20).join('; ')}`);
  return { summary, outcomes, undone };
}

/**
 * A sold item with no date at all gets the last day anything about it changed: it sold on that day or before. Kept once,
 * because a later change to the item would move that day. Items with several copies are left out, they still change.
 */
export async function noteLatestSoldDays(organizerId: string): Promise<number> {
  if (!organizerId) throw new Error('organizerId required'); // never an unscoped lookup
  const items = await prisma.item.findMany({
    where: { ...ownItems(organizerId), status: 'SOLD' },
    select: { id: true, status: true, updatedAt: true, lastSoldVia: true, stockTotal: true, stockSold: true, listingType: true },
  });
  const single = items.filter((i) => (i.stockTotal ?? 1) <= 1);
  const sales = await loadItemSales(single);
  const data = single.flatMap((i) => {
    const row = sales.get(i.id)?.[0];
    return row && !row.soldAt && row.key.startsWith('item:')
      ? [{ itemId: i.id, channel: row.channel, soldAt: i.updatedAt, soldAtBasis: 'BY', source: 'MARKETPLACE', externalKey: row.key }]
      : [];
  });
  return data.length ? (await prisma.itemSaleRecord.createMany({ data, skipDuplicates: true })).count : 0;
}

/** Discogs and Reverb: sales counted before their price was kept, from the orders the sold check just read. Never throws. */
export async function fillOlderApiSales(
  organizerId: string,
  channel: Extract<SaleOrderChannel, 'DISCOGS' | 'REVERB'>,
  orders: Array<{ orderId: string; listingId?: string | null; price?: number | null; soldAt?: string | null }>,
): Promise<void> {
  try {
    const open = await prisma.item.count({ where: { ...ownItems(organizerId), lastSoldVia: channel, soldRecords: { none: { soldPrice: { not: null } } } } });
    if (!open) return;
    const summary = await applySaleOrders(organizerId, orders.flatMap((o) => {
      const at = o.soldAt ? new Date(o.soldAt) : null;
      return o.price && o.listingId
        ? [{ channel, orderId: o.orderId, title: '', remoteListingId: String(o.listingId), price: o.price, source: 'ORDER_API' as const, soldAt: at && !Number.isNaN(at.getTime()) ? at : null }]
        : [];
    }));
    if (summary.filled) console.log(`[SaleOrders] ${channel} organizer ${organizerId}: ${summary.filled} sold price(s) filled`);
  } catch (err: any) {
    console.warn(`[SaleOrders] ${channel} prices could not be filled for organizer ${organizerId}:`, err?.message || err);
  }
}

/** A buyer can still cancel or send back a sale this recent. */
const MAY_BE_UNDONE_MS = 45 * DAY_MS;

/**
 * Which order pages are worth reading: sales with no price that this marketplace may explain, and once a day the orders of a
 * marketplace that sold something lately, because an order can be cancelled or refunded weeks after the sale. Facebook's
 * orders are only read when the seller has the page open, so they are always welcome. A new `key` asks for a new read.
 */
export async function wantedSaleOrders(organizerId: string, now: Date = new Date()): Promise<Array<{ platform: SaleOrderPageChannel; sales: number; key: string }>> {
  const items = await loadImportItems(organizerId);
  const today = now.toISOString().slice(0, 10);
  return SALE_ORDER_PAGE_CHANNELS.flatMap((platform) => {
    const open = items.flatMap((i) =>
      i.sales
        .filter((r) => openPrice(r) && (r.channel === platform || ((r.channel === null || r.channel === 'OFF_PLATFORM') && i.listedOn.has(platform))))
        .map((r) => `${r.key}:${r.quantity}`),
    );
    const recent = items.flatMap((i) => i.sales.filter((r) => r.channel === platform && r.editable && !!r.soldAt && now.getTime() - new Date(r.soldAt).getTime() < MAY_BE_UNDONE_MS));
    if (!open.length && !recent.length) return [];
    const why = [...open.sort(), ...(recent.length ? [today] : [])];
    return [{ platform, sales: Math.max(open.length, recent.length), key: createHash('sha1').update(why.join('|')).digest('hex').slice(0, 16) }];
  });
}

/** eBay and Etsy: the sale already names its order, so the price is looked up instead of matched. */
export async function fillPricesByOrder(opts: {
  channel: Extract<SaleChannel, 'EBAY' | 'ETSY'>;
  organizerId: string;
  sales: Array<{ itemId: string; key: string; quantity: number; orderId: string; lineId: string; seenAt: Date }>;
  /** undefined = could not be read now, null = the order gives no price. */
  read: (orderId: string, lineId: string) => Promise<{ price: number | null; soldAt: Date | null } | null | undefined>;
  limit: number;
}): Promise<{ filled: number; checked: number }> {
  const out = { filled: 0, checked: 0 };
  if (!opts.sales.length) return out;
  const marker = (key: string) => `sale-price:${key}`;
  const [records, looked] = await Promise.all([
    prisma.itemSaleRecord.findMany({
      where: { externalKey: { in: opts.sales.map((s) => s.key) } },
      select: { externalKey: true, soldPrice: true, voidedAt: true, priceSource: true },
    }),
    prisma.processedWebhookEvent.findMany({ where: { eventId: { in: opts.sales.map((s) => marker(s.key)) } }, select: { eventId: true } }),
  ]);
  const settled = new Set(records.filter((r) => r.voidedAt || r.soldPrice !== null).map((r) => r.externalKey));
  const done = new Set(looked.map((l) => l.eventId));
  for (const s of opts.sales) {
    if (out.checked >= opts.limit) break;
    if (settled.has(s.key) || done.has(marker(s.key))) continue;
    out.checked++;
    const got = await opts.read(s.orderId, s.lineId);
    if (got === undefined) continue; // read again on a later run
    const price = cleanSalePrice(got?.price);
    if (price === null) {
      // No use asking for the same order every run. The marker is pruned after a month.
      await prisma.processedWebhookEvent.create({ data: { eventId: marker(s.key), status: 'COMPLETED' } }).catch(() => undefined);
      continue;
    }
    const data = { channel: opts.channel, soldPrice: price, priceSource: 'ORDER_API', ...(got!.soldAt ? { soldAt: got!.soldAt, soldAtBasis: 'ORDER' } : {}) };
    try {
      const kept = await prisma.itemSaleRecord.updateMany({ where: { externalKey: s.key, voidedAt: null, soldPrice: null }, data });
      if (kept.count === 0) await prisma.itemSaleRecord.create({ data: { soldAt: s.seenAt, soldAtBasis: 'DETECTED', ...data, itemId: s.itemId, quantity: s.quantity, source: 'MARKETPLACE', externalKey: s.key } });
      out.filled++;
    } catch (err: any) {
      if (err?.code !== 'P2002') console.warn(`[SaleOrders] could not save the ${opts.channel} price of item ${s.itemId}:`, err?.message || err);
    }
  }
  if (out.filled) console.log(`[SaleOrders] ${opts.channel} organizer ${opts.organizerId}: ${out.filled} sold price(s) filled from ${out.checked} order(s)`);
  return out;
}
