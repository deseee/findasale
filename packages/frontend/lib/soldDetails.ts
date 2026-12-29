/**
 * Where, when and for how much an item sold, as the sold list shows it. Pure: no React, no requests.
 * The rows come from the item lists (`item.soldInfo`, backend services/itemSaleRecords.ts).
 */

export interface ItemSaleRow {
  /** Names the sale when it is corrected (PATCH /items/:id/sales). */
  key: string;
  channel: string | null;
  soldAt: string | null;
  /** BY = sold on that day or before. */
  soldAtBasis: 'ORDER' | 'DETECTED' | 'MARKED' | 'EDITED' | 'BY' | null;
  soldPrice: number | null;
  /** Where the price came from. Null for no price and for a FindA.Sale payment. */
  priceSource?: 'ORDER_API' | 'ORDER_EMAIL' | 'ORDER_PAGE' | 'ORDER_SHARE' | 'CHAT' | 'ORGANIZER' | null;
  includesShipping: boolean;
  quantity: number;
  /** False for a sale paid through FindA.Sale: the payment is its record. */
  editable: boolean;
  /** Its order did not end as a sale. The copy stays out of stock until it is put back. */
  canceled?: boolean;
  undone?: UndoneSale;
  /** The buyer came from `channel` and paid through FindA.Sale. */
  paidVia?: 'FINDASALE' | 'FINDASALE_POS';
}

export interface UndoneSale {
  /** CANCELED = never shipped, RETURNED = refunded after it was shipped, null = the marketplace does not say. */
  state: 'CANCELED' | 'RETURNED' | null;
  at: string;
  /** What the buyer wrote about the problem. */
  note: string | null;
  /** The organizer said this copy is not for sale any more. */
  notForSale: boolean;
}

/** An order that was undone and whose copy is back on sale. */
export interface PutBackSale {
  key: string;
  channel: string | null;
  state: 'CANCELED' | 'RETURNED';
  at: string;
  putBackAt: string;
}

export interface ItemSoldInfo {
  sales: ItemSaleRow[];
  putBack?: PutBackSale[];
  totalSales: number;
}

export const NOT_RECORDED = 'Not recorded';

const CHANNEL_LABELS: Record<string, string> = {
  FINDASALE: 'FindA.Sale checkout',
  FINDASALE_POS: 'FindA.Sale register',
  OFF_PLATFORM: 'Outside FindA.Sale',
  EBAY: 'eBay',
  FACEBOOK: 'Facebook Marketplace',
  VINTED: 'Vinted',
  MERCARI: 'Mercari',
  POSHMARK: 'Poshmark',
  GRAILED: 'Grailed',
  CRAIGSLIST: 'Craigslist',
  ETSY: 'Etsy',
  SHOPIFY: 'Shopify',
  REVERB: 'Reverb',
  DISCOGS: 'Discogs',
  GUMTREE_AU: 'Gumtree AU',
  TCGPLAYER: 'TCGplayer',
  IN_PERSON: 'In person',
  OTHER: 'Other',
};

export function channelLabel(channel: string | null): string {
  return channel ? CHANNEL_LABELS[channel] ?? channel : NOT_RECORDED;
}

/** Where one sale was made: "Facebook Marketplace, paid at the FindA.Sale register". */
export function saleChannelText(row: Pick<ItemSaleRow, 'channel' | 'paidVia'>): string {
  if (!row.channel) return 'Marketplace not recorded';
  if (!row.paidVia) return channelLabel(row.channel);
  return `${channelLabel(row.channel)}, paid ${row.paidVia === 'FINDASALE_POS' ? 'at the' : 'through'} ${channelLabel(row.paidVia)}`;
}

type WithSales = { status?: string | null; soldInfo?: ItemSoldInfo | null } | null | undefined;

/** For the Sold tab: a sold item, or one with stock left that has sold some copies. An order that was canceled or sent back is no sale. */
export function hasSales(item: WithSales): boolean {
  const rows = item?.soldInfo?.sales ?? [];
  return rows.some((r) => !r.canceled) || (item?.status === 'SOLD' && !rows.length);
}

/** For the Returned tab: a copy whose order was canceled or refunded and that is not back on sale. */
export function hasReturns(item: WithSales): boolean {
  return !!item?.soldInfo?.sales.some((r) => r.canceled);
}

