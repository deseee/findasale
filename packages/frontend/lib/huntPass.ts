/**
 * Hunt Pass display helpers. The server decides who holds the pass (backend lib/huntPass.ts): paid or trial,
 * or Grandmaster rank, which includes it free. huntPassActive stays the paid/trial flag only, so it is kept as
 * a fallback for payloads that do not carry hasHuntPass.
 */
export type HuntPassSource = 'rank' | 'paid' | null;

interface HuntPassHolder {
  hasHuntPass?: boolean;
  huntPassSource?: HuntPassSource;
  huntPassActive?: boolean;
}

export const userHasHuntPass = (u: HuntPassHolder | null | undefined): boolean =>
  !!(u?.hasHuntPass || u?.huntPassActive);

export const huntPassIncludedWithRank = (u: HuntPassHolder | null | undefined): boolean =>
  u?.huntPassSource === 'rank';

/** The day a pass ends or renews, "October 28, 2026". In UTC, like the server's messages (backend routes/streaks.ts). */
export function huntPassDate(iso: string | null | undefined): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/** Grandmaster perk about the included pass. */
export const INCLUDED_PASS_PERK = 'Hunt Pass included free: see Rare and Legendary items right away';

/** A rank's perks as shown to the member who holds the rank: the included pass only when the server says they have it. */
export const ownRankPerks = (perks: string[], huntPassIncluded: boolean): string[] =>
  huntPassIncluded ? perks : perks.filter((perk) => perk !== INCLUDED_PASS_PERK);

export const grandmasterEarlyAccessPerk = (huntPassIncluded: boolean): string =>
  huntPassIncluded ? '6-hour early access (with your included Hunt Pass you see them right away)' : '6-hour early access';

export interface TrialResult {
  /** Take the offer off the page. */
  hideOffer: boolean;
  tone: 'success' | 'info' | 'error';
  message: string;
  /** What changed on the member, for AuthContext updateUser. */
  user?: { huntPassActive?: boolean; huntPassExpiry?: string; hasHuntPass: boolean; huntPassSource: HuntPassSource };
}

/** Starts the 7-day trial (POST /users/hunt-pass/trial). Never throws: every refusal comes back as a message to show. */
export async function startHuntPassTrial(post: (url: string) => Promise<{ data: any }>): Promise<TrialResult> {
  try {
    const { data } = await post('/users/hunt-pass/trial');
    return {
      hideOffer: true,
      tone: 'success',
      message: data?.message || 'Hunt Pass trial activated! Enjoy 7 days of 1.5x XP and early access.',
      user: {
        huntPassActive: true,
        huntPassExpiry: data?.huntPassExpiry ?? undefined,
        hasHuntPass: data?.hasHuntPass ?? true,
        huntPassSource: data?.huntPassSource ?? 'paid',
      },
    };
  } catch (err: any) {
    const { status, data } = err?.response ?? {};
    if (status === 409 && data?.code === 'HUNT_PASS_INCLUDED') {
      return { hideOffer: true, tone: 'info', message: data.message, user: { hasHuntPass: true, huntPassSource: 'rank' } };
    }
    if (status === 409) {
      return { hideOffer: true, tone: 'info', message: 'You already used your free Hunt Pass trial, or already had a pass.' };
    }
    if (status === 401) return { hideOffer: false, tone: 'error', message: 'Please sign in again, then start your trial.' };
    return { hideOffer: false, tone: 'error', message: 'We could not start your trial. Please try again.' };
  }
}
