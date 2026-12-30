/**
 * A sale has to end after it starts. One day is fine, as long as it closes after it opens. The forms say the same with more
 * detail (packages/frontend/lib/saleDateForm.ts); this is for whatever reaches the API without them.
 */
export const SALE_ENDS_BEFORE_START = {
  code: 'SALE_DATES_INVALID',
  message: 'The sale has to end after it starts. Check the dates and the opening and closing times.',
};

/** One of the days closes before it opens, lasts over 24 hours or overlaps another. */
export const SALE_DAYS_INVALID = {
  code: 'SALE_DAYS_INVALID',
  message: 'Check the hours of each day. Every day has to close after it opens, and days can\'t overlap.',
};

/** A storefront that becomes a sale with dates while shoppers see it. */
export const SALE_DATES_REQUIRED = {
  code: 'SALE_DATES_REQUIRED',
  message: 'A storefront is always open, so this sale has no dates yet. Set the start and end date.',
};

export function endsAfterStart(startDate: Date | string, endDate: Date | string): boolean {
  return new Date(endDate).getTime() > new Date(startDate).getTime();
}
