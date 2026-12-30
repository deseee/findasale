/**
 * A storefront (saleType RETAIL) is always open and needs the TEAMS plan. The server checks that when one is made, when
 * another sale becomes one and on a copy (STOREFRONT_NEEDS_TEAMS in packages/backend/src/controllers/saleController.ts).
 * One that exists can be edited, closed and reopened on any plan, also by an owner who went to a lower plan or who claimed
 * a shop that was imported.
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
