/**
 * Where, when and for how much an item sold (2026-12-28). Backs the organizer's sold list.
 *
 * Sales paid through FindA.Sale (checkout, register) are already Purchase rows and are only read here. Every other sale
 * writes one ItemSaleRecord: marketplace sales as they are detected, and sales the organizer marks by hand.
 *
 * Older sales are read from the records that prove them (an eBay or Etsy ledger row, a sold listing row, an off-platform
 * sale, the item's lastSoldVia tag). What nothing proves stays null, which the app shows as "Not recorded".
 *
 * Writing never blocks or undoes a sale: every write here is best effort, after the stock change has committed.
 */
import { prisma } from '../lib/prisma';
import { cleanSalePrice, getSaleFacts, type SalePriceSource } from './saleFacts';
import { getSoldEmailSource } from './soldEmailSourceGuard';
import { REOPEN_MARKER, SOLD_VIA_TO_JOB_PLATFORM } from './saleReopenGuard';

/** Marketplaces and places an organizer can choose for a sale they mark or correct by hand. */
export const PICKABLE_SALE_CHANNELS = [
  'EBAY', 'FACEBOOK', 'VINTED', 'MERCARI', 'POSHMARK', 'GRAILED', 'CRAIGSLIST', 'ETSY', 'SHOPIFY', 'REVERB', 'DISCOGS',
  'GUMTREE_AU', 'TCGPLAYER', 'IN_PERSON', 'OTHER',
] as const;
export type PickableSaleChannel = (typeof PICKABLE_SALE_CHANNELS)[number];

/** FINDASALE = online checkout, FINDASALE_POS = register, OFF_PLATFORM = marked "outside FindA.Sale" with no place given. */
export type SaleChannel = PickableSaleChannel | 'FINDASALE' | 'FINDASALE_POS' | 'OFF_PLATFORM';

/** BY = it sold on that day or earlier: the last day anything about the sold item changed. */
export type SoldAtBasis = 'ORDER' | 'DETECTED' | 'MARKED' | 'EDITED' | 'BY';

export function isPickableSaleChannel(v: unknown): v is PickableSaleChannel {
  return typeof v === 'string' && (PICKABLE_SALE_CHANNELS as readonly string[]).includes(v);
}

const SOLD_VIA_CHANNEL: Record<string, SaleChannel> = {
  EBAY: 'EBAY',
  FB_NATIVE: 'FACEBOOK',
  FB_EMAIL_ORDER: 'FACEBOOK',
  VINTED: 'VINTED',
  MERCARI: 'MERCARI',
  POSHMARK: 'POSHMARK',
  GRAILED: 'GRAILED',
  ETSY: 'ETSY',
  REVERB: 'REVERB',
  DISCOGS: 'DISCOGS',
  POS: 'FINDASALE_POS',
  STRIPE: 'FINDASALE',
  OFF_PLATFORM_MANUAL: 'OFF_PLATFORM',
};

