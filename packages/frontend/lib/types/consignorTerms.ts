/**
 * Consignor terms and payout account changes, as the consignor endpoints send them.
 * Terms are ready-made text from the server ("70%", or the price bands).
 */

export interface ConsignorTermsInfo {
  /** What the organizer set on the consignor. */
  offered: string;
  /** What items brought in now come in under. */
  current: string;
  /** True until the consignor accepted the offered terms. */
  waiting: boolean;
  askedAt: string | null;
  accepted: { at: string; terms: string | null; text?: string | null } | null;
}

export interface PayoutAccountPending {
  id: string;
  requestedAt: string;
  confirmBy: 'CONSIGNOR' | 'ORGANIZER';
  /** False when the confirmation email could not be sent. */
  linkSent: boolean;
}

export interface TermsAskedOutcome {
  sent: boolean;
  reason?: string;
}

export const PAYOUT_ACCOUNT_WAITING_LABEL = 'New payout account waiting for confirmation';

/** Shown after a consignor was saved with a changed split. Null when there is nothing to add. */
export function termsAskedMessage(asked: TermsAskedOutcome | null | undefined): string | null {
  if (!asked) return null;
  if (asked.sent) return 'New split saved. We emailed the consignor to accept it.';
  if (asked.reason === 'NOT_NEEDED') return null;
  if (asked.reason === 'NO_EMAIL') {
    return 'New split saved. There is no email on file, so open their portal link together to accept it.';
  }
  if (asked.reason === 'ALREADY_ASKED') return 'The consignor was asked to accept this split already.';
  return 'New split saved, but we could not email the consignor. Send them their portal link to accept it.';
}

/** True when new items still come in under earlier terms because the consignor has not accepted the new ones. */
export const keepsEarlierTerms = (t: ConsignorTermsInfo | null | undefined): boolean =>
  !!t && t.waiting && t.current !== t.offered;
