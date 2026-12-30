/**
 * A storefront (saleType RETAIL) is always open and needs the TEAMS plan. The server checks that when one is made, copied,
 * published or reopened (STOREFRONT_NEEDS_TEAMS in packages/backend/src/controllers/saleController.ts). Closing one is
 * always possible, also for an owner who went to a lower plan or who claimed a shop that was imported.
 * Tested in lib/__tests__/storefrontPlan.test.ts.
 */

export interface StorefrontRefusal {
  upgradeUrl: string;
}

/** What to show (components/StorefrontPlanNotice.tsx) when the server refused because a storefront needs another plan, else null. */
export function storefrontRefusal(error: unknown): StorefrontRefusal | null {
  const data = (error as { response?: { data?: { code?: string; upgradeUrl?: string } } } | null)?.response?.data;
  return data?.code === 'RETAIL_MODE_REQUIRES_TEAMS' ? { upgradeUrl: data.upgradeUrl || '/pricing' } : null;
}

/** The question before a live sale is closed. `tierKnown` is false while the plan couldn't be read (useOrganizerTier). */
export function closeSaleMessage(saleType: string | null | undefined, { hasTeams, tierKnown }: { hasTeams: boolean; tierKnown: boolean }): string {
  if (saleType !== 'RETAIL' || hasTeams) return 'Close this sale early? You can reopen it later from your dashboard.';
  return `Close this storefront? Reopening it needs the TEAMS plan${
    tierKnown ? ', which you don\'t have now. You could only open it as a storefront again after upgrading.' : '.'
  }`;
}