/** What the organizer can choose, in the order shown. Matches PICKABLE_SALE_CHANNELS on the backend. */
export const PICKABLE_CHANNELS = [
  'EBAY', 'FACEBOOK', 'VINTED', 'MERCARI', 'POSHMARK', 'GRAILED', 'CRAIGSLIST', 'ETSY', 'SHOPIFY', 'REVERB', 'DISCOGS',
  'GUMTREE_AU', 'TCGPLAYER', 'IN_PERSON', 'OTHER',
];

// Item list channelStatus / marketplace-status keys that are not simply the lower-case channel name.
const STATUS_KEY_CHANNEL: Record<string, string> = { gumtreeAu: 'GUMTREE_AU' };

/** Marketplace status keys ("ebay", "gumtreeAu") to pickable channels. Unknown keys are left out. */
export function channelsFromStatusKeys(keys: string[]): string[] {
  const found = new Set(keys.map((k) => STATUS_KEY_CHANNEL[k] ?? k.toUpperCase()));
  return PICKABLE_CHANNELS.filter((c) => found.has(c));
}

/** The marketplaces any of these items is live on, from the Add Items list's channelStatus. */
export function liveChannels(items: Array<{ channelStatus?: Record<string, unknown> | null }>): string[] {
  const keys = items.flatMap((i) =>
    Object.entries(i.channelStatus ?? {}).filter(([, v]) => v === 'PUBLISHED' || v === 'PUBLISHED_INELIGIBLE').map(([k]) => k)
  );
  return channelsFromStatusKeys(keys);
}

/** Choices for "Where did it sell?": the live marketplaces plus in person and other first, the rest behind "More". */
export function soldChannelChoices(live: string[]): { first: string[]; more: string[] } {
  const first = [...PICKABLE_CHANNELS.filter((c) => live.includes(c) && c !== 'IN_PERSON' && c !== 'OTHER'), 'IN_PERSON', 'OTHER'];
  return { first, more: PICKABLE_CHANNELS.filter((c) => !first.includes(c)) };
}

export function formatDollars(n: number): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "Dec 3, 2026", or how we know the day when it is not the marketplace's own date. */
export function soldDateText(row: Pick<ItemSaleRow, 'soldAt' | 'soldAtBasis'>, timeZone?: string): string {
  const d = row.soldAt ? new Date(row.soldAt) : null;
  if (!d || Number.isNaN(d.getTime())) return 'Date not recorded';
  const day = d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone });
  if (row.soldAtBasis === 'DETECTED') return `Found sold ${day}`;
  if (row.soldAtBasis === 'MARKED') return `Marked sold ${day}`;
  if (row.soldAtBasis === 'BY') return `Sold on or before ${day}`;
  return day;
}

/** What it sold for. The asking price is named as the asking price, never as what it sold for. */
export function soldPriceText(row: Pick<ItemSaleRow, 'soldPrice' | 'includesShipping' | 'quantity'>, askingPrice?: number | null): string {
  if (row.soldPrice !== null) {
    return `Sold for ${formatDollars(row.soldPrice)}${row.quantity > 1 ? ' in all' : ''}${row.includesShipping ? ' with shipping' : ''}`;
  }
  return askingPrice ? `Sold price not recorded, listed at ${formatDollars(askingPrice)}` : 'Sold price not recorded';
}

function shortDay(at: string, timeZone?: string): string {
  return new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone });
}

/** How an order that is not a sale ended: "Returned and refunded Oct 22 ($28.00)". */
export function undoneText(row: Pick<ItemSaleRow, 'soldPrice' | 'undone'>, timeZone?: string): string {
  const u = row.undone;
  const how = u?.state === 'RETURNED' ? 'Returned and refunded' : 'Order canceled';
  const price = row.soldPrice !== null ? ` (${formatDollars(row.soldPrice)})` : '';
  return `${how}${u ? ` ${shortDay(u.at, timeZone)}` : ''}${price}${u?.notForSale ? ', not for sale' : ''}`;
}

/** "Vinted order canceled Oct 28, back on sale since Dec 28." */
export function putBackText(b: PutBackSale, timeZone?: string): string {
  return `${b.channel ? channelLabel(b.channel) : 'Marketplace'} order ${b.state === 'RETURNED' ? 'returned' : 'canceled'} ${shortDay(b.at, timeZone)}, back on sale since ${shortDay(b.putBackAt, timeZone)}`;
}

