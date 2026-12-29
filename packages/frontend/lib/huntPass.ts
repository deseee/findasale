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
