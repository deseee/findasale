/**
 * The sign-in marker (lib/api.ts) went away in another tab: what does this tab do?
 *
 * - 'leave': nobody is signed in in this browser. Forget the person here too.
 * - 'ask': someone may be: another person signed in right after, or this tab signed in moments ago and the news of the
 *   earlier sign-out arrives late. The server knows who it is.
 */
export const JUST_SIGNED_IN_MS = 10_000;

export function onOtherTabSignOut(tab: { markerIsBack: boolean; signedInAt: number; now: number }): 'leave' | 'ask' {
  const justSignedIn = tab.signedInAt > 0 && tab.now - tab.signedInAt < JUST_SIGNED_IN_MS;
  return tab.markerIsBack || justSignedIn ? 'ask' : 'leave';
}