/** Where the sold price came from, in a few words. Null when there is nothing to say. */
export function priceSourceText(row: Pick<ItemSaleRow, 'soldPrice' | 'priceSource' | 'channel' | 'editable' | 'canceled'>): string | null {
  if (row.soldPrice === null || row.canceled) return null;
  if (!row.editable) return 'from the payment';
  const place = row.channel ? channelLabel(row.channel) : 'marketplace';
  if (row.priceSource === 'ORDER_API' || row.priceSource === 'ORDER_PAGE') return `from the ${place} order`;
  if (row.priceSource === 'ORDER_SHARE') return `its share of a ${place} bundle`;
  if (row.priceSource === 'CHAT') return `from the ${row.channel === 'FACEBOOK' ? 'Facebook' : place} chat`;
  if (row.priceSource === 'ORDER_EMAIL') return `from the ${place} sale email`;
  return row.priceSource === 'ORGANIZER' ? 'entered by you' : null;
}

/** Hint in the empty sold price field. The asking price is named as that, so it is never taken for what the buyer paid. */
export function soldPriceHint(row: Pick<ItemSaleRow, 'quantity'>, askingPrice?: number | null): string {
  return askingPrice && row.quantity === 1 ? `Listed at ${formatDollars(askingPrice)}` : 'Not recorded';
}

/** One line above the sales of an item with several copies. Null when there is a single sale of one copy. */
export function soldSummaryText(info: ItemSoldInfo, stockTotal?: number | null): string | null {
  const total = stockTotal ?? 1;
  if (total <= 1 && info.totalSales <= 1) return null;
  if (info.totalSales > info.sales.length) return `${info.totalSales} sales, newest ${info.sales.length} shown`;
  const count = (rows: ItemSaleRow[]) => rows.reduce((n, s) => n + s.quantity, 0);
  const units = count(info.sales.filter((s) => !s.canceled));
  const off = count(info.sales.filter((s) => s.canceled));
  if (!units && !off) return null;
  return `${units} of ${Math.max(total, units + off)} sold${off ? `, ${off} canceled or returned` : ''}`;
}

/** The sale's day as a date input value, in the organizer's own time zone. */
export function soldDayInput(soldAt: string | null): string {
  const d = soldAt ? new Date(soldAt) : null;
  if (!d || Number.isNaN(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export interface SaleForm {
  channel: string;
  day: string;
  price: string;
  copies: string;
}

/** Copies that were marked sold together, with nothing known about them, may have sold one by one. */
export const canSplitSale = (row: ItemSaleRow): boolean => row.quantity > 1 && row.soldPrice === null && /^(?:item|rec):/.test(row.key);

export function saleFormOf(row: ItemSaleRow): SaleForm {
  return {
    channel: row.channel && PICKABLE_CHANNELS.includes(row.channel) ? row.channel : '',
    day: soldDayInput(row.soldAt),
    price: row.soldPrice === null ? '' : row.soldPrice.toFixed(2),
    copies: String(row.quantity),
  };
}

export type SalePatch = { key: string; channel?: string | null; soldOn?: string | null; soldPrice?: number | null; copies?: number };

/** Only the fields the organizer changed. `error` when the price is not an amount. Null when nothing changed. */
export function buildSalePatch(row: ItemSaleRow, form: SaleForm): { patch: SalePatch } | { error: string } | null {
  const before = saleFormOf(row);
  const patch: SalePatch = { key: row.key };
  if (form.channel !== before.channel) patch.channel = form.channel || null;
  if (form.day !== before.day) patch.soldOn = form.day || null;
  if (form.price.trim() !== before.price) {
    const n = form.price.trim() === '' ? null : Number(form.price);
    if (n !== null && !(Number.isFinite(n) && n > 0)) return { error: 'Enter the sold price as an amount, like 12.50.' };
    patch.soldPrice = n;
  }
  if (Object.keys(patch).length === 1) return null;
  const copies = Number(form.copies);
  if (!Number.isInteger(copies) || copies < 1 || copies > row.quantity) return { error: `Enter how many copies this is about, from 1 to ${row.quantity}.` };
  if (copies < row.quantity) patch.copies = copies;
  return { patch };
}