/** Item.lastSoldVia to a channel. Null for no tag or one this file does not know. */
export function channelFromSoldVia(via: string | null | undefined): SaleChannel | null {
  return SOLD_VIA_CHANNEL[(via ?? '').trim()] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

const validDate = (d: Date | null | undefined): Date | null => (d instanceof Date && !Number.isNaN(d.getTime()) ? d : null);

export interface NewItemSale {
  itemId: string;
  channel: SaleChannel | null;
  soldAt: Date | null;
  soldAtBasis: SoldAtBasis;
  soldPrice?: number | null;
  quantity?: number;
  source: 'MARKETPLACE' | 'MANUAL';
  externalKey?: string | null;
  priceSource?: SalePriceSource;
  /** saleOrderKey() of the marketplace order. */
  orderKey?: string | null;
}

/** Names one marketplace order. An order fills at most one sale, whichever way we hear of it. */
export const saleOrderKey = (channel: string, orderId: string): string => `${channel}:${orderId.trim().slice(0, 120)}`;

/**
 * An order key is unique in the whole table, but an order only says something about the shop that reported it. When another
 * shop's sale already has the key, this shop's sale gets the same key with the shop in it. Look an order up by both forms.
 */
export const shopOrderKey = (orderKey: string, organizerId: string): string => `${orderKey}@shop:${organizerId}`;
export const orderKeysOfShop = (orderKey: string, organizerId: string): string[] => [orderKey, shopOrderKey(orderKey, organizerId)];

export const SHOP_OF_ITEM = { select: { organizerId: true, sale: { select: { organizerId: true } } } } as const;
export const shopOfItem = (item: { organizerId: string | null; sale: { organizerId: string } | null } | null | undefined): string | null =>
  item?.sale?.organizerId ?? item?.organizerId ?? null;

/** The key for a sale whose order's own key is taken: the shop's form when another shop has it, null when this shop has. */
export async function keyBesideOtherShop(itemId: string, orderKey: string, db: any): Promise<string | null> {
  try {
    const [item, holder] = await Promise.all([
      db.item.findUnique({ where: { id: itemId }, ...SHOP_OF_ITEM }),
      db.itemSaleRecord.findUnique({ where: { orderKey }, select: { item: SHOP_OF_ITEM } }),
    ]);
    const shop = shopOfItem(item);
    return shop && holder && shopOfItem(holder.item) !== shop ? shopOrderKey(orderKey, shop) : null;
  } catch {
    return null;
  }
}

/** Saves one sale. A sale already saved under the same key is left as it is. Never throws. */
export async function recordItemSale(sale: NewItemSale, db: any = prisma): Promise<void> {
  const table = db.itemSaleRecord;
  if (!table) return;
  try {
    const soldAt = validDate(sale.soldAt);
    const soldPrice = cleanSalePrice(sale.soldPrice);
    await table.create({
      data: {
        itemId: sale.itemId,
        channel: sale.channel,
        soldAt,
        soldAtBasis: soldAt ? sale.soldAtBasis : null,
        soldPrice,
        priceSource: soldPrice === null ? null : sale.priceSource ?? (sale.source === 'MANUAL' ? 'ORGANIZER' : null),
        quantity: Math.max(1, Math.floor(sale.quantity ?? 1)),
        source: sale.source,
        externalKey: sale.externalKey ?? null,
        orderKey: sale.orderKey ?? null,
      },
    });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      // Another sale already carries this order's id. The sale itself is still a sale, so it is saved without the id, or
      // with the shop's own form of it when the other sale is another shop's.
      if (sale.orderKey && String(err?.meta?.target ?? '').includes('orderKey')) {
        const orderKey = sale.orderKey.includes('@shop:') ? null : await keyBesideOtherShop(sale.itemId, sale.orderKey, db);
        return recordItemSale({ ...sale, orderKey }, db);
      }
      return;
    }
    console.warn(`[ItemSale] could not record the sale of item ${sale.itemId}:`, err?.message || err);
  }
}

const JOB_MATCH_MS = 10 * 60 * 1000;

/**
 * Saves a marketplace sale that was just committed. The listing row the commit wrote for this sale (sold_on_<platform>)
 * becomes the key, so the row is not read a second time as an older sale of its own.
 */
