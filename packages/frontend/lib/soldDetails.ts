/**
 * Where, when and for how much an item sold, as the sold list shows it. Pure: no React, no requests.
 * The rows come from the item lists (`item.soldInfo`, backend services/itemSaleRecords.ts).
 */

export interface ItemSaleRow {
  /** Names the sale when it is corrected (PATCH /items/:id/sales). */
  key: string;
  channel: string | null;
  soldAt: string | null;
  soldAtBasis: 'ORDER' | 'DETECTED' | 'MARKED' | 'EDITED' | null;
  soldPrice: number | null;
  includesShipping: boolean;
  quantity: number;
  /** False for a sale paid through FindA.Sale: the payment is its record. */
  editable: boolean;
}

export interface ItemSoldInfo {
  sales: ItemSaleRow[];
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
  return day;
}

/** What it sold for. The asking price is named as the asking price, never as what it sold for. */
export function soldPriceText(row: Pick<ItemSaleRow, 'soldPrice' | 'includesShipping' | 'quantity'>, askingPrice?: number | null): string {
  if (row.soldPrice !== null) {
    return `Sold for ${formatDollars(row.soldPrice)}${row.quantity > 1 ? ' in all' : ''}${row.includesShipping ? ' with shipping' : ''}`;
  }
  return askingPrice ? `Sold price not recorded, listed at ${formatDollars(askingPrice)}` : 'Sold price not recorded';
}

/** One line above the sales of an item with several copies. Null when there is a single sale of one copy. */
export function soldSummaryText(info: ItemSoldInfo, stockTotal?: number | null): string | null {
  const total = stockTotal ?? 1;
  if (total <= 1 && info.totalSales <= 1) return null;
  if (info.totalSales > info.sales.length) return `${info.totalSales} sales, newest ${info.sales.length} shown`;
  const units = info.sales.reduce((n, s) => n + s.quantity, 0);
  return `${units} of ${Math.max(total, units)} sold`;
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
}

export function saleFormOf(row: ItemSaleRow): SaleForm {
  return {
    channel: row.channel && PICKABLE_CHANNELS.includes(row.channel) ? row.channel : '',
    day: soldDayInput(row.soldAt),
    price: row.soldPrice === null ? '' : row.soldPrice.toFixed(2),
  };
}

export type SalePatch = { key: string; channel?: string | null; soldOn?: string | null; soldPrice?: number | null };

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
  return Object.keys(patch).length > 1 ? { patch } : null;
}
