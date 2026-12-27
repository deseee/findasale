/**
 * claimOutcome: what happened to a "claim this listing" request (POST /organizers/:id/claim-oauth), and what to tell the
 * person. Three pages send that request (register, the Google/Facebook bridge in _app.tsx, the organizer dashboard),
 * so the wording lives here once.
 *
 * A claim made before the email address is verified is remembered in this browser, for that address only, and the
 * dashboard sends it again once the address is verified.
 */
export type ClaimOutcome = 'CLAIMED' | 'PENDING' | 'VERIFY_EMAIL' | 'ALREADY_CLAIMED' | 'ALREADY_ORGANIZER' | 'NOT_CLAIMABLE' | 'FAILED';

export function classifyClaim(status: number | undefined, data: any): ClaimOutcome {
  if (status !== undefined && status >= 200 && status < 300) return data?.pending ? 'PENDING' : 'CLAIMED';
  switch (data?.error) {
    case 'EMAIL_NOT_VERIFIED': return 'VERIFY_EMAIL';
    case 'ALREADY_CLAIMED': return 'ALREADY_CLAIMED';
    case 'ALREADY_ORGANIZER': return 'ALREADY_ORGANIZER';
    case 'NOT_CLAIMABLE': return 'NOT_CLAIMABLE';
    default: return 'FAILED';
  }
}

export const CLAIM_COPY: Record<ClaimOutcome, { message: string; tone: 'success' | 'info' | 'error' }> = {
  CLAIMED: { message: 'Listing claimed successfully! This is now your dashboard.', tone: 'success' },
  PENDING: { message: 'We received your claim. We check that you run this business and review claims within 2-3 business days.', tone: 'info' },
  VERIFY_EMAIL: { message: 'Almost there. Open the link in the email we sent you to verify your address, then come back to your dashboard and we will finish your claim.', tone: 'info' },
  ALREADY_CLAIMED: { message: 'This listing was just claimed by someone else. Contact support@finda.sale if that seems wrong.', tone: 'error' },
  ALREADY_ORGANIZER: { message: 'Your account already has an organizer profile. Contact support@finda.sale and we will join the two.', tone: 'error' },
  NOT_CLAIMABLE: { message: 'This listing cannot be claimed here. Contact support@finda.sale if it is yours.', tone: 'error' },
  FAILED: { message: "Claiming this listing didn't go through. Contact support@finda.sale and we'll sort it out.", tone: 'error' },
};

const KEY = 'fas_pending_claim';
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function rememberClaim(organizerId: string, email: string, nowMs: number = Date.now()): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ organizerId, email: email.trim().toLowerCase(), at: nowMs }));
  } catch { /* storage blocked: the person can start the claim again from the listing */ }
}

/** The remembered listing for this account, or null. A stale or unreadable entry is dropped. */
export function rememberedClaim(email: string | undefined, nowMs: number = Date.now()): string | null {
  if (!email) return null;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (typeof saved?.organizerId !== 'string' || typeof saved?.at !== 'number' || nowMs - saved.at > MAX_AGE_MS) {
      forgetClaim();
      return null;
    }
    return saved.email === email.trim().toLowerCase() ? saved.organizerId : null;
  } catch {
    forgetClaim();
    return null;
  }
}

export function forgetClaim(): void {
  try { localStorage.removeItem(KEY); } catch { /* storage blocked */ }
}
