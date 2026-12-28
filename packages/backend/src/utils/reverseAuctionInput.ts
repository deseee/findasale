/**
 * Reverse auction fields on the item create and update endpoints.
 *
 * One unit everywhere: Item.price is dollars, reverseDailyDrop and reverseFloorPrice are whole cents. Forms convert what
 * the seller types to cents before sending it.
 *
 * reverseAuctionJob lowers an item only while reverseAuction is true and reverseStartDate has passed. That flag is set
 * only when the request itself sends reverseAuction: true together with both amounts, so amounts saved on an item whose
 * daily drop was never started are not used until the seller enters them again.
 */

export interface ReverseAuctionRefusal {
  ok: false;
  message: string;
  code: 'REVERSE_AUCTION_INVALID' | 'REVERSE_AUCTION_NOT_STARTED';
  field: string;
}

type Result<T> = { ok: true; data: T } | ReverseAuctionRefusal;

const INT4_MAX = 2147483647;

const refuse = (field: string, message: string, code: ReverseAuctionRefusal['code'] = 'REVERSE_AUCTION_INVALID'): ReverseAuctionRefusal =>
  ({ ok: false, message, code, field });

const isBlank = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const isOn = (v: unknown): boolean => v === true || v === 'true';

/** Whole cents above 0, or null. Text with a decimal point is refused, not cut off. */
function wholeCents(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,10}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n > 0 && n <= INT4_MAX ? n : null;
}

const DROP_MESSAGE = 'The daily drop must be a whole number of cents, above 0.';
const FLOOR_MESSAGE = 'The lowest price must be a whole number of cents, above 0.';
const FLOOR_BELOW_PRICE = 'The lowest price must be below the price.';

