/**
 * Reverse auction amounts on the item forms. The seller types dollars; the API takes whole cents
 * (reverseDailyDrop, reverseFloorPrice) and starts the daily drop only when reverseAuction: true comes with both.
 * Pure module, no React.
 */

/** "1.50" to 150, without floating point. Null for blank, negative or part-cent text. */
export function dollarsToCents(text: string | number | null | undefined): number | null {
  const m = /^(\d{0,7})(?:\.(\d{0,2}))?$/.exec(String(text ?? '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  return Number(m[1] || '0') * 100 + Number((m[2] || '').padEnd(2, '0'));
}

/** 150 to "1.50"; blank when there is no amount. */
export const centsToDollars = (cents: number | null | undefined): string =>
  typeof cents === 'number' && Number.isFinite(cents) ? (cents / 100).toFixed(2) : '';

export interface ReverseAuctionFields {
  listingType: 'REVERSE_AUCTION';
  reverseAuction: true;
  reverseDailyDrop: number;
  reverseFloorPrice: number;
}

/** What to send for a reverse auction, or null while an amount is missing or not above 0. */
export function reverseAuctionFields(
  listingType: string | undefined,
  dropCents: number | null | undefined,
  floorCents: number | null | undefined,
): ReverseAuctionFields | null {
  if (listingType !== 'REVERSE_AUCTION' || !dropCents || !floorCents || dropCents < 1 || floorCents < 1) return null;
  return { listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: dropCents, reverseFloorPrice: floorCents };
}

/** Why a reverse auction cannot start yet, or null when it can. Amounts in cents. */
export function reverseAuctionProblem(
  priceCents: number | null | undefined,
  dropCents: number | null | undefined,
  floorCents: number | null | undefined,
): string | null {
  if (!priceCents) return 'Enter a starting price for the reverse auction.';
  if (!dropCents) return 'Enter a daily drop above $0, in dollars and cents.';
  if (!floorCents) return 'Enter a lowest price above $0, in dollars and cents.';
  if (floorCents >= priceCents) return 'The lowest price must be below the price.';
  return null;
}

/**
 * Why the item form cannot be saved as a reverse auction, or null. Two saves are let through without a check: an item
 * whose daily drop was never started and whose amounts are still blank, and a running one with nothing changed (its price
 * may have reached the lowest price).
 */
export function reverseAuctionSaveProblem(
  form: { listingType: string; price: string; reverseDailyDrop?: string; reverseFloorPrice?: string },
  item:
    | { listingType?: string | null; reverseAuction?: boolean; price?: number | string | null; reverseDailyDrop?: number | null; reverseFloorPrice?: number | null }
    | null
    | undefined,
): string | null {
  if (form.listingType !== 'REVERSE_AUCTION') return null;
  const drop = form.reverseDailyDrop ?? '';
  const floor = form.reverseFloorPrice ?? '';
  const priceCents = Math.round((parseFloat(form.price) || 0) * 100);
  if (item?.listingType === 'REVERSE_AUCTION' && !item.reverseAuction && !drop && !floor) return null;
  if (
    item?.reverseAuction &&
    drop === centsToDollars(item.reverseDailyDrop) &&
    floor === centsToDollars(item.reverseFloorPrice) &&
    priceCents === Math.round(Number(item.price || 0) * 100)
  ) {
    return null;
  }
  return reverseAuctionProblem(priceCents, dollarsToCents(drop), dollarsToCents(floor));
}
