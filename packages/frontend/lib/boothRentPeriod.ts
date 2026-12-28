/**
 * The days a booth rent charge covers, in plain words. Dates are whole UTC days and periodEnd is the day after the last one,
 * so everything is read in UTC. Same wording as the backend's services/boothRentPeriod.ts.
 */
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RentPeriod {
  periodStart: string;
  periodEnd: string;
  /** First day covered when that is later than periodStart; null or missing means the whole period. */
  coversFrom?: string | null;
}

const month = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
const day = (d: Date) => `${month(d)} ${d.getUTCDate()}`;

/** "December 2026", "December 20 to 31, 2026", "December 31, 2026" */
export function formatRentPeriod({ periodStart, periodEnd, coversFrom }: RentPeriod): string {
  const from = new Date(coversFrom || periodStart);
  const end = new Date(periodEnd);
  const last = new Date(end.getTime() - DAY_MS);
  const year = last.getUTCFullYear();
  if (from.getUTCFullYear() !== year) return `${day(from)}, ${from.getUTCFullYear()} to ${day(last)}, ${year}`;
  if (from.getUTCMonth() !== last.getUTCMonth()) return `${day(from)} to ${day(last)}, ${year}`;
  if (from.getUTCDate() === last.getUTCDate()) return `${day(last)}, ${year}`;
  if (from.getUTCDate() === 1 && end.getUTCDate() === 1) return `${month(last)} ${year}`;
  return `${day(from)} to ${last.getUTCDate()}, ${year}`;
}

/** "January 27, 2027", read in UTC. */
export function formatStartDate(iso: string): string {
  const d = new Date(iso);
  return `${day(d)}, ${d.getUTCFullYear()}`;
}

const STATUS_LABELS: Record<string, string> = {
  COMPLETED: 'Paid',
  PROCESSING: 'Waiting for an answer from the bank',
  FAILED: 'Not paid',
  FAILED_RETRYING: 'Not paid, will be tried again',
  FAILED_FINAL: 'Not paid, no more tries',
  CANCELLED: 'Not charged',
  PENDING: 'Pending',
  PENDING_PAYMENT_METHOD: 'Not paid, no automatic payment',
  UNPAID: 'Not paid, to be paid directly',
  PAID_BY_HAND: 'Paid directly',
  PENDING_SQUARE_ONBOARDING: 'Waits until the organizer connects Square',
  PENDING_STRIPE_ONBOARDING: 'Organizer had not connected payments',
};

/** A rent charge's status in plain words. */
export const rentChargeStatusLabel = (status: string): string => STATUS_LABELS[status] ?? 'Pending';
