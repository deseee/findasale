/**
 * A sale has to end after it starts. One day is fine, as long as it closes after it opens. The forms say the same with more
 * detail (packages/frontend/lib/saleDateForm.ts); this is for whatever reaches the API without them.
 */
export const SALE_ENDS_BEFORE_START = {
  code: 'SALE_DATES_INVALID',
  message: 'The sale has to end after it starts. Check the dates and the opening and closing times.',
};

export function endsAfterStart(startDate: Date | string, endDate: Date | string): boolean {
  return new Date(endDate).getTime() > new Date(startDate).getTime();
}
