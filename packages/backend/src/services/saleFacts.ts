/**
 * What the code that notices a marketplace sale knows about it: the price and the date (2026-12-28).
 *
 * The facts travel beside the commit instead of through every signature between an email parser and the stock change.
 * itemSaleRecords.ts reads them when it saves the sale. No database access here, so the parsers stay importable anywhere.
 */
import { AsyncLocalStorage } from 'async_hooks';

const MAX_PRICE = 1_000_000;

/** A sale amount in dollars, or null when it is missing, not a positive number, or absurd. */
export function cleanSalePrice(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 && n <= MAX_PRICE ? Math.round(n * 100) / 100 : null;
}

/** A { value, currency } style amount. Anything that says it is not US dollars is not used. */
export function usdAmount(value: unknown, currency: unknown): number | null {
  return currency === undefined || currency === null || currency === 'USD' ? cleanSalePrice(value) : null;
}

/** "$12.50" or "US$1,200" to a number. Null for other currencies and anything that is not plainly a dollar price. */
export function parseUsdText(text: string | null | undefined): number | null {
  const m = /^(?:US)?\$\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?$/.exec(String(text ?? '').trim());
  return m ? cleanSalePrice(m[1].replace(/,/g, '') + (m[2] ?? '')) : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * "2026-12-03" to a date at noon UTC, so it reads as the same day in every US time zone. Null for anything else, for a
 * day that does not exist, and for a day before 2000 or after today.
 */
export function parseSaleDay(v: unknown, now: Date = new Date()): Date | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T12:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return null;
  return d.getUTCFullYear() >= 2000 && d.getTime() <= now.getTime() + DAY_MS / 2 ? d : null;
}

/**
 * How we know what a sale brought in: the marketplace's own order (API, email or order page), this item's share of a bundle
 * that sold for one price, the price agreed in a Facebook chat, or the organizer's own entry.
 */
export type SalePriceSource = 'ORDER_API' | 'ORDER_EMAIL' | 'ORDER_PAGE' | 'ORDER_SHARE' | 'CHAT' | 'ORGANIZER';

export interface SaleFacts {
  /** What the item sold for, without shipping. */
  price?: number | null;
  /** The marketplace's own date of the sale. */
  soldAt?: Date | null;
  /** The email that told us comes some time after the sale, so its date is when we learned of it. */
  lateNotice?: boolean;
  /** Where the price was read. */
  source?: SalePriceSource;
  /** The marketplace's own id of the order, when the report carries one. */
  orderId?: string | null;
}

const factsStorage = new AsyncLocalStorage<SaleFacts>();

/** Runs `fn` with the sale's price and date visible to recordDetectedSale, however deep the commit is. */
export function runWithSaleFacts<T>(facts: SaleFacts, fn: () => Promise<T>): Promise<T> {
  return factsStorage.run(facts, fn);
}

export function getSaleFacts(): SaleFacts | undefined {
  return factsStorage.getStore();
}