export async function recordDetectedSale(itemId: string, soldVia: string, orderCreatedAt?: Date | null): Promise<void> {
  if (!(prisma as any).itemSaleRecord) return;
  const facts = getSaleFacts();
  const emailDate = validDate(getSoldEmailSource()?.sentAt);
  const orderDate = validDate(facts?.soldAt) ?? validDate(orderCreatedAt) ?? (facts?.lateNotice ? null : emailDate);
  let externalKey: string | null = null;
  const channel = channelFromSoldVia(soldVia);
  if (channel) {
    try {
      const job = await prisma.marketplaceListingJob.findFirst({
        where: {
          itemId,
          action: 'REMOVE',
          status: 'REMOVED',
          lastErrorMessage: { startsWith: `sold_on_${channel.toLowerCase()}` },
          createdAt: { gte: new Date(Date.now() - JOB_MATCH_MS) },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      if (job) externalKey = `job:${job.id}`;
    } catch (err: any) {
      console.warn(`[ItemSale] sold listing row lookup failed for item ${itemId}:`, err?.message || err);
    }
  }
  await recordItemSale({
    itemId,
    channel,
    soldAt: orderDate ?? emailDate ?? new Date(),
    soldAtBasis: orderDate ? 'ORDER' : 'DETECTED',
    soldPrice: facts?.price,
    priceSource: facts?.source,
    orderKey: channel && facts?.orderId ? saleOrderKey(channel, facts.orderId) : null,
    source: 'MARKETPLACE',
    externalKey,
  });
}

/** Saves a sale the organizer marked by hand. Without a chosen place the marketplace stays "Not recorded". */
export async function recordManualSale(sale: {
  itemId: string;
  channel: SaleChannel | null;
  quantity?: number;
  soldPrice?: number | null;
  externalKey?: string;
}): Promise<void> {
  await recordItemSale({ ...sale, soldAt: new Date(), soldAtBasis: 'MARKED', source: 'MANUAL' });
}

/** Takes `units` off the newest sales marked by hand (a row with no units left is closed). Never throws. */
export async function releaseManualSaleUnits(itemId: string, units: number, db: any = prisma): Promise<void> {
  const table = db.itemSaleRecord;
  if (!table) return;
  try {
    let left = units;
    const rows = await table.findMany({
      where: { itemId, source: 'MANUAL', voidedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true, quantity: true },
    });
    for (const r of rows) {
      if (left <= 0) break;
      const taken = Math.min(left, r.quantity);
      left -= taken;
      await table.update({
        where: { id: r.id },
        // The price was for all the units, so it no longer fits the ones that are left.
        data: taken === r.quantity ? { voidedAt: new Date() } : { quantity: r.quantity - taken, soldPrice: null, priceSource: null },
      });
    }
  } catch (err: any) {
    console.warn(`[ItemSale] could not take back a hand-marked sale of item ${itemId}:`, err?.message || err);
  }
}

/**
 * The sale of a single-unit item was cancelled or undone. Closes its records, and marks the older ledger rows that are
 * kept on purpose (eBay, Etsy, sold listing rows) so they are not read as the next sale. Never throws.
 */
export async function voidItemSales(itemId: string): Promise<void> {
  const table = (prisma as any).itemSaleRecord;
  if (!table) return;
  try {
    const now = new Date();
    await table.updateMany({ where: { itemId, voidedAt: null }, data: { voidedAt: now } });
    const older = await loadLedgerRows([itemId]);
    const keys = [
      ...older.ebay.map((e) => ebaySaleKey(e.ebayOrderId, e.ebayLineItemId)),
      ...older.etsy.map((e) => etsySaleKey(e.transactionId)),
      ...older.jobs.map((j) => `job:${j.id}`),
    ];
    if (keys.length) {
      await table.createMany({
        data: keys.map((externalKey) => ({ itemId, source: 'MARKETPLACE', externalKey, voidedAt: now })),
        skipDuplicates: true,
      });
    }
  } catch (err: any) {
    console.warn(`[ItemSale] could not close the sales of item ${itemId}:`, err?.message || err);
  }
}

/** Closes one sale whose order was cancelled while the item's other sales stand. Never throws. */
export async function voidSaleByKey(externalKey: string): Promise<void> {
  const table = (prisma as any).itemSaleRecord;
  if (!table) return;
  try {
    await table.updateMany({ where: { externalKey, voidedAt: null }, data: { voidedAt: new Date() } });
  } catch (err: any) {
    console.warn(`[ItemSale] could not close the sale ${externalKey}:`, err?.message || err);
  }
}

/** The organizer put a sold item back on sale by hand. `unitsReturned` = units given back to stock by that edit. */
export async function onSoldItemMadeAvailable(item: { id: string; stockTotal: number | null }, unitsReturned: number): Promise<void> {
  if ((item.stockTotal ?? 1) <= 1) return voidItemSales(item.id);
  await releaseManualSaleUnits(item.id, unitsReturned > 0 ? unitsReturned : Number.MAX_SAFE_INTEGER);
}

export const purchaseSaleKey = (purchaseId: string): string => `purchase:${purchaseId}`;
export const ebaySaleKey = (orderId: string, lineItemId: string): string => `ebay:${orderId}:${lineItemId}`;
export const etsySaleKey = (transactionId: string): string => `etsy:${transactionId}`;

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

export interface ItemSaleRow {
  /** Names the sale when it is corrected. */
  key: string;
  channel: SaleChannel | null;
  soldAt: string | null;
  soldAtBasis: SoldAtBasis | null;
  soldPrice: number | null;
  /** Where soldPrice was read. Null when there is no price, or it is the payment's own amount. */
  priceSource: SalePriceSource | null;
  /** The recorded amount is what the buyer paid with shipping in it. */
  includesShipping: boolean;
  quantity: number;
  /** False for sales paid through FindA.Sale: the payment is the record. */
  editable: boolean;
  /** Its order did not end as a sale. The copy stays out of stock until the organizer, or a cancelled order, puts it back. */
  canceled?: boolean;
  undone?: UndoneSale;
  /** Set when the buyer came from `channel` but paid through FindA.Sale, such as a Facebook deal rung up at the register. */
  paidVia?: 'FINDASALE' | 'FINDASALE_POS';
}

/** CANCELED = the order was never shipped, RETURNED = the buyer got a refund after it was shipped. */
export type UndoneState = 'CANCELED' | 'RETURNED';

export interface UndoneSale {
  /** Null when the marketplace does not say whether the order was shipped. */
  state: UndoneState | null;
  at: string;
  /** What the buyer wrote about the problem. */
  note: string | null;
  /** The organizer said this copy is not for sale any more. */
  notForSale: boolean;
}

/** An order that was undone and whose copy is back on sale. */
export interface PutBackSale {
  key: string;
  channel: SaleChannel | null;
  state: UndoneState;
  at: string;
  putBackAt: string;
}

export interface ItemSoldInfo {
  sales: ItemSaleRow[];
  /** Orders undone lately, newest first. */
  putBack?: PutBackSale[];
  /** All sales, when there are more than `sales` holds. */
  totalSales: number;
}

export interface SoldInfoItem {
  id: string;
  status: string;
  lastSoldVia?: string | null;
  stockTotal?: number | null;
  stockSold?: number | null;
  listingType?: string | null;
}

export interface SaleEvidence {
  purchases: Array<{
    id: string; amount: number; source: string; createdAt: Date; bulkQuantity: number | null;
    deliveryMethod: string | null; buyerPremiumAmount: number | null; organizerAbsorbedPremium: boolean | null;
  }>;
  records: Array<{
    id: string; channel: string | null; soldAt: Date | null; soldAtBasis: string | null; soldPrice: unknown;
    priceSource?: string | null; quantity: number; externalKey: string | null; voidedAt: Date | null; createdAt: Date;
    orderCanceledAt?: Date | null; orderState?: string | null; orderNote?: string | null; notSellableAt?: Date | null;
  }>;
  ebay: Array<{ ebayOrderId: string; ebayLineItemId: string; quantitySold: number; bulkQuantity: number | null; bulkReleasedAt: Date | null; soldAt: Date }>;
  etsy: Array<{ transactionId: string; quantity: number; soldAt: Date }>;
  offPlatform: Array<{ id: string; quantity: number; reportedAmount: unknown; createdAt: Date }>;
  jobs: Array<{ id: string; platform: string; createdAt: Date }>;
}

const EMPTY_EVIDENCE: SaleEvidence = { purchases: [], records: [], ebay: [], etsy: [], offPlatform: [], jobs: [] };

const decimalToNumber = (v: unknown): number | null => (v === null || v === undefined ? null : cleanSalePrice(Number(v)));

type Ranked = ItemSaleRow & { at: number };

function ranked(row: Omit<ItemSaleRow, 'includesShipping' | 'editable' | 'priceSource'> & Partial<ItemSaleRow>, at: Date): Ranked {
  return { includesShipping: false, priceSource: null, editable: true, ...row, at: at.getTime() };
}

/** Every sale of one item, newest first. Pure. An item that is on sale and has sold nothing gives an empty list. */
export function buildItemSales(item: SoldInfoItem, evidence: Partial<SaleEvidence>): ItemSaleRow[] {
  const ev: SaleEvidence = { ...EMPTY_EVIDENCE, ...evidence };
  const total = item.stockTotal ?? 1;
  const multi = total > 1;
  if (item.listingType === 'CONSIGNOR_TAG') return [];
  if (item.status !== 'SOLD' && !(multi && (item.stockSold ?? 0) > 0)) return [];

  // A note on a payment: where that buyer came from. It is not a sale of its own.
  const cameFrom = new Map(ev.records.filter((r) => !r.voidedAt && r.externalKey?.startsWith('purchase:')).map((r) => [r.externalKey!, r.channel]));
  const proven: Ranked[] = [
    ...ev.purchases.map((p) => {
      const premium = p.organizerAbsorbedPremium ? 0 : p.buyerPremiumAmount ?? 0;
      const via = p.source === 'POS' ? 'FINDASALE_POS' as const : 'FINDASALE' as const;
      const origin = cameFrom.get(purchaseSaleKey(p.id)) as SaleChannel | null | undefined;
      return ranked({
        key: purchaseSaleKey(p.id),
        channel: origin ?? via,
        ...(origin ? { paidVia: via } : {}),
        soldAt: p.createdAt.toISOString(),
        soldAtBasis: 'ORDER',
        soldPrice: cleanSalePrice(p.amount - premium),
        quantity: p.bulkQuantity ?? 1,
        includesShipping: p.deliveryMethod === 'SHIP',
        editable: false,
      }, p.createdAt);
    }),
    ...ev.records.filter((r) => !r.voidedAt && !r.externalKey?.startsWith('purchase:')).map((r) =>
      ranked({
        key: r.externalKey ?? `rec:${r.id}`,
        channel: r.channel as SaleChannel | null,
        soldAt: r.soldAt ? r.soldAt.toISOString() : null,
        soldAtBasis: r.soldAt ? (r.soldAtBasis as SoldAtBasis | null) : null,
        soldPrice: decimalToNumber(r.soldPrice),
        priceSource: decimalToNumber(r.soldPrice) === null ? null : ((r.priceSource ?? null) as SalePriceSource | null),
        quantity: r.quantity,
        ...(r.orderCanceledAt
          ? {
              canceled: true,
              undone: { state: (r.orderState ?? null) as UndoneState | null, at: r.orderCanceledAt.toISOString(), note: r.orderNote ?? null, notForSale: !!r.notSellableAt },
            }
          : {}),
      }, r.soldAt ?? r.createdAt)
    ),
  ];

  const known = new Set(ev.records.map((r) => r.externalKey));
  const older: Ranked[] = [
    ...ev.ebay.filter((e) => !e.bulkReleasedAt).map((e) =>
      ranked({
        key: ebaySaleKey(e.ebayOrderId, e.ebayLineItemId), channel: 'EBAY', soldAt: e.soldAt.toISOString(), soldAtBasis: 'DETECTED',
        soldPrice: null, quantity: e.bulkQuantity ?? e.quantitySold,
      }, e.soldAt)
    ),
    ...ev.etsy.map((e) =>
      ranked({ key: etsySaleKey(e.transactionId), channel: 'ETSY', soldAt: e.soldAt.toISOString(), soldAtBasis: 'ORDER', soldPrice: null, quantity: e.quantity }, e.soldAt)
    ),
    ...ev.offPlatform.map((o) =>
      ranked({
        key: `offplatform:${o.id}`, channel: 'OFF_PLATFORM', soldAt: o.createdAt.toISOString(), soldAtBasis: 'MARKED',
        soldPrice: decimalToNumber(o.reportedAmount), priceSource: decimalToNumber(o.reportedAmount) === null ? null : 'ORGANIZER', quantity: o.quantity,
      }, o.createdAt)
    ),
    ...ev.jobs.map((j) =>
      ranked({ key: `job:${j.id}`, channel: j.platform as SaleChannel, soldAt: j.createdAt.toISOString(), soldAtBasis: 'DETECTED', soldPrice: null, quantity: 1 }, j.createdAt)
    ),
  ].filter((r) => !known.has(r.key));

  const newestFirst = (a: Ranked, b: Ranked) => b.at - a.at;
  const strip = ({ at: _at, ...row }: Ranked): ItemSaleRow => row;
  const viaChannel = channelFromSoldVia(item.lastSoldVia);
  const unknownKey = (): string => {
    const open = new Set(proven.map((r) => r.key));
    let key = `item:${item.id}`;
    for (let n = 2; open.has(key); n++) key = `item:${item.id}:${n}`;
    return key;
  };
  const unknown = (quantity: number, channel: SaleChannel | null): ItemSaleRow => ({
    key: unknownKey(), channel, soldAt: null, soldAtBasis: null, soldPrice: null, priceSource: null, includesShipping: false, quantity, editable: true,
  });

  if (!multi) {
    // One unit has one sale. A ledger row of a sale that was cancelled earlier must not speak for the current one, so an
    // older row counts only when it agrees with the tag of the last sale (or there is no tag).
    const row = [...proven].sort(newestFirst)[0] ?? older.filter((r) => !viaChannel || r.channel === viaChannel).sort(newestFirst)[0];
    return [row ? strip(row) : unknown(1, viaChannel)];
  }

  const rows = [...proven, ...older].sort(newestFirst).map(strip);
  const counted = rows.reduce((n, r) => n + r.quantity, 0);
  const missing = Math.max((item.stockSold ?? 0) - counted, 0) || (rows.length === 0 ? total : 0);
  // The tag names the channel of the last unit only, so it says nothing about several units with no record.
  return missing > 0 ? [...rows, unknown(missing, missing === 1 && rows.length === 0 ? viaChannel : null)] : rows;
}

async function loadLedgerRows(itemIds: string[]) {
  const [ebay, etsy, jobs] = await Promise.all([
    prisma.ebaySoldEvent.findMany({
      where: { itemId: { in: itemIds } },
      select: { itemId: true, ebayOrderId: true, ebayLineItemId: true, quantitySold: true, bulkQuantity: true, bulkReleasedAt: true, soldAt: true },
    }),
    prisma.etsySoldEvent.findMany({
      where: { itemId: { in: itemIds } },
      select: { itemId: true, transactionId: true, quantity: true, soldAt: true },
    }),
    prisma.marketplaceListingJob.findMany({
      where: { itemId: { in: itemIds }, action: 'REMOVE', status: 'REMOVED', lastErrorMessage: { startsWith: 'sold_on_' } },
      select: { id: true, itemId: true, platform: true, createdAt: true },
    }),
  ]);
  return { ebay, etsy, jobs };
}

/** Sale rows per item id. Items that have sold nothing are left out. The caller has already checked who owns the items. */
export async function loadItemSales(items: SoldInfoItem[]): Promise<Map<string, ItemSaleRow[]>> {
  const out = new Map<string, ItemSaleRow[]>();
  const wanted = items.filter((i) => i.listingType !== 'CONSIGNOR_TAG' && (i.status === 'SOLD' || (i.stockSold ?? 0) > 0));
  if (wanted.length === 0) return out;
  const ids = wanted.map((i) => i.id);
  const [purchases, records, ledger, offPlatform] = await Promise.all([
    prisma.purchase.findMany({
      where: { itemId: { in: ids }, status: { in: ['PAID', 'DISPUTED'] }, isTestTransaction: false, source: { in: ['ONLINE', 'POS'] } },
      select: { id: true, itemId: true, amount: true, source: true, createdAt: true, bulkQuantity: true, deliveryMethod: true, buyerPremiumAmount: true, organizerAbsorbedPremium: true },
    }),
    prisma.itemSaleRecord.findMany({ where: { itemId: { in: ids } } }),
    loadLedgerRows(ids),
    prisma.offPlatformSale.findMany({
      where: { itemId: { in: ids } },
      select: { id: true, itemId: true, quantity: true, reportedAmount: true, createdAt: true },
    }),
  ]);
  const by = <T extends { itemId: string | null }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) if (r.itemId) m.set(r.itemId, [...(m.get(r.itemId) ?? []), r]);
    return (id: string) => m.get(id) ?? [];
  };
  const [p, r, e, t, o, j] = [by(purchases), by(records), by(ledger.ebay), by(ledger.etsy), by(offPlatform), by(ledger.jobs)];
  for (const item of wanted) {
    const rows = buildItemSales(item, {
      purchases: p(item.id), records: r(item.id), ebay: e(item.id), etsy: t(item.id), offPlatform: o(item.id), jobs: j(item.id),
    });
    if (rows.length) out.set(item.id, rows);
  }
  return out;
}

/** Most sales sent per item to a list page. A bulk card lot can have hundreds. */
export const MAX_SALES_IN_LIST = 25;

/** How long an item shows that one of its orders was undone and the copy put back. */
const PUT_BACK_SHOWN_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_PUT_BACK_SHOWN = 3;

const loadPutBack = async (itemIds: string[]) =>
  prisma.itemSaleRecord.findMany({
    where: { itemId: { in: itemIds }, orderState: { not: null }, voidedAt: { gte: new Date(Date.now() - PUT_BACK_SHOWN_MS) } },
    orderBy: { voidedAt: 'desc' },
    select: { id: true, itemId: true, channel: true, orderState: true, orderCanceledAt: true, voidedAt: true },
  });

/** For the item lists. A failure only hides the sale details, never the list. */
export async function soldInfoByItemId(items: SoldInfoItem[]): Promise<Record<string, ItemSoldInfo>> {
  try {
    const out: Record<string, ItemSoldInfo> = {};
    const [sales, back] = await Promise.all([
      loadItemSales(items),
      loadPutBack(items.map((i) => i.id)),
    ]);
    for (const [id, rows] of sales) out[id] = { sales: rows.slice(0, MAX_SALES_IN_LIST), totalSales: rows.length };
    for (const r of back) {
      const info = (out[r.itemId] ??= { sales: [], totalSales: 0 });
      if ((info.putBack ??= []).length < MAX_PUT_BACK_SHOWN) {
        info.putBack.push({
          key: r.id, channel: r.channel as SaleChannel | null, state: r.orderState as UndoneState,
          at: (r.orderCanceledAt ?? r.voidedAt!).toISOString(), putBackAt: r.voidedAt!.toISOString(),
        });
      }
    }
    return out;
  } catch (err: any) {
    console.warn('[ItemSale] sale details could not be loaded:', err?.message || err);
    return {};
  }
}

// ---------------------------------------------------------------------------------------------
// Correcting a sale
// ---------------------------------------------------------------------------------------------

/** A key left out is not changed. Null clears the value. */
export interface ItemSalePatch {
  channel?: PickableSaleChannel | null;
  soldAt?: Date | null;
  soldPrice?: number | null;
  /** Of a line of several copies: how many of them this is about. They get a line of their own. */
  copies?: number;
}

/** What a transaction of our database client offers these functions. */
export type SaleTx = Pick<typeof prisma, 'item' | 'itemSaleRecord'>;

export type ItemSaleEditResult = { ok: true; sales: ItemSaleRow[] } | { ok: false; status: number; message: string };

/**
 * Takes `copies` off a line that stands for several copies, before they get a line of their own. The rest stays on it. A line that
 * only comes from the stock count shrinks by itself, except when the stock does not count those copies: then the rest is saved.
 * Gives the source for the new line, or null when the line changed in between.
 */
export async function takeCopiesOff(item: SoldInfoItem, rows: ItemSaleRow[], row: ItemSaleRow, copies: number, tx: SaleTx): Promise<string | null> {
  const where = row.key.startsWith('rec:') ? { id: row.key.slice(4) } : { externalKey: row.key };
  const saved = await tx.itemSaleRecord.findFirst({ where: { ...where, itemId: item.id, voidedAt: null }, select: { id: true, source: true } });
  if (saved) {
    const kept = await tx.itemSaleRecord.updateMany({ where: { id: saved.id, voidedAt: null, quantity: row.quantity }, data: { quantity: row.quantity - copies } });
    return kept.count === 1 ? saved.source : null;
  }
  if (rows.reduce((n, r) => n + r.quantity, 0) > (item.stockSold ?? 0)) {
    await tx.itemSaleRecord.create({ data: { itemId: item.id, channel: row.channel, quantity: row.quantity - copies, source: 'EDIT', externalKey: row.key } });
  }
  return 'EDIT';
}

/** Changes one sale of an item the caller owns. Only the sale's details change: never stock, status or Item.price. */
export async function editItemSale(item: SoldInfoItem, key: string, patch: ItemSalePatch): Promise<ItemSaleEditResult> {
  const rows = (await loadItemSales([item])).get(item.id) ?? [];
  const row = rows.find((r) => r.key === key);
  if (!row) return { ok: false, status: 404, message: 'That sale is no longer on this item. Refresh and try again.' };
  if (!row.editable) {
    return { ok: false, status: 409, message: 'This sale was paid through FindA.Sale, so its details come from the payment and cannot be changed.' };
  }
  const data = {
    channel: row.channel as string | null,
    soldAt: row.soldAt ? new Date(row.soldAt) : null,
    soldAtBasis: row.soldAtBasis as string | null,
    soldPrice: row.soldPrice,
    priceSource: row.priceSource as string | null,
    ...(patch.channel !== undefined ? { channel: patch.channel } : {}),
    ...(patch.soldPrice !== undefined ? { soldPrice: patch.soldPrice, priceSource: patch.soldPrice === null ? null : 'ORGANIZER' } : {}),
    ...(patch.soldAt !== undefined ? { soldAt: patch.soldAt, soldAtBasis: patch.soldAt ? 'EDITED' : null } : {}),
  };
  const copies = patch.copies ?? row.quantity;
  if (copies > row.quantity) return { ok: false, status: 409, message: `This line has ${row.quantity} copies. Refresh and try again.` };
  if (copies < row.quantity) {
    if (!/^(?:item|rec):/.test(key) || row.soldPrice !== null) return { ok: false, status: 409, message: 'These copies were sold together, so they stay on one line.' };
    const done = await prisma.$transaction(async (tx) => {
      const source = await takeCopiesOff(item, rows, row, copies, tx);
      if (source) await tx.itemSaleRecord.create({ data: { ...data, itemId: item.id, quantity: copies, source } });
      return !!source;
    });
    if (!done) return { ok: false, status: 409, message: 'This item just changed. Refresh and try again.' };
  } else if (key.startsWith('rec:')) {
    await prisma.itemSaleRecord.updateMany({ where: { id: key.slice(4), itemId: item.id }, data });
  } else {
    await prisma.itemSaleRecord.upsert({
      where: { externalKey: key },
      update: { ...data, quantity: row.quantity, voidedAt: null },
      create: { ...data, itemId: item.id, quantity: row.quantity, source: 'EDIT', externalKey: key },
    });
    if (key.startsWith('offplatform:') && patch.soldPrice !== undefined) {
      // Keep the off-platform sales log in step.
      await prisma.offPlatformSale.updateMany({ where: { id: key.slice('offplatform:'.length), itemId: item.id }, data: { reportedAmount: patch.soldPrice } });
    }
  }
  return { ok: true, sales: (await loadItemSales([item])).get(item.id) ?? [] };
}

/**
 * A sale on the list that did not happen: a cancelled order, or one sale recorded twice. Takes the row off and gives its copy
 * back to stock. One copy at a time. Kits and card lots count their stock elsewhere, and a FindA.Sale payment is refunded instead.
 * `unasked`: nobody pressed anything, so a single item that has sold somewhere else since is left alone.
 */
export async function removeItemSale(item: SoldInfoItem, key: string, opts: { unasked?: boolean } = {}): Promise<ItemSaleEditResult> {
  const rows = (await loadItemSales([item])).get(item.id) ?? [];
  const row = rows.find((r) => r.key === key);
  if (!row) return { ok: false, status: 404, message: 'That sale is no longer on this item. Refresh and try again.' };
  if (!row.editable) return { ok: false, status: 409, message: 'This sale was paid through FindA.Sale. Refund the payment to put the item back on sale.' };
  const lot = await prisma.itemBulkLot.findUnique({ where: { itemId: item.id }, select: { itemId: true } });
  if ((item.listingType ?? 'FIXED') !== 'FIXED' || lot || row.quantity !== 1) {
    return { ok: false, status: 409, message: 'This sale cannot be taken off here. Change the number in stock on the item instead.' };
  }
  const single = (item.stockTotal ?? 1) <= 1;
  if (opts.unasked && single && item.lastSoldVia && channelFromSoldVia(item.lastSoldVia) !== row.channel) {
    return { ok: false, status: 409, message: 'This item has sold somewhere else since.' };
  }
  // More sales on record than the stock counts: this copy is back in stock already, so only its record is closed.
  const alreadyBack = !single && rows.reduce((n, r) => n + r.quantity, 0) > (item.stockSold ?? 0);
  // The marketplace can go on reporting the listing of this sale as sold. The marker keeps that from selling the item again.
  const markerOn = single && item.status === 'SOLD' ? SOLD_VIA_TO_JOB_PLATFORM[(item.lastSoldVia ?? '').trim()] : undefined;
  const done = await prisma.$transaction(async (tx) => {
    // Only while the item is as it was read: a sale that lands in between is never undone by this.
    const back = await tx.item.updateMany({
      where: { id: item.id, status: item.status as any, stockSold: item.stockSold ?? 0, deletedAt: null },
      data: alreadyBack ? { stockSold: item.stockSold ?? 0 } : {
        stockSold: Math.max((item.stockSold ?? 0) - 1, 0),
        ...(item.status === 'SOLD' ? { status: 'AVAILABLE' as const, lastSoldVia: null } : {}),
      },
    });
    if (back.count !== 1) return false;
    if (row.channel === 'EBAY' && !alreadyBack) await tx.$executeRaw`UPDATE "Item" SET "ebayQuantitySold" = GREATEST("ebayQuantitySold" - 1, 0) WHERE "id" = ${item.id}`;
    if (markerOn) {
      await tx.marketplaceListingJob.create({
        data: { itemId: item.id, action: 'REMOVE', status: 'REMOVED', platform: markerOn, lastAttemptAt: new Date(), lastErrorMessage: REOPEN_MARKER },
      });
    }
    if (key.startsWith('offplatform:')) await tx.offPlatformSale.deleteMany({ where: { id: key.slice('offplatform:'.length), itemId: item.id } });
    if (single) return true; // every record of it is closed below
    const now = new Date();
    const closed = await tx.itemSaleRecord.updateMany({
      where: { itemId: item.id, voidedAt: null, ...(key.startsWith('rec:') ? { id: key.slice(4) } : { externalKey: key }) },
      data: { voidedAt: now },
    });
    // A sale read from an older row has no record yet. This one keeps the row from being read again.
    if (!closed.count && /^(?:job|ebay|etsy):/.test(key)) await tx.itemSaleRecord.create({ data: { itemId: item.id, source: 'EDIT', externalKey: key, voidedAt: now } });
    return true;
  });
  if (!done) return { ok: false, status: 409, message: 'This item just changed. Refresh and try again.' };
  if (single) await voidItemSales(item.id);
  const now = await prisma.item.findUniqueOrThrow({
    where: { id: item.id },
    select: { id: true, status: true, lastSoldVia: true, stockTotal: true, stockSold: true, listingType: true },
  });
  return { ok: true, sales: (await loadItemSales([now])).get(item.id) ?? [] };
}

/** A returned copy that is not fit to sell: it stays out of stock, and is not counted as a sale. */
export async function keepOffSale(item: SoldInfoItem, key: string): Promise<ItemSaleEditResult> {
  const row = (await loadItemSales([item])).get(item.id)?.find((r) => r.key === key);
  if (!row?.undone) return { ok: false, status: 404, message: 'That order is no longer on this item. Refresh and try again.' };
  await prisma.itemSaleRecord.updateMany({
    where: { itemId: item.id, voidedAt: null, ...(key.startsWith('rec:') ? { id: key.slice(4) } : { externalKey: key }) },
    data: { notSellableAt: new Date() },
  });
  return { ok: true, sales: (await loadItemSales([item])).get(item.id) ?? [] };
}
