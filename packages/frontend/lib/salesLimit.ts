/**
 * The next plan up from an organizer's own, with how many sales it runs at once, for the notice shown when their plan's
 * limit stops a publish. The numbers are the server's (packages/backend/src/constants/tierLimits.ts). Null on the top
 * plan, and for a plan we don't know: then only the limit itself is shown.
 */
const NEXT_PLAN: Record<string, { name: 'PRO' | 'TEAMS'; sales: string }> = {
  SIMPLE: { name: 'PRO', sales: 'PRO runs up to 3 sales at once.' },
  PRO: { name: 'TEAMS', sales: 'TEAMS has no limit on sales at once.' },
};

export const nextPlanUp = (tier: string | null | undefined): { name: 'PRO' | 'TEAMS'; sales: string } | null =>
  NEXT_PLAN[tier ?? ''] ?? null;
