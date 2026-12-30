/**
 * Shown where the server refused a storefront because it needs the TEAMS plan, with the way to upgrade. Edit-sale, both
 * dashboards and "Save draft" on create-sale; a refused publish there has its own on the last step, with a button to publish
 * as another kind of sale.
 */
import React, { useEffect, useRef } from 'react';
import Link from 'next/link';
import type { StorefrontRefusal } from '../lib/storefrontPlan';

interface Props {
  /** Scrolls into view for each new one. */
  refusal: StorefrontRefusal;
  onDismiss: () => void;
  /** What upgrading gives here, after "An always-on Storefront is a TEAMS-tier feature." */
  children: React.ReactNode;
  className?: string;
}

export default function StorefrontPlanNotice({ refusal, onDismiss, children, className = '' }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [refusal]);
  return (
    <div ref={ref} role="alert" className={`p-4 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg ${className}`}>
      <p className="font-semibold text-amber-900 dark:text-amber-100 mb-1">Storefront requires TEAMS</p>
      <p className="text-sm text-amber-800 dark:text-amber-200 mb-3">An always-on Storefront is a TEAMS-tier feature. {children}</p>
      <Link
        href={refusal.upgradeUrl}
        className="inline-flex items-center min-h-[44px] bg-amber-600 hover:bg-amber-700 text-white font-semibold px-4 rounded-lg transition-colors"
      >
        Upgrade to TEAMS
      </Link>
      <button
        type="button"
        onClick={onDismiss}
        className="ml-4 min-h-[44px] text-amber-700 dark:text-amber-300 font-semibold underline hover:no-underline"
      >
        Dismiss
      </button>
    </div>
  );
}