function parseStartDate(raw: unknown): Date | null {
  const d = new Date(raw as string);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface ReverseAuctionCreateData {
  reverseAuction: boolean;
  reverseDailyDrop: number | null;
  reverseFloorPrice: number | null;
  reverseStartDate: Date | null;
}

export function reverseAuctionForCreate(
  body: Record<string, unknown>,
  price: number | null,
  now: Date = new Date(),
): Result<ReverseAuctionCreateData & { listingType?: 'REVERSE_AUCTION' }> {
  const on = isOn(body.reverseAuction);
  if (!on && body.listingType !== 'REVERSE_AUCTION') {
    return { ok: true, data: { reverseAuction: false, reverseDailyDrop: null, reverseFloorPrice: null, reverseStartDate: null } };
  }
  if (!on) {
    return refuse('reverseAuction', 'Reload this page, then enter the daily drop and the lowest price again.', 'REVERSE_AUCTION_NOT_STARTED');
  }
  if (!isBlank(body.listingType) && body.listingType !== 'REVERSE_AUCTION') {
    return refuse('listingType', 'A daily price drop needs the reverse auction listing type.');
  }
  if (price === null || !(price > 0)) return refuse('price', 'A reverse auction needs a starting price.');
  const drop = wholeCents(body.reverseDailyDrop);
  if (drop === null) return refuse('reverseDailyDrop', DROP_MESSAGE);
  const floor = wholeCents(body.reverseFloorPrice);
  if (floor === null) return refuse('reverseFloorPrice', FLOOR_MESSAGE);
  if (floor >= Math.round(price * 100)) return refuse('reverseFloorPrice', FLOOR_BELOW_PRICE);
  const start = isBlank(body.reverseStartDate) ? now : parseStartDate(body.reverseStartDate);
  if (!start) return refuse('reverseStartDate', 'The start date is not a valid date.');
  return {
    ok: true,
    data: { listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: drop, reverseFloorPrice: floor, reverseStartDate: start },
  };
}

export interface ReverseAuctionCurrent {
  listingType: string | null;
  reverseAuction: boolean;
  reverseDailyDrop: number | null;
  reverseFloorPrice: number | null;
  reverseStartDate: Date | null;
}

export interface ReverseAuctionPriceContext {
  /** The price this save leaves on the item, in dollars. */
  price: number | null;
  /** The request sends a price. */
  priceSent: boolean;
  /** The price differs from the stored one. */
  priceChanged: boolean;
  /** The item is a draft and stays one: its price may still be an unsaved entry on the page. */
  draft: boolean;
}

/** The reverse auction columns an update writes; empty when it touches none of them. */
export function reverseAuctionForUpdate(
  body: Record<string, unknown>,
  item: ReverseAuctionCurrent,
  ctx: ReverseAuctionPriceContext,
  now: Date = new Date(),
): Result<Partial<ReverseAuctionCreateData>> {
  const type = body.listingType !== undefined ? body.listingType : item.listingType;
  const on = isOn(body.reverseAuction);

  if (type !== 'REVERSE_AUCTION') {
    if (on) return refuse('listingType', 'A daily price drop needs the reverse auction listing type.');
    // Another listing type stops the daily drop.
    const stop = item.reverseAuction && (body.listingType !== undefined || body.reverseAuction !== undefined);
    return { ok: true, data: stop ? { reverseAuction: false } : {} };
  }

  if (body.reverseAuction !== undefined && !on) return { ok: true, data: { reverseAuction: false } };

  const running = item.reverseAuction && !!item.reverseStartDate;
  const starting = on && !running;

  if (!running && !starting) {
    // Never started: amounts may be saved, but nothing drops.
    const data: Partial<ReverseAuctionCreateData> = {};
    if (body.reverseDailyDrop !== undefined) {
      const none = isBlank(body.reverseDailyDrop) || Number(body.reverseDailyDrop) === 0;
      const drop = none ? null : wholeCents(body.reverseDailyDrop);
      if (!none && drop === null) return refuse('reverseDailyDrop', DROP_MESSAGE);
      data.reverseDailyDrop = drop;
    }
    if (body.reverseFloorPrice !== undefined) {
      const none = isBlank(body.reverseFloorPrice) || Number(body.reverseFloorPrice) === 0;
      const floor = none ? null : wholeCents(body.reverseFloorPrice);
      if (!none && floor === null) return refuse('reverseFloorPrice', FLOOR_MESSAGE);
      data.reverseFloorPrice = floor;
    }
    return { ok: true, data };
  }

  if (starting && (isBlank(body.reverseDailyDrop) || isBlank(body.reverseFloorPrice))) {
    return refuse(isBlank(body.reverseDailyDrop) ? 'reverseDailyDrop' : 'reverseFloorPrice', 'Enter the daily drop and the lowest price to start the reverse auction.', 'REVERSE_AUCTION_NOT_STARTED');
  }

  const data: Partial<ReverseAuctionCreateData> = {};
  let floor = item.reverseFloorPrice;
  let changed = starting || ctx.priceChanged || (ctx.draft && ctx.priceSent);
  if (body.reverseDailyDrop !== undefined && (starting || Number(body.reverseDailyDrop) !== item.reverseDailyDrop)) {
    const drop = wholeCents(body.reverseDailyDrop);
    if (drop === null) return refuse('reverseDailyDrop', DROP_MESSAGE);
    data.reverseDailyDrop = drop;
    changed = true;
  }
  if (body.reverseFloorPrice !== undefined && (starting || Number(body.reverseFloorPrice) !== item.reverseFloorPrice)) {
    floor = wholeCents(body.reverseFloorPrice);
    if (floor === null) return refuse('reverseFloorPrice', FLOOR_MESSAGE);
    data.reverseFloorPrice = floor;
    changed = true;
  }
  // A daily drop that already reached the lowest price has price = lowest price, so an unrelated save is not checked.
  if (changed && !(ctx.draft && !ctx.priceSent)) {
    if (ctx.price === null || !(ctx.price > 0)) {
      if (!ctx.draft) return refuse('price', 'A reverse auction needs a price.');
    } else if (floor !== null && floor >= Math.round(ctx.price * 100)) {
      return refuse('reverseFloorPrice', FLOOR_BELOW_PRICE);
    }
  }
  if (!isBlank(body.reverseStartDate)) {
    const start = parseStartDate(body.reverseStartDate);
    if (!start) return refuse('reverseStartDate', 'The start date is not a valid date.');
    data.reverseStartDate = start;
  } else if (starting) {
    data.reverseStartDate = now;
  }
  if (starting) data.reverseAuction = true;
  return { ok: true, data };
}
