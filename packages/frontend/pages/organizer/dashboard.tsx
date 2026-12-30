/**
 * Organizer Dashboard: Redesigned S350
 *
 * State-aware dashboard for organizers showing:
 * - State 1: New organizer (0 sales): welcome hero + 3-step path + benefits
 * - State 2: Active organizer (DRAFT or PUBLISHED sale): sale status widget + quick actions + tier progress
 * - State 3: Between sales (all ENDED): congratulations + past sales archive
 */

import React, { useState, useEffect, useRef } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import { useAuth } from '../../components/AuthContext';
import { useRedirectWhen } from '../../hooks/useRedirect';
import { accessDeniedPath } from '../../lib/loginArrival';
import { CLAIM_COPY, classifyClaim, forgetClaim, rememberedClaim } from '../../lib/claimOutcome';
import { useToast } from '../../components/ToastContext';
import { useOrganizerTier } from '../../hooks/useOrganizerTier';
import { useMyWorkspace } from '../../hooks/useWorkspace';
import { TierGatedButton } from '../../components/TierGatedNav';
import WorkspaceInvitationBanner from '../../components/WorkspaceInvitationBanner';
import SaleCard from '../../components/SaleCard';
import ReputationTier from '../../components/ReputationTier';
import OrganizerTierBadge from '../../components/OrganizerTierBadge';
import Tooltip from '../../components/Tooltip';
import SaleQRCode from '../../components/SaleQRCode';
import FlashDealForm from '../../components/FlashDealForm';
import OnboardingWizard from '../../components/OnboardingWizard';
import OrganizerOnboardingModal from '../../components/OrganizerOnboardingModal';
import TeamsOnboardingWizard from '../../components/TeamsOnboardingWizard';
import SimpleModePanel from '../../components/SimpleModePanel';
import FirstSaleNudge from '../../components/FirstSaleNudge'; // guided first-sale flow (2026-10-12)
import { useOrganizerReturns } from '../../hooks/useOrganizerReturns';
import { useSaleItemStatus, isSecondSaleOrLater } from '../../hooks/useSaleItemStatus';
import SaleStatusWidget from '../../components/SaleStatusWidget';
import SaleProgressWidget from '../../components/SaleProgressWidget';
import SecondarySaleCard from '../../components/SecondarySaleCard';
import SalePerformanceBadge from '../../components/SalePerformanceBadge';
import Head from 'next/head';
import Link from 'next/link';
import EmptyState from '../../components/EmptyState';
import Skeleton from '../../components/Skeleton';
import { AnimatedCounter } from '../../components/AnimatedCounter';
import SalePulseWidget from '../../components/SalePulseWidget';
import BoostPurchaseModal from '../../components/BoostPurchaseModal';
import SmartBuyerWidget from '../../components/SmartBuyerWidget';
import HighValueTrackerWidget from '../../components/HighValueTrackerWidget';
import EfficiencyCoachingWidget from '../../components/EfficiencyCoachingWidget';
import WeatherStrip from '../../components/WeatherStrip';
import PostSaleMomentumCard from '../../components/PostSaleMomentumCard';
import MyTeamsCard from '../../components/MyTeamsCard';
import MyVendorBoothsCard from '../../components/MyVendorBoothsCard';
import SellingToolsCard from '../../components/SellingToolsCard';
import { isWidgetVisible, getSaleTypeConfig } from '../../lib/dashboard-sale-type-config';
import { OGBuyerCountBadge } from '../../components/OGBuyerBadge'; // Feature #404: OG Buyer
import { Clock, ShoppingCart, Megaphone, Pencil, Eye, Store, Package } from 'lucide-react';
import ConfirmDialog from '../../components/ConfirmDialog';
import { useGuardedPublish } from '../../hooks/useGuardedPublish';
import VerifyEmailToPublishBanner from '../../components/VerifyEmailToPublishBanner';
import { isTierLimitPublishError } from '../../lib/publishSale';
import { storefrontRefusal, type StorefrontRefusal } from '../../lib/storefrontPlan';
import StorefrontPlanNotice from '../../components/StorefrontPlanNotice';
import SocialPostGenerator from '../../components/SocialPostGenerator';
import SmartSearchViewsCard from '../../components/SmartSearchViewsCard';
import DemandSignalsCard from '../../components/DemandSignalsCard';
import PlatformHighlightsWidget from '../../components/PlatformHighlightsWidget';
import { describeInclusiveRates, formatInclusiveFeeRate, getInclusivePlatformFeeRate } from '../../lib/platformFees';
import { formatSaleDate, formatSaleDateRange } from '../../lib/saleDates';

// DEAD CODE, intentionally kept (not approved for removal): this constant was never rendered.
// The Selling Tools quick-access grid is now built from lib/organizerNav.ts (entries flagged
// `quickAccess`, filtered by useOrganizerTier().canAccess) and rendered by
// components/SellingToolsCard.tsx. Edit that source, not this list; some hrefs below are stale
// (/organizer/qr, /organizer/platforms).
// Selling Tools grid configuration (8 tools, tier-gated)
const SELLING_TOOLS = [
  { label: 'Create Sale', icon: '📋', href: '/organizer/create-sale', requiredTier: null },
  { label: 'Add Items', icon: '📷', href: (saleId: string) => `/organizer/add-items/${saleId}`, requiredTier: null },
  { label: 'QR Codes', icon: '📱', href: '/organizer/qr-codes', requiredTier: null },
  { label: 'POS Checkout', icon: '💳', href: '/organizer/pos', requiredTier: null },
  { label: 'Print Inventory', icon: '🖨️', href: '/organizer/print-inventory', requiredTier: 'PRO' },
  { label: 'Analytics', icon: '📊', href: '/organizer/insights', requiredTier: 'SIMPLE' },
  { label: 'Platforms', icon: '🌐', href: '/organizer/platforms', requiredTier: null },
  { label: 'FB Marketplace', icon: '🛒', href: '/organizer/marketplace-extension', requiredTier: 'PRO' },
];

type DashboardState = 'new' | 'active' | 'between';

interface Sale {
  id: string;
  title: string;
  status: string; // DRAFT, PUBLISHED, ENDED
  saleType?: string;
  startDate: string;
  endDate: string;
  saleTimeZone?: string;
  datesAreDayOnly?: boolean;
  photoUrls: string[];
  city: string;
  state: string;
  description?: string;
  items?: Array<{ id: string; title: string; price?: number; status: string; organizerDiscountAmount?: number }>;
  updatedAt?: string;
  // GET /sales/mine per-sale stats. liveItemCount (2026-10-12) may be missing on an older backend.
  stats?: { itemCount: number; liveItemCount?: number; holdCount: number; visitorCount: number };
}

const OrganizerDashboard = () => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user, isLoading: authLoading } = useAuth();
  const { showToast } = useToast();
  // 2026-10-23: the verification banner and its resend button live in components/VerifyEmailToPublishBanner.tsx.
  const { tier: orgTier, isSimple, isTeams, canAccess, isLapsed, inDunning, entitlementEndsAt } = useOrganizerTier();
  const { data: existingWorkspace, isLoading: workspaceLoading } = useMyWorkspace();
  // Which sale (if any) the FirstSaleNudge card is featuring, so the Next Action Zone does not repeat it.
  const { nudges: firstSaleNudges, sales: mySalesForOffer } = useSaleItemStatus();
  const nudgedSaleId: string | undefined = firstSaleNudges[0]?.sale.id;
  const [isClient, setIsClient] = useState(false);
  const [openQRSale, setOpenQRSale] = useState<string | null>(null);
  const [flashDealSaleId, setFlashDealSaleId] = useState<string | null>(null);
  const [socialPostSale, setSocialPostSale] = useState<{ id: string; title: string } | null>(null);
  const { data: flashDealItems = [] } = useQuery<Array<{ id: string; title: string; price: number; status: string }>, Error, Array<{ id: string; title: string; price: number }>>({
    queryKey: ['flash-deal-items', flashDealSaleId],
    queryFn: async () => {
      const res = await api.get(`/items/drafts?saleId=${flashDealSaleId}&limit=200`);
      return (res.data.items ?? res.data).map((item: { id: string; title: string; price?: number; status?: string }) => ({
        id: item.id,
        title: item.title,
        price: item.price ?? 0,
        status: item.status ?? '',
      }));
    },
    select: (items) => items.filter((i) => i.status === 'AVAILABLE'),
    enabled: !!flashDealSaleId,
  });
  const [boostSaleId, setBoostSaleId] = useState<string | null>(null);
  const [showWizard, setShowWizard] = useState(false);
  const [cloningId, setCloningId] = useState<string | null>(null);
  const [isSimpleMode, setIsSimpleMode] = useState(false);
  const [showOnboardingModal, setShowOnboardingModal] = useState(false);
  // weekly-audit-2026-08-15 LOW fix: was previously read inline in the render body
  // (typeof window !== 'undefined' && localStorage.getItem(...)); moved to state so
  // it's only ever read once, client-side, after mount.
  const [onboardingDismissedInStorage, setOnboardingDismissedInStorage] = useState(false);
  const [showTeamsOnboardingWizard, setShowTeamsOnboardingWizard] = useState(false);
  const [isMobileView, setIsMobileView] = useState(false);
  const [showUpgradeCTA, setShowUpgradeCTA] = useState(true);
  const [dismissedProNudge, setDismissedProNudge] = useState(false);
  const [manualPrimaryId, setManualPrimaryId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return localStorage.getItem('dashboard_primarySaleId');
  });
  const [dismissedMultiSaleBanner, setDismissedMultiSaleBanner] = useState(false);
  const [addItemsDropdownOpen, setAddItemsDropdownOpen] = useState(false);
  const [posDropdownOpen, setPosDropdownOpen] = useState(false);
  const [otherSalesExpanded, setOtherSalesExpanded] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('dashboard_otherSalesExpanded') === 'true';
  });
  const [welcomedWorkspace, setWelcomedWorkspace] = useState<string | null>(null);
  const [dismissedSharePrompts, setDismissedSharePrompts] = useState<Set<string>>(new Set());
  const hasAutoExpandedOtherSales = useRef(false);

  // Confirm dialog state
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    message: string;
    onConfirm: () => void;
  }>({ open: false, title: '', message: '', onConfirm: () => {} });

  // Every publish/reopen on the dashboard goes through the guarded helper (2026-10-13): an empty
  // sale gets the server's 409, which opens "Publish without items?"; only a yes there publishes it.
  const guardedPublish = useGuardedPublish();
  const [publishingSaleId, setPublishingSaleId] = useState<string | null>(null);
  // 2026-10-23 (first-sale QA): the card chip said "Publishing…" while the confirm dialog was still open
  // and nothing had been published. The chip only shows the busy label while no publish dialog is open
  // (the dialog shows its own "Publishing…" once the organizer confirms).
  const isPublishingCard = (saleId: string) => publishingSaleId === saleId && !guardedPublish.isDialogOpen;

  const refreshAfterStatusChange = () => {
    queryClient.invalidateQueries({ queryKey: ['organizer-sales', user?.id] });
    queryClient.invalidateQueries({ queryKey: ['organizer-stats', user?.id] });
  };

  // The server says a storefront needs another plan: on copy.
  const [refusedStorefront, setRefusedStorefront] = useState<StorefrontRefusal | null>(null);

  const showPublishError = (error: any, fallback: string) => {
    if (isTierLimitPublishError(error)) {
      const tierErr = error.response.data;
      showToast(
        `You're running ${tierErr.current} active sale${tierErr.current !== 1 ? 's' : ''}. ${tierErr.tier} tier allows ${tierErr.limit}. Upgrade to run more.`,
        'error'
      );
    } else {
      showToast(error?.response?.data?.message || fallback, 'error');
    }
  };

  // Sale-level "Publish" for a DRAFT sale card. Publishing is always free on SIMPLE (Patrick,
  // 2026-10-16: "simple is always free. Ala carte is after the first one."). From a SIMPLE organizer's
  // second sale onward, edit-sale offers the optional $9.99 upgrade (with a "Publish free" button),
  // so those go there (?publish=1 focuses its Publish button). A first sale publishes right here.
  const handlePublishDraft = (sale: { id: string; title?: string }) => {
    if (isSimple && isSecondSaleOrLater(sale.id, mySalesForOffer)) {
      router.push(`/organizer/edit-sale/${sale.id}?publish=1`);
      return;
    }
    // The guarded helper's dialog is the confirm step (2026-10-23): it also offers "Also publish N ready
    // items" (ticked by default) and lists the items that are not ready, so items go live with the sale.
    setPublishingSaleId(sale.id);
    guardedPublish
      .publish(sale.id, {
        confirm: {
          title: 'Publish this sale?',
          message: `${sale.title ? `"${sale.title}"` : 'This sale'} will be visible to shoppers on the map.`,
          confirmLabel: 'Publish sale',
        },
        onPublished: (_saleId, info) => {
          const n = info?.itemsPublished ?? 0;
          showToast(n > 0 ? `Your sale is live with ${n} ${n === 1 ? 'item' : 'items'}.` : 'Your sale is live.', 'success');
          refreshAfterStatusChange();
        },
        onError: (error) => showPublishError(error, "We couldn't publish your sale. Please try again."),
      })
      .finally(() => setPublishingSaleId(null));
  };

  // Reopen an ENDED sale (PUBLISHED again). Same guard: an empty sale asks first.
  const handleReopenSale = (saleId: string) => {
    guardedPublish.publish(saleId, {
      confirm: { title: 'Reopen this sale?', message: 'It will be visible to shoppers again.', confirmLabel: 'Reopen sale' },
      onPublished: () => {
        showToast('Sale reopened', 'success');
        refreshAfterStatusChange();
      },
      onError: (error) => showPublishError(error, 'Failed to reopen sale'),
    });
  };

  useEffect(() => {
    setIsClient(true);
    // Feature #443: 1-click OAuth claim: show success toast on redirect
    if (router.isReady && router.query.claimed === 'true') {
      showToast('Listing claimed successfully! This is now your dashboard.', 'success');
      router.replace('/organizer/dashboard', undefined, { shallow: true });
    }
    // Handle welcomed=workspace query param for workspace invite acceptance
    if (router.isReady && router.query.welcomed === 'workspace') {
      const workspaceName = router.query.workspaceName as string;
      setWelcomedWorkspace(workspaceName || 'Your workspace');
      // Remove query param from URL
      router.push('/organizer/dashboard', undefined, { shallow: true });
    }
    // Show onboarding modal once for new organizers: only if localStorage hasn't marked it dismissed
    if (typeof window !== 'undefined' && !localStorage.getItem('onboardingModalDismissed')) {
      setShowOnboardingModal(true);
    }
    // Show TEAMS onboarding wizard for new TEAMS-tier organizers
    if (isTeams && !user?.teamsOnboardingComplete && !workspaceLoading && !existingWorkspace) {
      setShowTeamsOnboardingWizard(true);
    }
  }, [isTeams, user?.teamsOnboardingComplete, existingWorkspace, workspaceLoading]);

  // A listing claim made before the email address was verified (pages/register.tsx) is finished here. Until the address
  // is verified the backend says so and nothing is shown; the claim stays remembered.
  const claimEmail = user?.email;
  const claimTried = useRef(false);
  useEffect(() => {
    if (claimTried.current) return;
    const organizerId = rememberedClaim(claimEmail);
    if (!organizerId) return;
    claimTried.current = true;
    api
      .post(`/organizers/${organizerId}/claim-oauth`)
      .then((res) => classifyClaim(res.status, res.data))
      .catch((err: any) => (err?.response ? classifyClaim(err.response.status, err.response.data) : null))
      .then((claim) => {
        if (!claim || claim === 'VERIFY_EMAIL') return; // no answer, or not verified yet: try again next time
        forgetClaim();
        showToast(CLAIM_COPY[claim].message, CLAIM_COPY[claim].tone);
        if (claim === 'CLAIMED') queryClient.invalidateQueries();
      });
  }, [claimEmail, queryClient, showToast]);

  // Fetch organizer's sales
  const { data: salesData = [], isLoading: salesLoading, isError: salesError } = useQuery<Sale[]>({
    queryKey: ['organizer-sales', user?.id],
    queryFn: async () => {
      const response = await api.get('/sales/mine');
      return response.data.sales || [];
    },
    enabled: !!user?.id && isClient,
  });

  // Auto-expand Other Sales section only on initial data load when exactly 1 other sale
  useEffect(() => {
    if (!salesData || hasAutoExpandedOtherSales.current) return;
    const activeSale = salesData.find((s: Sale) => s.status === 'DRAFT' || s.status === 'PUBLISHED');
    if (!activeSale) return;
    const otherSales = salesData.filter(
      (s: Sale) => (s.status === 'DRAFT' || s.status === 'PUBLISHED') && s.id !== activeSale.id
    );
    if (otherSales.length === 1) {
      setOtherSalesExpanded(true);
    }
    hasAutoExpandedOtherSales.current = true;
  }, [salesData]);

  // Market Hubs ownership -- surfaced on the dashboard independent of dashboardState,
  // since running a vendor-mall hub is orthogonal to whether the organizer also has
  // any individual sales. Gated on login only (NOT a TEAMS-tier check): GET
  // /api/organizer/hubs is authenticate-only (packages/backend/src/routes/hubs.ts) --
  // hub *creation* is PRO-gated, hub *listing* is not gated by tier at all, so a
  // PRO-tier hub owner must still see their existing hub here.
  const { data: hubsData, isError: hubsDataError } = useQuery<{
    hubs: Array<{ id: string; name: string; boothCount: number; awaitingConfirmationCount?: number; isActive?: boolean }>;
  }>({
    queryKey: ['organizer-hubs', user?.id],
    queryFn: async () => {
      const response = await api.get('/organizer/hubs');
      return response.data;
    },
    enabled: !!user?.id && isClient,
  });

  // Dashboard only ever shows OPEN hubs. listMyHubs (hubController.ts) intentionally
  // returns closed hubs too (isActive: false) because the hubs management page
  // (pages/organizer/hubs/index.tsx) needs the full list to build its "Closed markets"
  // section with Reopen buttons. This summary card is not that page, so a closed hub
  // (e.g. one the organizer just soft-deleted) is filtered out here instead of upstream.
  const hubs = (hubsData?.hubs ?? []).filter((hub) => hub.isActive !== false);
  const ownsHubs = hubs.length > 0;
  const totalHubBoothCount = hubs.reduce((sum, hub) => sum + (hub.boothCount ?? 0), 0);
  // Booths a vendor has already claimed that the organizer has not confirmed yet. These
  // cannot be sold from until the organizer acts, and nothing used to tell them so --
  // this is the count-based in-app signal for that. Optional-chained with ?? 0 so an
  // older API response (before awaitingConfirmationCount existed) renders as zero
  // rather than NaN.
  const totalAwaitingConfirmation = hubs.reduce((sum, hub) => sum + (hub.awaitingConfirmationCount ?? 0), 0);
  const awaitingHub = hubs.find((hub) => (hub.awaitingConfirmationCount ?? 0) > 0);

  // Fetch organizer analytics (total items, revenue)
  const { data: analyticsData, isError: analyticsDataError } = useQuery({
    queryKey: ['organizer-analytics', user?.id],
    queryFn: async () => {
      const response = await api.get('/organizers/me/analytics');
      return response.data;
    },
    enabled: !!user?.id && isClient,
  });


  // Phase 22: Fetch organizer tier + progress data
  const { data: orgProfile, isError: orgProfileError } = useQuery({
    queryKey: ['organizer-me'],
    queryFn: async () => {
      const response = await api.get('/organizers/me');
      return response.data as {
        reputationTier: string;
        progressMessage: string;
        completedSales: number;
        followerCount: number;
        avgRating: number | null;
        onboardingComplete: boolean;
        subscriptionLapsed: boolean;
        graceEndAt?: string | null;
        graceTierBefore?: string | null;
      };
    },
    enabled: !!user?.id && isClient,
  });

  // Fetch organizer storefront slug for public storefront link
  const { data: storefrontSlug, isError: storefrontSlugError } = useQuery({
    queryKey: ['organizer-storefront-slug'],
    queryFn: async () => {
      const response = await api.get('/brand-kit/organizers/me');
      return response.data?.customStorefrontSlug || response.data?.id;
    },
    enabled: !!user?.id && isClient,
    staleTime: 5 * 60_000, // 5 minutes
  });

  // Fetch earnings to check for cash fee balance
  const { data: earnings, isError: earningsError } = useQuery({
    queryKey: ['earnings-breakdown'],
    queryFn: async () => {
      const response = await api.get('/stripe/earnings');
      return response.data as {
        cashFeeBalance?: number;
        cashFeeBalanceUpdatedAt?: string;
        // ADR-115 Phase 3 (2026-09-05): reused here (same endpoint payouts.tsx/orders.tsx
        // already call) purely to compute the "Orders" badge count below -- no new
        // network call, just reading two fields this endpoint already returns.
        items?: Array<{
          deliveryMethod?: string | null;
          shippingLabelPurchasedAt?: string | null;
          pickedUpAt?: string | null;
        }>;
      };
    },
    enabled: !!user?.id && isClient,
    staleTime: 2 * 60_000,
  });

  // ADR-115 Phase 3: count of sold items still needing organizer action (ship it or hand
  // it over) -- drives the "Orders" pill badge in the Consolidated Action Bar below.
  // Return requests waiting for an answer are on that page too.
  const { data: returns } = useOrganizerReturns(!!user?.id && isClient);
  const ordersNeedingActionCount = (earnings?.items ?? []).filter(
    (i) =>
      (i.deliveryMethod === 'SHIP' && !i.shippingLabelPurchasedAt) ||
      (i.deliveryMethod === 'LOCAL_PICKUP' && !i.pickedUpAt)
  ).length + (returns?.pendingCount ?? 0);

  // #24: Fetch active hold count for dashboard badge
  const { data: holdCountData, isError: holdCountError } = useQuery({
    queryKey: ['organizer-hold-count', user?.id],
    queryFn: async () => {
      const response = await api.get('/reservations/organizer/count');
      return response.data as { count: number };
    },
    enabled: !!user?.id && isClient,
    staleTime: 60_000,
  });

  // Fetch consolidated dashboard stats (revenue, items, active sale metrics)
  const { data: statsData, isError: statsDataError } = useQuery({
    queryKey: ['organizer-stats', user?.id],
    queryFn: async () => {
      const response = await api.get('/organizers/stats');
      return response.data as {
        revenue: {
          totalLifetime: number;
          currentSale: number;
          thisMonth: number;
          mostRecentEndedSale: number;
        };
        items: {
          total: number;
          available: number;
          sold: number;
          draft: number;
        };
        activeSale: {
          id: string;
          title: string;
          status: string;
          endDate: string;
          viewCount: number;
          holdCount: number;
          saleType: string;
          saleSubtype?: string | null;
          itemCount: number;
          totalItemCount: number;
          itemsSold: number;
        } | null;
      };
    },
    enabled: !!user?.id && isClient,
    staleTime: 60_000,
  });

  // Read simple mode preference from localStorage
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const simpleModeSaved = localStorage.getItem('findasale_simple_mode');
    if (simpleModeSaved === 'true') {
      setIsSimpleMode(true);
    }
  }, []);

  // Read onboarding-modal-dismissed preference from localStorage (weekly-audit-2026-08-15 LOW fix)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    setOnboardingDismissedInStorage(!!localStorage.getItem('onboardingModalDismissed'));
  }, []);

  // Detect mobile view (md breakpoint is 768px)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mediaQuery = window.matchMedia('(max-width: 767px)');
    setIsMobileView(mediaQuery.matches);
    const handler = (e: MediaQueryListEvent) => setIsMobileView(e.matches);
    mediaQuery.addEventListener('change', handler);
    return () => mediaQuery.removeEventListener('change', handler);
  }, []);

  // Show wizard if onboarding not complete (and not dismissed via localStorage)
  useEffect(() => {
    if (orgProfile && !orgProfile.onboardingComplete) {
      const wizardSeen = localStorage.getItem('onboarding_wizard_seen');
      if (!wizardSeen) {
        setShowWizard(true);
      }
    }
  }, [orgProfile]);

  // Load upgrade CTA dismiss state from localStorage
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const ctaDismissed = localStorage.getItem('organizer_upgrade_cta_dismissed');
    if (ctaDismissed) {
      setShowUpgradeCTA(false);
    }
    // Load PRO nudge dismiss state (30-day expiry)
    if (user?.id) {
      const dismissalKey = `proNudgeDismissed_${user.id}`;
      const dismissedAt = localStorage.getItem(dismissalKey);
      if (dismissedAt) {
        const dismissedTime = parseInt(dismissedAt, 10);
        const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
        if (Date.now() - dismissedTime < thirtyDaysMs) {
          setDismissedProNudge(true);
        } else {
          localStorage.removeItem(dismissalKey);
        }
      }
    }
  }, [user?.id]);

  // Handle Stripe checkout success redirect
  useEffect(() => {
    if (router.query.upgrade === 'success' && orgTier) {
      const tierName = orgTier === 'PRO' ? 'PRO' : 'TEAMS';
      showToast(`You're now on ${tierName}! Welcome to an upgraded experience.`, 'success');
      // Clear the query param from URL
      router.replace(router.pathname, undefined, { shallow: true });
    }
  }, [router.query.upgrade, orgTier, router, showToast]);

  // Load dismissed share prompt IDs from localStorage on mount
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const dismissed = new Set<string>();
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith('share-prompt-dismissed-') && localStorage.getItem(key) === 'true') {
        dismissed.add(key.replace('share-prompt-dismissed-', ''));
      }
    }
    setDismissedSharePrompts(dismissed);
  }, []);

  // Helper: is a date string today or tomorrow?
  const isDateToday = (dateStr: string): boolean => {
    const d = new Date(dateStr);
    const today = new Date();
    return d.toDateString() === today.toDateString();
  };
  const isDateTomorrow = (dateStr: string): boolean => {
    const d = new Date(dateStr);
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return d.toDateString() === tomorrow.toDateString();
  };

  // Handle sale cloning
  const handleCloneSale = async (saleId: string) => {
    setCloningId(saleId);
    setRefusedStorefront(null);
    try {
      const response = await api.post(`/sales/${saleId}/clone`);
      const newSaleId = response.data.id;
      router.push(`/organizer/edit-sale/${newSaleId}`);
    } catch (error: any) {
      const refusal = storefrontRefusal(error);
      setRefusedStorefront(refusal);
      if (!refusal) showToast(error.response?.data?.message || 'Failed to clone sale', 'error');
    } finally {
      setCloningId(null);
    }
  };

  // Phase 31: Fetch organizer tier rewards (tier, benefits, progress)
  const { data: tierData, isError: tierDataError } = useQuery({
    queryKey: ['my-tier', user?.id],
    queryFn: async () => {
      const response = await api.get('/tiers/mine');
      return response.data as {
        tier: 'BRONZE' | 'SILVER' | 'GOLD';
        benefits: {
          feePct: number;
          auctionFeePct: number;
          label: string;
          perks: string[];
        };
        progress: {
          currentTier: 'BRONZE' | 'SILVER' | 'GOLD';
          nextTier: 'BRONZE' | 'SILVER' | 'GOLD' | null;
          completedSales: number;
          soldItems: number;
          salesNeeded: number;
          itemsNeeded: number;
        };
      };
    },
    enabled: !!user?.id && isClient,
  });

  // Derive activeSale before guard so useQuery can be called unconditionally
  const _dashboardState: DashboardState = (() => {
    if (!salesData || salesData.length === 0) return 'new';
    const hasActiveSale = salesData.some((s: Sale) => s.status === 'DRAFT' || s.status === 'PUBLISHED');
    return hasActiveSale ? 'active' : 'between';
  })();

  const _activeSale: Sale | null = _dashboardState === 'active' ? (() => {
    if (!salesData) return null;
    if (manualPrimaryId) {
      const manual = salesData.find((s: Sale) => s.id === manualPrimaryId);
      if (manual && (manual.status === 'DRAFT' || manual.status === 'PUBLISHED')) return manual;
    }
    let sale = salesData.find((s: Sale) => s.status === 'PUBLISHED');
    if (!sale) sale = salesData.find((s: Sale) => s.status === 'DRAFT');
    return sale || null;
  })() : null;

  // Feature #404: OG Buyer count for active sale -- organizer dashboard metric
  const { data: ogBuyerData, isError: ogBuyerDataError } = useQuery({
    queryKey: ['og-buyer-count', _activeSale?.id],
    queryFn: async () => {
      const response = await api.get(`/sales/${_activeSale!.id}/og-buyer-count`);
      return response.data as { count: number; limit: number };
    },
    enabled: !!_activeSale?.id && _activeSale.status === 'PUBLISHED' && isClient,
    staleTime: 60_000,
  });

  // Auth guard: after all hooks
  const noAccess = !authLoading && (!user || !(user.roles?.includes('ORGANIZER') || user.role === 'ORGANIZER' || user.role === 'ADMIN'));
  useRedirectWhen(noAccess, accessDeniedPath());
  if (noAccess) return null;

  const isLoading = !isClient || authLoading || salesLoading;

  // weekly-audit-2026-08-15 MEDIUM fix: these 9 secondary stat queries had no error
  // handling at all -- a real backend failure was indistinguishable from "still
  // loading" (both just showed '--'/0 forever). Surface a single dismissible banner
  // instead of threading per-widget error UI through every stat card.
  const anyStatsError = !!(
    hubsDataError || analyticsDataError || orgProfileError || storefrontSlugError ||
    earningsError || holdCountError || statsDataError || tierDataError || ogBuyerDataError
  );

  // Determine dashboard state based on sales
  const getDashboardState = (): DashboardState => {
    if (!salesData || salesData.length === 0) return 'new';
    const hasActiveSale = salesData.some((s: Sale) => s.status === 'DRAFT' || s.status === 'PUBLISHED');
    if (hasActiveSale) return 'active';
    return 'between';
  };

  const dashboardState = getDashboardState();

  // Get the current active sale (for State 2)
  const getActiveSale = (): Sale | null => {
    if (!salesData) return null;
    // If manually overridden, return that sale
    if (manualPrimaryId) {
      const manual = salesData.find((s: Sale) => s.id === manualPrimaryId);
      if (manual && (manual.status === 'DRAFT' || manual.status === 'PUBLISHED')) {
        return manual;
      }
    }
    // Otherwise: prefer most recent PUBLISHED, then most recent DRAFT
    let sale = salesData.find((s: Sale) => s.status === 'PUBLISHED');
    if (!sale) sale = salesData.find((s: Sale) => s.status === 'DRAFT');
    return sale || null;
  };

  const activeSale = _activeSale;

  // Helper: Check if sale is ending soon (<24h)
  const isEndingSoon = (sale: Sale): boolean => {
    if (!sale?.endDate) return false;
    const now = new Date();
    const endTime = new Date(sale.endDate);
    const hoursRemaining = (endTime.getTime() - now.getTime()) / (1000 * 60 * 60);
    return hoursRemaining > 0 && hoursRemaining < 24;
  };

  // Helper: Get hours remaining for a sale
  const getHoursRemaining = (sale: Sale): number => {
    if (!sale?.endDate) return 0;
    const now = new Date();
    const endTime = new Date(sale.endDate);
    return Math.max(0, Math.ceil((endTime.getTime() - now.getTime()) / (1000 * 60 * 60)));
  };

  // Helper: Check if cash fee is stale (> 30 days)
  const isCashFeeStale = (): boolean => {
    if (!earnings?.cashFeeBalanceUpdatedAt) return false;
    const updated = new Date(earnings.cashFeeBalanceUpdatedAt);
    const now = new Date();
    const daysDiff = (now.getTime() - updated.getTime()) / (1000 * 60 * 60 * 24);
    return daysDiff > 30;
  };

  // Helper: Get urgency tag based on hours remaining from statsData activeSale
  const getUrgencyTag = () => {
    if (!statsData?.activeSale?.endDate || statsData.activeSale.status !== 'PUBLISHED' || statsData.activeSale.saleType === 'RETAIL') return null;
    const now = new Date();
    const endTime = new Date(statsData.activeSale.endDate);
    const hoursRemaining = (endTime.getTime() - now.getTime()) / (1000 * 60 * 60);

    if (hoursRemaining <= 0) return null; // Sale already ended
    if (hoursRemaining < 6) {
      return { text: `ENDING IN ${Math.ceil(hoursRemaining)}h`, color: 'bg-red-100 dark:bg-red-900 text-red-800 dark:text-red-200' };
    }
    if (hoursRemaining < 24) {
      return { text: `ENDING IN ${Math.ceil(hoursRemaining)}h`, color: 'bg-orange-100 dark:bg-orange-900 text-orange-800 dark:text-orange-200' };
    }
    return null;
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
        <div className="max-w-6xl mx-auto px-4">
          <Skeleton className="h-10 w-64 mb-4" />
          <Skeleton className="h-6 w-96 mb-4" />
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
            {[1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-32" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  const cashFeeBalance = earnings?.cashFeeBalance ?? 0;

  return (
    <>
      <Head>
        <title>Organizer Dashboard - FindA.Sale</title>
      </Head>

      {/* Onboarding Modal: 3-screen intro for new organizers */}
      {showOnboardingModal && !isLoading && dashboardState === 'new' && !onboardingDismissedInStorage && (
        <OrganizerOnboardingModal onDismiss={() => setShowOnboardingModal(false)} />
      )}

      {/* TEAMS Onboarding Wizard: for new TEAMS-tier organizers */}
      {showTeamsOnboardingWizard && (
        <TeamsOnboardingWizard
          onComplete={() => setShowTeamsOnboardingWizard(false)}
          onClose={() => setShowTeamsOnboardingWizard(false)}
        />
      )}

      {/* Onboarding Wizard */}
      {showWizard && !orgProfile?.onboardingComplete && dashboardState !== 'new' && (
        <OnboardingWizard
          onComplete={() => {
            setShowWizard(false);
            localStorage.setItem('onboarding_wizard_seen', 'true');
          }}
        />
      )}


      {/* Boost Sale modal */}
      {boostSaleId && (
        <BoostPurchaseModal
          boostType="SALE_BUMP"
          targetType="SALE"
          targetId={boostSaleId}
          onClose={() => setBoostSaleId(null)}
          onSuccess={() => { setBoostSaleId(null); }}
        />
      )}

      {/* Social Post Generator modal */}
      {socialPostSale && (
        <SocialPostGenerator
          saleId={socialPostSale.id}
          saleTitle={socialPostSale.title}
          onClose={() => setSocialPostSale(null)}
        />
      )}

      {/* Flash Deal Form modal */}
      {flashDealSaleId && (
        <FlashDealForm
          saleId={flashDealSaleId}
          saleItems={flashDealItems}
          onCancel={() => setFlashDealSaleId(null)}
          onSuccess={() => setFlashDealSaleId(null)}
        />
      )}

      {/* Simple Mode View */}
      {isSimpleMode && (
        <>
          {firstSaleNudges.length > 0 && (
            <div className="max-w-5xl mx-auto px-4 pt-6">
              <FirstSaleNudge />
            </div>
          )}
          <SimpleModePanel
            onExitSimpleMode={() => {
              setIsSimpleMode(false);
              localStorage.setItem('findasale_simple_mode', 'false');
            }}
          />
        </>
      )}

      {/* Main Dashboard */}
      {!isSimpleMode && (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900">
        {salesError && (
          <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 rounded-lg p-6 m-4 max-w-2xl mx-auto mt-8">
            <h2 className="text-lg font-semibold text-red-800 dark:text-red-200 mb-2">Something went wrong</h2>
            <p className="text-red-700 dark:text-red-300">We couldn't load your dashboard. Please refresh the page to try again.</p>
          </div>
        )}
        {!salesError && (
        <div className="max-w-6xl mx-auto px-4 py-4">
          {/* weekly-audit-2026-08-15 MEDIUM fix: secondary stat widgets (hubs, analytics,
              profile, storefront, earnings, hold count, stats, tier, OG buyer count) had
              no error surfacing at all -- a real backend failure looked identical to "still
              loading" (both just showed '--'/0 forever). One dismissible banner instead of
              threading per-widget error UI through every stat card (D-009 compliance). */}
          {anyStatsError && (
            <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg p-3 mb-3 flex items-center justify-between gap-3">
              <p className="text-sm text-amber-800 dark:text-amber-200">
                Some dashboard stats couldn't load right now. The numbers below may be incomplete or missing.
              </p>
              <button
                onClick={() => {
                  queryClient.invalidateQueries({ queryKey: ['organizer-hubs', user?.id] });
                  queryClient.invalidateQueries({ queryKey: ['organizer-analytics', user?.id] });
                  queryClient.invalidateQueries({ queryKey: ['organizer-me'] });
                  queryClient.invalidateQueries({ queryKey: ['organizer-storefront-slug'] });
                  queryClient.invalidateQueries({ queryKey: ['earnings-breakdown'] });
                  queryClient.invalidateQueries({ queryKey: ['organizer-hold-count', user?.id] });
                  queryClient.invalidateQueries({ queryKey: ['organizer-stats', user?.id] });
                  queryClient.invalidateQueries({ queryKey: ['my-tier', user?.id] });
                  queryClient.invalidateQueries({ queryKey: ['og-buyer-count', _activeSale?.id] });
                }}
                className="text-sm font-semibold text-amber-800 dark:text-amber-200 underline whitespace-nowrap"
              >
                Try Again
              </button>
            </div>
          )}
          {refusedStorefront && (
            <StorefrontPlanNotice refusal={refusedStorefront} onDismiss={() => setRefusedStorefront(null)} className="mb-3">
              Upgrade to copy this storefront.
            </StorefrontPlanNotice>
          )}
          {/* Header */}
          <div className="mb-2">
            <h1 className="text-lg font-bold text-warm-900 dark:text-warm-100">Welcome, {user?.name?.split(' ')[0] || user?.name || 'there'}</h1>
          </div>

          {/* Workspace Invitation Banner */}
          <WorkspaceInvitationBanner />

          {/* Email verification (S512; 2026-10-23: verification is required to publish, not to set up). */}
          <VerifyEmailToPublishBanner className="mb-4" />

          {/* Workspace Welcome Banner */}
          {welcomedWorkspace && (
            <div className="mb-4 rounded-lg bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 p-4 flex items-start justify-between">
              <div>
                <p className="text-sm text-green-800 dark:text-green-300">
                  Welcome to <strong>{welcomedWorkspace}!</strong> You can always find your team workspaces in the "My Teams" section below.
                </p>
              </div>
              <button
                onClick={() => setWelcomedWorkspace(null)}
                aria-label="Dismiss welcome message"
                className="text-green-600 dark:text-green-400 hover:text-green-700 dark:hover:text-green-300 font-semibold"
              >
                ✕
              </button>
            </div>
          )}

          {/* Grace Period Banner: active when downgrade grace period is running */}
          {orgProfile?.graceEndAt && new Date(orgProfile.graceEndAt) > new Date() && (
            <div className="mb-4 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 p-4 flex items-center justify-between">
              <div>
                <p className="text-sm font-medium text-amber-800 dark:text-amber-200">
                  Downgrade grace window: {Math.ceil((new Date(orgProfile.graceEndAt).getTime() - Date.now()) / 86400000)} days remaining
                </p>
                <p className="text-xs text-amber-700 dark:text-amber-300 mt-0.5">
                  Your plan features stay available until your subscription ends, and nothing is hidden from shoppers. Upgrade any time to keep them.
                </p>
              </div>
              <a href="/organizer/upgrade" className="text-xs font-semibold text-amber-800 dark:text-amber-200 underline ml-4 whitespace-nowrap">
                Upgrade now →
              </a>
            </div>
          )}

          {/* Consolidated Action Bar: always visible */}
          <div className="flex flex-wrap gap-2 mb-4 relative">
            {/* 2026-10-23: the bar's primary action uses the brand CTA orange (#C2410C, hover #9A3412), not indigo. */}
            <Link href="/organizer/create-sale" className="rounded-full px-4 py-2 text-sm font-medium text-white bg-amber-600 hover:bg-amber-700 transition-colors">
              + New Sale
            </Link>

            {/* Add Items with dropdown for multi-sale */}
            {(() => {
              const activeOrDraftSales = salesData?.filter((s: Sale) => ['DRAFT', 'PUBLISHED', 'SCHEDULED'].includes(s.status)) ?? [];
              if (activeOrDraftSales.length <= 1) {
                return (
                  <Link href={activeSale ? `/organizer/add-items/${activeSale.id}` : '/organizer/sales'} className="rounded-full px-4 py-2 text-sm font-medium text-white bg-purple-600 hover:bg-purple-700 transition-colors flex items-center gap-1.5">
                    <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                    + Items
                  </Link>
                );
              }
              return (
                <div className="relative">
                  <button
                    onClick={() => setAddItemsDropdownOpen(!addItemsDropdownOpen)}
                    className="rounded-full px-4 py-2 text-sm font-medium text-white bg-purple-600 hover:bg-purple-700 transition-colors flex items-center gap-1.5"
                    aria-haspopup="true"
                    aria-expanded={addItemsDropdownOpen}
                  >
                    <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                    + Items
                  </button>
                  {addItemsDropdownOpen && (
                    <div className="absolute top-full mt-2 left-0 z-50 bg-gray-800 dark:bg-gray-900 border border-gray-700 rounded-lg shadow-lg p-0 max-w-xs overflow-hidden">
                      {activeOrDraftSales.map((sale: Sale) => (
                        <Link
                          key={sale.id}
                          href={`/organizer/add-items/${sale.id}`}
                          className="block w-full px-4 py-2 text-sm text-white hover:bg-gray-700 dark:hover:bg-gray-800 transition-colors first:rounded-t-lg last:rounded-b-lg border-b border-gray-700 last:border-b-0"
                          onClick={() => setAddItemsDropdownOpen(false)}
                        >
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <span className="truncate">{sale.title}</span>
                            <span className={`inline-flex px-2 py-0.5 text-xs font-semibold rounded-full flex-shrink-0 ${
                              sale.status === 'PUBLISHED'
                                ? 'bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-200'
                                : 'bg-amber-100 dark:bg-amber-900 text-amber-800 dark:text-amber-200'
                            }`}>
                              {sale.status === 'PUBLISHED' ? 'LIVE' : sale.status}
                            </span>
                          </div>
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* POS with dropdown for multi-sale */}
            {(() => {
              const activeOrDraftSales = salesData?.filter((s: Sale) => ['DRAFT', 'PUBLISHED', 'SCHEDULED'].includes(s.status)) ?? [];
              if (activeOrDraftSales.length <= 1) {
                return (
                  <Link href={activeSale ? `/organizer/pos?saleId=${activeSale.id}` : '/organizer/sales'} className="rounded-full px-4 py-2 text-sm font-medium text-white bg-green-700 hover:bg-green-800 transition-colors flex items-center gap-1">
                    <ShoppingCart className="w-4 h-4" />
                    POS
                  </Link>
                );
              }
              return (
                <div className="relative">
                  <button
                    onClick={() => setPosDropdownOpen(!posDropdownOpen)}
                    className="rounded-full px-4 py-2 text-sm font-medium text-white bg-green-700 hover:bg-green-800 transition-colors flex items-center gap-1"
                    aria-haspopup="true"
                    aria-expanded={posDropdownOpen}
                  >
                    <ShoppingCart className="w-4 h-4" />
                    POS
                  </button>
                  {posDropdownOpen && (
                    <div className="absolute top-full mt-2 left-0 z-50 bg-gray-800 dark:bg-gray-900 border border-gray-700 rounded-lg shadow-lg p-0 max-w-xs overflow-hidden">
                      {activeOrDraftSales.map((sale: Sale) => (
                        <Link
                          key={sale.id}
                          href={`/organizer/pos?saleId=${sale.id}`}
                          className="block w-full px-4 py-2 text-sm text-white hover:bg-gray-700 dark:hover:bg-gray-800 transition-colors first:rounded-t-lg last:rounded-b-lg border-b border-gray-700 last:border-b-0"
                          onClick={() => setPosDropdownOpen(false)}
                        >
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <span className="truncate">{sale.title}</span>
                            <span className={`inline-flex px-2 py-0.5 text-xs font-semibold rounded-full flex-shrink-0 ${
                              sale.status === 'PUBLISHED'
                                ? 'bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-200'
                                : 'bg-amber-100 dark:bg-amber-900 text-amber-800 dark:text-amber-200'
                            }`}>
                              {sale.status === 'PUBLISHED' ? 'LIVE' : sale.status}
                            </span>
                          </div>
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            <Link href="/organizer/holds" className="rounded-full px-4 py-2 text-sm font-medium text-white bg-amber-600 hover:bg-amber-700 transition-colors flex items-center gap-1">
              <Clock className="w-4 h-4" />
              Holds
            </Link>

            <Link href="/organizer/orders" className="rounded-full px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 transition-colors flex items-center gap-1">
              <Package className="w-4 h-4" />
              Orders
              {ordersNeedingActionCount > 0 && (
                <span className="ml-1 bg-white text-blue-700 text-xs font-bold rounded-full px-1.5 py-0.5 leading-none">
                  {ordersNeedingActionCount}
                </span>
              )}
            </Link>

            {storefrontSlug && (
              <Link href={`/organizer/storefront/${storefrontSlug}`} className="rounded-full px-4 py-2 text-sm font-medium text-white bg-green-700 hover:bg-green-800 transition-colors flex items-center gap-1">
                <Eye className="w-4 h-4" />
                My Storefront
              </Link>
            )}

            <Link href="/organizer/ripples" className="rounded-full px-4 py-2 text-sm font-medium text-white bg-cyan-600 hover:bg-cyan-700 transition-colors flex items-center gap-1">
              <Megaphone className="w-4 h-4" />
              Ripples
            </Link>
          </div>

          {/* Payment failed but the plan is still active (2026-09-29, D2): shown instead of the lapse banner while inside the retry window */}
          {inDunning && !isLapsed && (
            <div className="bg-amber-50 dark:bg-amber-900/20 border-l-4 border-amber-400 dark:border-amber-600 p-4 mb-4 rounded">
              <h2 className="text-sm font-medium text-amber-800 dark:text-amber-200">
                Your last payment did not go through
              </h2>
              <div className="mt-2 text-sm text-amber-700 dark:text-amber-300">
                <p>
                  Your {orgTier} plan stays fully active
                  {entitlementEndsAt ? ` until ${entitlementEndsAt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}` : ''}
                  {' '}while we retry your card. Update your billing to keep it.
                </p>
              </div>
              <div className="mt-4">
                <Link href="/organizer/subscription" className="text-sm font-medium text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 underline">
                  Update Billing →
                </Link>
              </div>
            </div>
          )}

          {/* Tier Lapse Banner: sticky, non-dismissible until payment is updated */}
          {isLapsed && (
            <div className="bg-amber-50 dark:bg-amber-900/20 border-l-4 border-amber-400 dark:border-amber-600 p-4 mb-4 rounded">
              <div className="flex items-start justify-between">
                <div className="flex items-start flex-1">
                  <div className="flex-shrink-0">
                    <svg className="h-5 w-5 text-amber-400" fill="currentColor" viewBox="0 0 20 20">
                      <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
                    </svg>
                  </div>
                  <div className="ml-3">
                    <h2 className="text-sm font-medium text-amber-800 dark:text-amber-200">
                      Your paid plan has ended
                    </h2>
                    <div className="mt-2 text-sm text-amber-700 dark:text-amber-300">
                      <p>Your subscription has ended and your account is on the free plan (5 photos per item, 100 Auto Tags per month, {describeInclusiveRates('SIMPLE')} fee when items sell). Your sales, items and settings are unchanged. Automatic markdown cycles are paused, and nothing is restored on its own. Renew to turn your PRO features back on.</p>
                    </div>
                    <div className="mt-4">
                      <Link href="/organizer/subscription" className="text-sm font-medium text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 underline">
                        Update Billing →
                      </Link>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Tier Progress Widget: show upgrade CTAs for SIMPLE and PRO tiers */}
          {isClient && user?.organizerTier === 'SIMPLE' && (
            <>
              <h2 className="sr-only">Subscription Status and Tier Options</h2>
              <div className="bg-gradient-to-r from-indigo-50 to-purple-50 dark:from-indigo-900/20 dark:to-purple-900/20 border border-indigo-200 dark:border-indigo-800 rounded-lg p-6 mb-8">
                <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
                  <div className="flex-1">
                    <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100 mb-1">Your Plan: SIMPLE</h3>
                  <p className="text-sm text-warm-600 dark:text-warm-400 mb-3">Run 3 sales at once, get 2,000 auto tags a month, advanced analytics, and Brand Kit with PRO, just $29/mo</p>
                  <p className="text-sm text-warm-700 dark:text-warm-300">
                    <strong>PRO includes:</strong> 3 sales at once • 2,000 auto tags a month • Advanced analytics • Brand Kit
                  </p>
                </div>
                <Link href="/pricing" className="flex-shrink-0 px-6 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg transition-colors whitespace-nowrap">
                  Upgrade to PRO
                </Link>
              </div>
              </div>
            </>
          )}

          {/* PRO Upgrade Nudge: shown to SIMPLE tier organizers with 3+ completed sales */}
          {isClient && user?.organizerTier === 'SIMPLE' && analyticsData?.completedSalesCount >= 3 && !dismissedProNudge && (
            <div className="bg-gradient-to-r from-amber-50 to-orange-50 dark:from-amber-900/20 dark:to-orange-900/20 border border-amber-200 dark:border-amber-800 rounded-lg p-6 mb-8">
              <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
                <div className="flex-1">
                  <div className="flex items-center gap-2 mb-2">
                    <h3 className="text-lg font-bold text-warm-900 dark:text-warm-100">You're saving money as a PRO</h3>
                    <span className="text-2xl">💰</span>
                  </div>
                  <p className="text-sm text-warm-700 dark:text-warm-300 mb-3">
                    You've completed {analyticsData.completedSalesCount} sales and earned <strong>${(analyticsData.totalGMV || 0).toFixed(2)}</strong>.
                  </p>
                  <p className="text-sm text-warm-700 dark:text-warm-300">
                    At SIMPLE, you paid <strong>${((analyticsData.totalGMV || 0) * getInclusivePlatformFeeRate('SIMPLE', 'ONLINE')).toFixed(2)}</strong> in fees ({formatInclusiveFeeRate('SIMPLE', 'ONLINE')} online). On PRO, you'd pay just <strong>${((analyticsData.totalGMV || 0) * getInclusivePlatformFeeRate('PRO', 'ONLINE')).toFixed(2)}</strong> ({formatInclusiveFeeRate('PRO', 'ONLINE')} online). That's <strong>${(((analyticsData.totalGMV || 0) * getInclusivePlatformFeeRate('SIMPLE', 'ONLINE')) - ((analyticsData.totalGMV || 0) * getInclusivePlatformFeeRate('PRO', 'ONLINE')) - 29).toFixed(2)}</strong> saved per month at your current volume.
                  </p>
                </div>
                <div className="flex-shrink-0 flex gap-2">
                  <Link href="/pricing" className="px-6 py-2 bg-amber-600 hover:bg-amber-700 text-white font-medium rounded-lg transition-colors whitespace-nowrap">
                    Upgrade Now
                  </Link>
                  <button
                    onClick={() => {
                      setDismissedProNudge(true);
                      const dismissalKey = `proNudgeDismissed_${user.id}`;
                      localStorage.setItem(dismissalKey, Date.now().toString());
                    }}
                    className="px-4 py-2 text-warm-600 dark:text-warm-400 hover:bg-warm-100 dark:hover:bg-gray-700 font-medium rounded-lg transition-colors"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          )}

          {isClient && user?.organizerTier === 'PRO' && (
            <div className={`bg-gradient-to-r ${isLapsed ? 'from-amber-50 to-orange-50 dark:from-amber-900/20 dark:to-orange-900/20' : 'from-teal-50 to-cyan-50 dark:from-teal-900/20 dark:to-cyan-900/20'} ${isLapsed ? 'border-amber-200 dark:border-amber-800' : 'border-teal-200 dark:border-teal-800'} border rounded-lg p-6 mb-8`}>
              <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
                <div className="flex-1">
                  <h3 className={`text-lg font-bold mb-1 ${isLapsed ? 'text-amber-900 dark:text-amber-100' : 'text-warm-900 dark:text-warm-100'}`}>Your Plan: PRO {isLapsed && '(Payment Required)'}</h3>
                  <p className={`text-sm mb-3 ${isLapsed ? 'text-amber-600 dark:text-amber-400' : 'text-warm-600 dark:text-warm-400'}`}>{isLapsed ? 'Your subscription has ended. Renew to turn PRO features back on.' : 'Scale with your team. TEAMS is $79/mo'}</p>
                  <p className={`text-sm ${isLapsed ? 'text-amber-700 dark:text-amber-300' : 'text-warm-700 dark:text-warm-300'}`}>
                    {isLapsed ? <strong>Your account is on the free plan.</strong> : <><strong>TEAMS includes:</strong> Shared workspace • Team members • Collaboration tools</>}
                  </p>
                </div>
                <Link href={isLapsed ? "/organizer/subscription" : "/pricing"} className={`flex-shrink-0 px-6 py-2 text-white font-medium rounded-lg transition-colors whitespace-nowrap ${isLapsed ? 'bg-amber-600 hover:bg-amber-700' : 'bg-teal-600 hover:bg-teal-700'}`}>
                  {isLapsed ? 'Renew Now' : 'Learn about TEAMS'}
                </Link>
              </div>
            </div>
          )}

          {/* Market Hubs ownership card -- independent of dashboardState (new/active/between);
              hub ownership is orthogonal to whether the organizer also runs an individual sale. */}
          {ownsHubs && (
            <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-6 mb-8">
              <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
                <div className="flex items-start gap-3">
                  <Store className="w-6 h-6 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-1" />
                  <div>
                    <h2 className="text-xl font-bold text-warm-900 dark:text-warm-100">
                      {hubs.length === 1 ? hubs[0].name : `${hubs.length} Market Hubs`}
                    </h2>
                    <p className="text-sm text-warm-600 dark:text-warm-400">
                      {totalHubBoothCount} vendor booth{totalHubBoothCount === 1 ? '' : 's'}
                    </p>
                    {totalAwaitingConfirmation > 0 && (
                      <p className="mt-1 text-sm font-bold text-amber-700 dark:text-amber-400">
                        {totalAwaitingConfirmation} booth{totalAwaitingConfirmation === 1 ? '' : 's'} awaiting your
                        confirmation
                        <span className="block font-normal text-warm-600 dark:text-warm-400">
                          Nothing can be sold from{' '}
                          {totalAwaitingConfirmation === 1 ? 'that booth' : 'those booths'} until you confirm.
                        </span>
                      </p>
                    )}
                  </div>
                </div>
                <Link
                  href={
                    totalAwaitingConfirmation > 0 && awaitingHub
                      ? `/organizer/hubs/${awaitingHub.id}/vendor-booths`
                      : hubs.length === 1
                        ? `/organizer/hubs/${hubs[0].id}/vendor-booths`
                        : '/organizer/hubs'
                  }
                  className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-4 rounded-lg transition-colors text-center"
                >
                  {totalAwaitingConfirmation > 0 ? 'Confirm Booths' : 'Manage Vendor Booths'}
                </Link>
              </div>
            </div>
          )}

          {/* Guided first-sale flow (2026-10-12): live sale with no items / draft ready to publish.
              Renders nothing while loading, on error, or when no sale qualifies. */}
          <FirstSaleNudge />

          {/* STATE-AWARE CONTENT */}

          {dashboardState === 'new' && (
            // STATE 1: New Organizer (0 sales ever)
            <div className="space-y-6 mb-8">
              {/* Hero Card -- suppressed when the organizer already owns a Market Hub: the
                  first-time-user "set up your first sale" framing is wrong for someone
                  already running a mall. Everything else in this state block (À la Carte
                  callout, Benefits Grid, Quick Link Grid) still renders as normal. */}
              {!ownsHubs && (
              <div className="bg-gradient-to-r from-amber-50 to-orange-50 dark:from-amber-900/20 dark:to-orange-900/20 border border-amber-200 dark:border-amber-700 rounded-lg p-8 text-center">
                <h2 className="text-2xl font-bold text-warm-900 dark:text-warm-100 mb-2">Welcome to FindA.Sale Organizer</h2>
                <p className="text-warm-600 dark:text-warm-400 mb-6">Let's set up your first sale in 5 minutes</p>

                {/* 3-Step Path */}
                <div className="flex justify-center gap-4 mb-8">
                  <div className="flex flex-col items-center">
                    <div className="w-10 h-10 rounded-full bg-amber-600 text-white flex items-center justify-center font-bold mb-2">1</div>
                    <p className="text-xs font-semibold text-warm-700 dark:text-warm-300">Sale Details</p>
                  </div>
                  <div className="w-16 border-t-2 border-amber-300 dark:border-amber-600 flex-1" style={{ marginTop: '20px' }}></div>
                  <div className="flex flex-col items-center">
                    <div className="w-10 h-10 rounded-full bg-amber-600 text-white flex items-center justify-center font-bold mb-2">2</div>
                    <p className="text-xs font-semibold text-warm-700 dark:text-warm-300">Add Items</p>
                  </div>
                  <div className="w-16 border-t-2 border-amber-300 dark:border-amber-600 flex-1" style={{ marginTop: '20px' }}></div>
                  <div className="flex flex-col items-center">
                    <div className="w-10 h-10 rounded-full bg-amber-600 text-white flex items-center justify-center font-bold mb-2">3</div>
                    <p className="text-xs font-semibold text-warm-700 dark:text-warm-300">Publish</p>
                  </div>
                </div>

                <Link
                  href="/organizer/create-sale"
                  className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-3 px-8 rounded-lg transition-colors mb-4"
                >
                  Create Your First Sale
                </Link>
                <p className="text-sm text-warm-600 dark:text-warm-400">
                  <Link href="/guide" className="text-amber-600 hover:text-amber-700 dark:text-amber-400 underline">View Getting Started Guide</Link>
                </p>
              </div>
              )}

              {/* À la Carte callout for new organizers */}
              <div className="bg-gradient-to-r from-purple-50 to-indigo-50 dark:from-purple-900/20 dark:to-indigo-900/20 border border-purple-200 dark:border-purple-800 rounded-lg p-4 text-center">
                <p className="text-sm text-warm-700 dark:text-warm-300">
                  <strong className="text-warm-900 dark:text-warm-100">Just testing?</strong> Your first sale is free to publish. No monthly commitment needed.
                </p>
              </div>

              {/* Benefits Grid */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-6">
                  <p className="text-4xl mb-3">📍</p>
                  <p className="font-semibold text-warm-900 dark:text-warm-100 mb-2">Reach 10,000+ treasure hunters in your area</p>
                  <p className="text-sm text-warm-600 dark:text-warm-400">Connect with local shoppers searching for great deals</p>
                </div>
                <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-6">
                  <p className="text-4xl mb-3">🤖</p>
                  <p className="font-semibold text-warm-900 dark:text-warm-100 mb-2">List items with photos. Smart tagging suggests descriptions</p>
                  <p className="text-sm text-warm-600 dark:text-warm-400">Snap photos and get auto-tagged suggestions instantly</p>
                </div>
                <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-6">
                  <p className="text-4xl mb-3">💰</p>
                  <p className="font-semibold text-warm-900 dark:text-warm-100 mb-2">Track earnings and manage holds in real time</p>
                  <p className="text-sm text-warm-600 dark:text-warm-400">See exactly what's selling and who's interested</p>
                </div>
              </div>

              {/* Quick Link Grid */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <Link href="/organizer/create-sale" className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-4 text-center hover:border-amber-600 dark:hover:border-amber-400 transition-colors">
                  <p className="text-lg mb-2">📋</p>
                  <p className="font-semibold text-warm-900 dark:text-warm-100 text-sm">Create Sale</p>
                </Link>
                <Link href="/sales" className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-4 text-center hover:border-amber-600 dark:hover:border-amber-400 transition-colors">
                  <p className="text-lg mb-2">🔍</p>
                  <p className="font-semibold text-warm-900 dark:text-warm-100 text-sm">Browse Inspiration</p>
                </Link>
                <Link href="/pricing" className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-4 text-center hover:border-amber-600 dark:hover:border-amber-400 transition-colors">
                  <p className="text-lg mb-2">💎</p>
                  <p className="font-semibold text-warm-900 dark:text-warm-100 text-sm">See Pricing</p>
                </Link>
              </div>
            </div>
          )}

          {dashboardState === 'active' && activeSale && (
            // STATE 2: Active Organizer (DRAFT or PUBLISHED sale)
            <div className="space-y-6 mb-8">
              {/* Sale Status Widget (HIGHEST PRIORITY): Enhanced with urgency + dynamic CTA */}
              {activeSale && (
                <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-6 overflow-hidden">
                  <Link href={`/organizer/edit-sale/${activeSale.id}`} className="block">
                    <div className="flex flex-col md:flex-row gap-6 cursor-pointer hover:opacity-80 transition-opacity">
                      {/* Photo Thumbnail */}
                      {activeSale.photoUrls && activeSale.photoUrls[0] && (
                        <div className="md:w-32 flex-shrink-0">
                          <Image src={activeSale.photoUrls[0]} alt={activeSale.title} width={128} height={128} className="w-full h-32 object-cover rounded-lg" unoptimized />
                        </div>
                      )}

                      <div className="flex-1">
                        <div className="flex items-start justify-between gap-4 mb-4">
                          <div className="flex-1">
                            <h2 className="text-2xl font-bold text-warm-900 dark:text-warm-100 mb-2">{activeSale.title}</h2>
                            {/* City and date display */}
                            {activeSale.city && (
                              <p className="text-sm text-warm-600 dark:text-warm-400 mb-3">
                                {activeSale.city}
                                {activeSale.startDate && activeSale.saleType !== 'RETAIL' && (
                                  <>
                                    {' • '}
                                    {activeSale.status === 'PUBLISHED' ? (
                                      <>
                                        📅 {activeSale.endDate ? formatSaleDateRange(activeSale) : formatSaleDate(activeSale, 'startDate')}
                                      </>
                                    ) : (
                                      formatSaleDate(activeSale, 'startDate')
                                    )}
                                  </>
                                )}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center gap-2 mb-3">
                              {activeSale.status === 'PUBLISHED' ? (
                                <Link href={`/sales/${activeSale.id}`} className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-200 hover:bg-green-200 dark:hover:bg-green-800 transition-colors`} title="See your sale as shoppers see it">
                                  🟢 LIVE
                                </Link>
                              ) : (
                                <span className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold bg-amber-100 dark:bg-amber-900 text-amber-800 dark:text-amber-200`}>
                                  ⚠️ DRAFT
                                </span>
                              )}
                              <Link href={`/organizer/edit-sale/${activeSale.id}`} className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-semibold bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors" title="Edit sale details" aria-label="Edit sale details">
                                <Pencil className="w-3.5 h-3.5" />
                              </Link>
                              {/* A DRAFT has no public page yet (/sales/:id 404s for it, even for the owner), so the shopper-view eye only shows once it is live. */}
                              {(activeSale.status === 'PUBLISHED' || activeSale.status === 'ENDED') && (
                                <Link href={`/sales/${activeSale.id}`} className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-semibold bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300 hover:bg-blue-200 dark:hover:bg-blue-800 transition-colors" title="View this sale as shoppers see it" aria-label="View this sale as shoppers see it">
                                  <Eye className="w-3.5 h-3.5" />
                                </Link>
                              )}
                              {statsData?.activeSale && (
                                <SalePerformanceBadge
                                  itemCount={statsData.activeSale.itemCount ?? 0}
                                  itemsSold={statsData.activeSale.itemsSold ?? 0}
                                  saleStatus={activeSale.status}
                                  endDate={activeSale.endDate}
                                />
                              )}
                              {(() => { const urgency = getUrgencyTag(); return urgency ? (
                                <span className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold ${urgency.color}`}>
                                  {urgency.text}
                                </span>
                              ) : null; })()}
                              {/* Weather Strip: own row on mobile, inline with badges on desktop */}
                              <div className="w-full sm:w-auto sm:flex-shrink-0">
                                <WeatherStrip saleStartDate={activeSale.startDate} dateLabel={formatSaleDate(activeSale, 'startDate', { weekday: 'short', month: 'short', day: 'numeric' })} saleCity={activeSale.city} status={activeSale?.status === 'PUBLISHED' ? 'LIVE' : undefined} />
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </Link>

                  {/* Consolidated Action Buttons Row */}
                  <div className="flex flex-wrap gap-2 mt-2 pt-2 border-t border-warm-200 dark:border-gray-700">
                    {activeSale.status === 'PUBLISHED' && (
                      <Link href={`/organizer/add-items/${activeSale.id}`} className="text-sm px-3 py-1 bg-purple-100 dark:bg-purple-900 text-purple-700 dark:text-purple-300 rounded-full hover:bg-purple-200 dark:hover:bg-purple-800 transition-colors" title="Add, edit, or remove items from this sale">
                        Items
                      </Link>
                    )}
                    {activeSale.status === 'DRAFT' && (
                      <></>
                    )}
                    {activeSale.status === 'DRAFT' && (
                      <Link href={`/organizer/add-items/${activeSale.id}`} className="text-sm px-3 py-1 bg-purple-100 dark:bg-purple-900 text-purple-700 dark:text-purple-300 rounded-full hover:bg-purple-200 dark:hover:bg-purple-800 transition-colors" title="Add items to this draft sale">
                        Items
                      </Link>
                    )}
                    {activeSale.status === 'DRAFT' && (
                      <button
                        type="button"
                        onClick={() => handlePublishDraft(activeSale)}
                        disabled={publishingSaleId === activeSale.id}
                        className="text-sm px-3 py-1 min-h-[44px] inline-flex items-center bg-amber-100 dark:bg-amber-900 text-amber-700 dark:text-amber-300 rounded-full hover:bg-amber-200 dark:hover:bg-amber-800 transition-colors disabled:opacity-60"
                        title="Publish this sale so shoppers can see it"
                      >
                        {isPublishingCard(activeSale.id) ? 'Publishing…' : 'Publish Sale'}
                      </button>
                    )}
                    <Link href={`/organizer/pos?saleId=${activeSale.id}`} className="text-sm px-3 py-1 bg-green-100 dark:bg-green-900 text-green-700 dark:text-green-300 rounded-full hover:bg-green-200 dark:hover:bg-green-800 transition-colors flex items-center gap-1" title="Open Point of Sale to process in-person transactions">
                      <ShoppingCart className="w-4 h-4" />
                      POS
                    </Link>
                    <Link href={`/organizer/holds?saleId=${activeSale.id}`} className="text-sm px-3 py-1 bg-orange-100 dark:bg-orange-900 text-orange-700 dark:text-orange-300 rounded-full hover:bg-orange-200 dark:hover:bg-orange-800 transition-colors flex items-center gap-1" title="View and manage shopper holds for this sale">
                      <Clock className="w-4 h-4" />
                      Holds
                    </Link>
                    <Link href={`/organizer/print-kit/${activeSale.id}`} className="text-sm px-3 py-1 bg-indigo-100 dark:bg-indigo-900 text-indigo-700 dark:text-indigo-300 rounded-full hover:bg-indigo-200 dark:hover:bg-indigo-800 transition-colors" title="Generate and print labels for your items">
                      🖨️ Print Kit
                    </Link>
                    {activeSale.status === 'PUBLISHED' && (
                      <button
                        onClick={() => setFlashDealSaleId(activeSale.id)}
                        className="text-sm px-3 py-1 bg-yellow-100 dark:bg-yellow-900 text-yellow-700 dark:text-yellow-300 rounded-full hover:bg-yellow-200 dark:hover:bg-yellow-800 transition-colors"
                        title="Create a flash deal to boost sales for specific items"
                      >
                        ⚡ Flash Deal
                      </button>
                    )}
                    {activeSale.status === 'PUBLISHED' && (
                      <button
                        onClick={() => setSocialPostSale({ id: activeSale.id, title: activeSale.title })}
                        className="text-sm px-3 py-1 bg-teal-100 dark:bg-teal-900 text-teal-700 dark:text-teal-300 rounded-full hover:bg-teal-200 dark:hover:bg-teal-800 transition-colors"
                        title="Generate social media posts for this sale"
                      >
                        📱 Social Posts
                      </button>
                    )}
                    {activeSale.status === 'PUBLISHED' && (
                      <button
                        onClick={() => setBoostSaleId(activeSale.id)}
                        className="text-sm px-3 py-1 bg-amber-100 dark:bg-amber-900 text-amber-700 dark:text-amber-300 rounded-full hover:bg-amber-200 dark:hover:bg-amber-800 transition-colors"
                        title="Boost this sale to the top of search and map results"
                      >
                        ⭐ Boost Sale
                      </button>
                    )}
                    {activeSale.status === 'PUBLISHED' && (
                      <button
                        onClick={() => {
                          setConfirmState({
                            open: true,
                            title: 'Close Sale',
                            message: 'Close this sale early? You can reopen it later from your dashboard.',
                            onConfirm: async () => {
                              try {
                                await api.patch(`/sales/${activeSale!.id}/status`, { status: 'ENDED' });
                                showToast('Sale closed. Completing your settlement', 'success');
                                setTimeout(() => router.push(`/organizer/settlement/${activeSale!.id}`), 800);
                              } catch (error: any) {
                                showToast(error.response?.data?.message || 'Failed to close sale', 'error');
                              }
                              setConfirmState(s => ({ ...s, open: false }));
                            },
                          });
                        }}
                        className="text-sm px-3 py-1 bg-red-100 dark:bg-red-900 text-red-700 dark:text-red-300 rounded-full hover:bg-red-200 dark:hover:bg-red-800 transition-colors"
                        title="End your sale before the scheduled end date"
                      >
                        Close Sale
                      </button>
                    )}
                  </div>

                  {/* B1: Post-publish share nudge */}
                  {activeSale.status === 'PUBLISHED' && !dismissedSharePrompts.has(activeSale.id) && (
                    <div className="mt-3 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-teal-50 dark:bg-teal-900/20 border border-teal-200 dark:border-teal-700 rounded-lg px-4 py-2.5">
                      <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto">
                        <span className="text-lg flex-shrink-0">📣</span>
                        <p className="text-sm font-medium text-teal-900 dark:text-teal-100 truncate min-w-0">Your sale is live. Spread the word!</p>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0 self-end sm:self-auto">
                        <button
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(`${window.location.origin}/sales/${activeSale.id}`);
                              showToast('Sale link copied!', 'success');
                            } catch {
                              showToast('Could not copy link', 'error');
                            }
                          }}
                          className="text-xs px-3 py-1 bg-teal-600 hover:bg-teal-700 text-white rounded-full font-semibold transition-colors"
                        >
                          Copy Link
                        </button>
                        <Link
                          href={`/organizer/promote/${activeSale.id}`}
                          className="text-xs px-3 py-1 bg-white dark:bg-gray-800 border border-teal-300 dark:border-teal-600 text-teal-700 dark:text-teal-300 rounded-full font-semibold hover:bg-teal-50 dark:hover:bg-teal-900/40 transition-colors"
                        >
                          More Options →
                        </Link>
                        <button
                          onClick={() => {
                            const next = new Set(dismissedSharePrompts);
                            next.add(activeSale.id);
                            setDismissedSharePrompts(next);
                            localStorage.setItem(`share-prompt-dismissed-${activeSale.id}`, '1');
                          }}
                          className="text-gray-500 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors p-0.5"
                          aria-label="Dismiss"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  )}

                  {/* B2: Sale-day sharing reminder */}
                  {activeSale.status === 'PUBLISHED' && (isDateToday(activeSale.startDate) || isDateTomorrow(activeSale.startDate)) && (
                    <div className="mt-2 flex items-center justify-between gap-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg px-4 py-2.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-lg">{isDateToday(activeSale.startDate) ? '🗓️' : '⏰'}</span>
                        <p className="text-sm font-medium text-amber-900 dark:text-amber-100 truncate">
                          {isDateToday(activeSale.startDate) ? 'Your sale starts today. Post in neighborhood groups for more foot traffic.' : 'Sale tomorrow. A quick share now drives morning shoppers.'}
                        </p>
                      </div>
                      <Link
                        href={`/organizer/promote/${activeSale.id}`}
                        className="flex-shrink-0 text-xs px-3 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded-full font-semibold transition-colors"
                      >
                        Share Now →
                      </Link>
                    </div>
                  )}

                  {/* Compact Holds Summary */}
                  <div className="mt-4 pt-4 border-t border-warm-200 dark:border-gray-700">
                    {(statsData?.activeSale?.holdCount ?? 0) === 0 ? (
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-sm text-gray-500 dark:text-gray-400">No active holds</p>
                        <Link href={`/organizer/holds?saleId=${activeSale.id}`} className="text-sm text-amber-600 dark:text-amber-400 font-semibold hover:underline flex-shrink-0">
                          View holds →
                        </Link>
                      </div>
                    ) : (
                      <div className="text-sm">
                        <p className="font-medium text-warm-900 dark:text-warm-100 mb-2">
                          {statsData?.activeSale?.holdCount} active hold{statsData?.activeSale?.holdCount !== 1 ? 's' : ''}
                        </p>
                        <Link href={`/organizer/holds?saleId=${activeSale.id}`} className="text-amber-600 dark:text-amber-400 font-semibold hover:underline">
                          Manage holds →
                        </Link>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Cash fee balance banner.
                  CORRECTED 2026-08-17: this read "You have $X ready to withdraw — Platform fee
                  credits available for payout" in green, which is the exact opposite of what
                  cashFeeBalance is. It is commission the organizer OWES on sales they collected
                  in cash, and cashFeeService.applyCashDebtToAppFee collects it from their next card
                  sale on FindA.Sale (Square app fee). Updated 2026-10-23: the old payout deduction is gone. Showing a debt as withdrawable
                  credit made a smaller-than-expected payout unexplainable. Same data, same
                  banner, honest copy. */}
              {cashFeeBalance > 0 && (
                <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg p-4 flex items-center justify-between">
                  <div>
                    <p className="font-semibold text-amber-900 dark:text-amber-100">${cashFeeBalance.toFixed(2)} in commission due on your cash sales</p>
                    <p className="text-sm text-amber-700 dark:text-amber-300">You already collected that money in person, so we collect it from your next card sale on FindA.Sale instead.</p>
                  </div>
                  <Link href="/organizer/earnings" className="bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors text-sm flex-shrink-0">
                    See details
                  </Link>
                </div>
              )}

              {/* Next Action Zone: 6-condition logic tree */}
              {statsData?.activeSale && (() => {
                const { status, id, holdCount } = statsData.activeSale;
                const { draft, available } = statsData.items;
                const hoursUntilEnd = getHoursRemaining(activeSale);

                // Condition 1: DRAFT + items.draft > 0 + no holds
                if (status === 'DRAFT' && draft > 0 && holdCount === 0) {
                  return (
                    <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg p-5">
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <p className="font-semibold text-amber-900 dark:text-amber-100 mb-1">Ready to go live? Publish your sale.</p>
                          <p className="text-sm text-amber-700 dark:text-amber-300">You have {draft} items ready.</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handlePublishDraft({ id, title: activeSale?.title })}
                          disabled={publishingSaleId === id}
                          className="bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-4 min-h-[44px] rounded-lg transition-colors text-sm flex-shrink-0 ml-4 disabled:opacity-60"
                        >
                          {isPublishingCard(id) ? 'Publishing…' : 'Publish Sale'}
                        </button>
                      </div>
                    </div>
                  );
                }

                // Condition 2: holdCount > 5 && items.available < 5
                if (holdCount > 5 && available < 5) {
                  return (
                    <div className="bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-700 rounded-lg p-5">
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <p className="font-semibold text-orange-900 dark:text-orange-100 mb-1">You have {holdCount} holds! Add more items.</p>
                          <p className="text-sm text-orange-700 dark:text-orange-300">Only {available} items left available.</p>
                        </div>
                        <Link href={`/organizer/add-items/${id}`} className="bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors text-sm flex-shrink-0 ml-4">
                          Add Items
                        </Link>
                      </div>
                    </div>
                  );
                }

                // Condition 3: endDate && hoursUntilEnd < 6 && status === PUBLISHED && holdCount > 0
                if (status === 'PUBLISHED' && hoursUntilEnd < 6 && hoursUntilEnd >= 0 && holdCount > 0) {
                  return (
                    <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 rounded-lg p-5">
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <p className="font-semibold text-red-900 dark:text-red-100 mb-1">Sale ends in {hoursUntilEnd}h with {holdCount} active holds.</p>
                          <p className="text-sm text-red-700 dark:text-red-300">Prepare to close and fulfill orders.</p>
                        </div>
                        <Link href="/organizer/holds" className="bg-red-600 hover:bg-red-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors text-sm flex-shrink-0 ml-4">
                          Review Holds
                        </Link>
                      </div>
                    </div>
                  );
                }

                // Condition 4: items.draft > 0 (includes drafts and unpublished items)
                if (draft > 0) {
                  return (
                    <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg p-5">
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <p className="font-semibold text-amber-900 dark:text-amber-100 mb-1">You have {draft} items to review.</p>
                          <p className="text-sm text-amber-700 dark:text-amber-300">Finish adding photos or details and publish when ready.</p>
                        </div>
                        <Link href={status === 'PUBLISHED' ? `/organizer/add-items/${id}/review` : `/organizer/add-items/${activeSale?.id ?? id}`} className="bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors text-sm flex-shrink-0 ml-4">
                          Review Items
                        </Link>
                      </div>
                    </div>
                  );
                }

                // Condition 5: viewCount > 10 && holdCount === 0
                if (statsData.activeSale.viewCount > 10 && holdCount === 0) {
                  return (
                    <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg p-5">
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <p className="font-semibold text-blue-900 dark:text-blue-100 mb-1">Visitors are checking out but no holds yet.</p>
                          <p className="text-sm text-blue-700 dark:text-blue-300">Keep adding items to attract more buyers.</p>
                        </div>
                        <Link href={`/organizer/add-items/${id}`} className="bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors text-sm flex-shrink-0 ml-4">
                          Add Items
                        </Link>
                      </div>
                    </div>
                  );
                }

                // Condition 6: Default (healthy): smart contextual nudge
                // Check item count first (use draft count if available)
                const itemCount = available || (statsData.items.total - statsData.items.draft) || 0;
                // Bug fix (2026-10-12): the old test also fired for a DRAFT sale whose items were all
                // item-published (items.draft === 0), telling an organizer with 14 items to add their
                // first items. Use this sale's own total item count (any review state) when available.
                const activeTotalItems = statsData.activeSale.totalItemCount;
                const hasNoItems = typeof activeTotalItems === 'number' ? activeTotalItems === 0 : itemCount === 0;

                if (hasNoItems) {
                  // FirstSaleNudge already features this sale with its own button: do not repeat it.
                  if (nudgedSaleId === id) return null;
                  return (
                    <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 text-sm text-amber-800 dark:text-amber-200">
                      <Link
                        href={`/organizer/add-items/${id}`}
                        className="inline-flex items-center min-h-[44px] font-semibold underline text-amber-800 dark:text-amber-200 hover:text-amber-900 dark:hover:text-amber-100"
                      >
                        Add your first item
                      </Link>
                    </div>
                  );
                }

                // Never show "live" wording for a DRAFT sale.
                if (status === 'DRAFT') {
                  if (nudgedSaleId === id) return null;
                  return (
                    <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 text-sm text-amber-800 dark:text-amber-200">
                      This sale is a draft. Shoppers can&apos;t see it until you publish it.{' '}
                      <Link
                        href={`/organizer/edit-sale/${id}?publish=1`}
                        className="inline-flex items-center min-h-[44px] font-semibold underline text-amber-800 dark:text-amber-200 hover:text-amber-900 dark:hover:text-amber-100"
                      >
                        Review and publish
                      </Link>
                    </div>
                  );
                }

                if (statsData.activeSale.viewCount > 10) {
                  return (
                    <div className="p-3 rounded-lg bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 text-sm text-blue-800 dark:text-blue-200">
                      {statsData.activeSale.viewCount} shoppers are viewing. Answer their questions
                    </div>
                  );
                }

                if (!activeSale?.description) {
                  return (
                    <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 text-sm text-amber-800 dark:text-amber-200">
                      Add a sale description to attract more shoppers
                    </div>
                  );
                }

                return (
                  <div className="p-3 rounded-lg bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-700 text-sm text-green-800 dark:text-green-200">
                    Your sale is live. Keep it up!
                  </div>
                );
              })()}

              {/* Other Active Sales: Collapsible Section (positioned before Real-Time Metrics) */}
              {(() => {
                const otherActiveSales = salesData?.filter(
                  (s: Sale) =>
                    s.id !== activeSale?.id &&
                    ['DRAFT', 'PUBLISHED', 'SCHEDULED'].includes(s.status)
                ) ?? [];

                const sortedOtherSales = otherActiveSales.sort(
                  (a: Sale, b: Sale) =>
                    new Date(b.startDate ?? 0).getTime() -
                    new Date(a.startDate ?? 0).getTime()
                );

                // Only show if there are other active sales
                if (sortedOtherSales.length === 0) return null;


                return (
                  <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg">
                    {/* Collapsible Header */}
                    <div className="flex justify-between items-center p-4 hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors">
                      <button
                        onClick={() => {
                          const next = !otherSalesExpanded;
                          setOtherSalesExpanded(next);
                          localStorage.setItem('dashboard_otherSalesExpanded', String(next));
                        }}
                        className="flex-1 flex justify-between items-center text-left"
                      >
                        <h3 className="text-sm font-semibold text-warm-900 dark:text-warm-100">
                          Other Sales ({sortedOtherSales.length})
                        </h3>
                        <span className={`transition-transform ${otherSalesExpanded ? 'rotate-180' : ''}`}>
                          ▼
                        </span>
                      </button>
                      <Link href="/organizer/command-center" className="text-xs text-blue-500 hover:text-blue-400 underline ml-2 whitespace-nowrap">
                        → Command Center
                      </Link>
                    </div>

                    {/* Expanded Content */}
                    {otherSalesExpanded && (
                      <div className="border-t border-warm-200 dark:border-gray-700 p-4 space-y-3">
                        {sortedOtherSales.slice(0, 2).map((sale: any) => (
                          <SecondarySaleCard
                            key={sale.id}
                            sale={sale}
                            stats={sale.stats || {
                              itemCount: 0,
                              holdCount: 0,
                              visitorCount: 0,
                            }}
                            onMakePrimary={(saleId) => {
                              setManualPrimaryId(saleId);
                              localStorage.setItem('dashboard_primarySaleId', saleId);
                            }}
                          />
                        ))}

                        {/* "More sales" link */}
                        {sortedOtherSales.length > 2 && (
                          <p className="text-sm text-warm-600 dark:text-warm-400 pt-2">
                            +{sortedOtherSales.length - 2} more sale
                            {sortedOtherSales.length - 2 !== 1 ? 's' : ''} in{' '}
                            <Link
                              href="/organizer/command-center"
                              className="text-amber-600 dark:text-amber-400 font-semibold hover:underline"
                            >
                              Command Center →
                            </Link>
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Booths this user RENTS at somebody else's market -- the mirror image of the
                  Market Hubs card further up the page. That card reads /api/organizer/hubs
                  (hubController.ts listMyHubs :292), which filters to hubs this organizer
                  OWNS, so it shows a vendor at another person's mall nothing at all. This one
                  reads /api/vendor-booth/my-booths, which is filtered to
                  `userId: req.user.id`. Renders NOTHING when the viewer has no claimed booths,
                  so an organizer who is not also a vendor sees no change. Note this card can
                  only ever reach organizers: dashboard.tsx's auth guard above (:489) sends
                  anyone without the ORGANIZER role to /access-denied, which is why the same
                  component is also mounted standalone at /vendor/booths for pure vendors.
                  Positioned here 2026-08-03 per Patrick's correction -- below the Next Action
                  Zone ("Review Items" etc.) and above the Sale Progress Tracker Widget, not at
                  the very bottom of the page as the first pass placed it. */}
              <MyVendorBoothsCard />

              {/* Selling tools quick access (built from organizerNav quickAccess entries) */}
              <SellingToolsCard />

              {/* Sale Progress Tracker Widget */}
              {activeSale && (
                <SaleProgressWidget saleId={activeSale.id} saleTitle={activeSale.title} />
              )}

              {/* Real-Time Metrics Panel */}
              {statsData?.activeSale && (
                <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-6">
                  <h3 className="text-lg font-semibold text-warm-900 dark:text-warm-100 mb-4">Real-Time Metrics</h3>
                  {statsData.activeSale.status === 'PUBLISHED' ? (
                    <>
                    {/* Live sale: 4-col metrics */}
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                      <Link href={`/organizer/add-items/${statsData.activeSale.id}`} className="text-center p-3 rounded-lg hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors cursor-pointer">
                        <div className="flex items-center justify-center gap-1 mb-2">
                          <p className="text-sm text-warm-600 dark:text-warm-400">Items Listed</p>
                          <Tooltip content="Total items you've added to this sale" position="top" />
                        </div>
                        {/* S1200-audit fix: was reading statsData.items.total (organizer-WIDE,
                            summed across every sale this organizer owns) instead of the
                            activeSale-scoped count -- every sibling metric on this card
                            (Visitors Today, holds) is scoped to just this sale, so this tile
                            silently showed a bigger, unrelated number. totalItemCount matches
                            the Add Items page's count exactly (see organizers.ts /stats). */}
                        <p className="text-3xl font-bold text-warm-900 dark:text-warm-100">{statsData.activeSale.totalItemCount ?? '--'}</p>
                      </Link>
                      <Link href="/organizer/ripples" className="text-center p-3 rounded-lg hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors cursor-pointer">
                        <div className="flex items-center justify-center gap-1 mb-2">
                          <p className="text-sm text-warm-600 dark:text-warm-400">Visitors Today</p>
                          <Tooltip content="Unique shoppers who viewed your sale today" position="top" />
                        </div>
                        <p className="text-3xl font-bold text-warm-900 dark:text-warm-100">{statsData.activeSale.viewCount ?? '--'}</p>
                      </Link>
                      <Link href="/organizer/holds" className="text-center p-3 rounded-lg hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors cursor-pointer">
                        <div className="flex items-center justify-center gap-1 mb-2">
                          <p className="text-sm text-warm-600 dark:text-warm-400">Active Holds</p>
                          <Tooltip content="Items shoppers are currently holding. These are reserved temporarily" position="top" />
                        </div>
                        <p className="text-3xl font-bold text-warm-900 dark:text-warm-100">{statsData.activeSale.holdCount ?? '--'}</p>
                      </Link>
                      <Link href="/organizer/pos" className="text-center p-3 rounded-lg hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors cursor-pointer">
                        <div className="flex items-center justify-center gap-1 mb-2">
                          <p className="text-sm text-warm-600 dark:text-warm-400">Items Sold</p>
                          <Tooltip content="Items marked as sold in this sale" position="top" />
                        </div>
                        <p className="text-3xl font-bold text-warm-900 dark:text-warm-100">{statsData.items.sold ?? '--'}</p>
                      </Link>
                    </div>
                    {/* Feature #404: OG Buyer count badge */}
                    {ogBuyerData != null && (
                      <div className="mt-4 pt-4 border-t border-warm-100 dark:border-gray-700 flex items-center gap-2">
                        <span className="text-sm text-warm-600 dark:text-warm-400">OG Buyer progress:</span>
                        <OGBuyerCountBadge count={ogBuyerData.count} limit={ogBuyerData.limit} />
                      </div>
                    )}
                    </>
                  ) : (
                    // Draft sale: 3-col metrics
                    <div className="grid grid-cols-3 gap-4">
                      <div className="text-center">
                        <p className="text-sm text-warm-600 dark:text-warm-400 mb-2">Items Drafted</p>
                        <p className="text-3xl font-bold text-warm-900 dark:text-warm-100">{statsData.items.draft ?? '--'}</p>
                      </div>
                      <div className="text-center">
                        <p className="text-sm text-warm-600 dark:text-warm-400 mb-2">Items with Photos</p>
                        <p className="text-3xl font-bold text-warm-900 dark:text-warm-100">{statsData.items.total != null && statsData.items.draft != null ? statsData.items.total - statsData.items.draft : '--'}</p>
                      </div>
                      <div className="text-center">
                        <p className="text-sm text-warm-600 dark:text-warm-400 mb-2">Ready to Publish</p>
                        <p className="text-3xl font-bold text-warm-900 dark:text-warm-100">{statsData.items.available != null ? Math.max(0, statsData.items.available) : '--'}</p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Tier Badge + Link (compact) */}
              {tierData && (
                <div className="flex items-center justify-between p-4 bg-warm-50 dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg">
                  <div className="flex items-center gap-3">
                    <div>
                      <OrganizerTierBadge tier={tierData.tier} showLevelUpCopy={true} completedSales={tierData.progress.completedSales} />
                      <p className="text-xs text-warm-600 dark:text-warm-400 mt-2">{tierData.progress.completedSales}/{tierData.progress.salesNeeded} sales until next tier</p>
                    </div>
                  </div>
                  {user?.organizerTier !== 'TEAMS' && (
                    <Link href="/pricing" className="text-amber-600 hover:text-amber-700 dark:text-amber-400 font-semibold text-sm">
                      View rank progress →
                    </Link>
                  )}
                </div>
              )}


              {/* Past Sales List */}
              {salesData && salesData.filter((s: Sale) => s.status === 'ENDED').length > 0 && (
                <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-6">
                  <div className="flex items-center justify-between mb-4">
                    <h3 className="text-lg font-semibold text-warm-900 dark:text-warm-100">Past Sales</h3>
                    <Link href="/organizer/sales" className="text-amber-600 hover:text-amber-700 dark:text-amber-400 text-sm font-semibold">
                      View all →
                    </Link>
                  </div>
                  <div className="space-y-2">
                    {salesData.filter((s: Sale) => s.status === 'ENDED').slice(0, 5).map((sale: Sale) => (
                      <div key={sale.id} className="flex flex-col sm:flex-row sm:items-center sm:justify-between p-3 rounded-lg hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors gap-2 sm:gap-0">
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-warm-900 dark:text-warm-100 text-sm truncate">{sale.title}</p>
                          <p className="text-xs text-warm-600 dark:text-warm-400 truncate">{sale.city}, {sale.state}</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 sm:ml-4">
                          <button
                            onClick={() => handleReopenSale(sale.id)}
                            className="text-amber-600 hover:text-amber-700 dark:text-amber-400 font-semibold text-xs px-3 py-1 border border-amber-300 dark:border-amber-600 rounded-full hover:bg-amber-50 dark:hover:bg-amber-900/30 transition-colors"
                          >
                            Reopen
                          </button>
                          {sale.status === 'ENDED' && (
                            <Link href={`/organizer/settlement/${sale.id}`} className="text-green-600 hover:text-green-700 dark:text-green-400 font-semibold text-xs">
                              Settle →
                            </Link>
                          )}
                          <Link href={`/sales/${sale.id}`} className="text-amber-600 hover:text-amber-700 dark:text-amber-400 font-semibold text-xs">
                            View Details →
                          </Link>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Feature #228: Dashboard Widgets: State 2 (active sale) */}
              {activeSale && (
                <>
                  {/* Widget Grid */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {isWidgetVisible(statsData?.activeSale?.saleType, 'SalePulse', statsData?.activeSale?.saleSubtype) && (
                      <SalePulseWidget saleId={activeSale.id} />
                    )}
                    {isWidgetVisible(statsData?.activeSale?.saleType, 'SmartBuyer', statsData?.activeSale?.saleSubtype) && (
                      <SmartBuyerWidget saleId={activeSale.id} />
                    )}
                    {isWidgetVisible(statsData?.activeSale?.saleType, 'HighValueTracker', statsData?.activeSale?.saleSubtype) && (
                      <HighValueTrackerWidget saleId={activeSale.id} />
                    )}
                    {isWidgetVisible(statsData?.activeSale?.saleType, 'EfficiencyCoaching', statsData?.activeSale?.saleSubtype) && (
                      <EfficiencyCoachingWidget />
                    )}
                  </div>
                </>
              )}

              {/* Search Engine Visibility card: #446 GEO Phase 7 */}
              <SmartSearchViewsCard />

              {/* Platform Reach Widget: shows headline platform stats */}
              <PlatformHighlightsWidget />

              {/* Demand Signals card: #454 Organizer Demand Dashboard */}
              <DemandSignalsCard />

              {/* My Teams Card: show team workspaces user is a member of */}
              <div className="mt-8 pt-8 border-t border-warm-200 dark:border-gray-700">
                <MyTeamsCard />
              </div>

            </div>
          )}

          {dashboardState === 'between' && (
            // STATE 3: Between Sales (all ENDED)
            <div className="space-y-6 mb-8">
              {/* Congratulations Card */}
              <div className="bg-gradient-to-r from-green-50 to-emerald-50 dark:from-green-900/20 dark:to-emerald-900/20 border border-green-200 dark:border-green-700 rounded-lg p-8 text-center">
                <h2 className="text-2xl font-bold text-green-900 dark:text-green-100 mb-2">Great job! Your sale has ended.</h2>
                <p className="text-green-700 dark:text-green-300 mb-6">Check out your earnings and see what sold.</p>
                <Link href="/organizer/create-sale" className="inline-block bg-green-700 hover:bg-green-800 text-white font-bold py-3 px-8 rounded-lg transition-colors">
                  Create Another Sale
                </Link>
              </div>

              {/* Selling tools quick access (built from organizerNav quickAccess entries) */}
              <SellingToolsCard />

              {/* Feature #228: Post-Sale Momentum + Efficiency Coaching: State 3 */}
              {salesData && salesData.length > 0 && (() => {
                const mostRecentEnded = salesData
                  .filter((s: Sale) => s.status === 'ENDED')
                  .sort((a: Sale, b: Sale) => new Date(b.endDate).getTime() - new Date(a.endDate).getTime())[0];
                if (!mostRecentEnded) return null;
                const revenue = statsData?.revenue?.mostRecentEndedSale ?? 0;
                // Calculate sale-specific stats from mostRecentEnded.items, not global stats
                const items = mostRecentEnded.items || [];
                const itemsSold = items.filter((item: any) => item.status === 'SOLD').length;
                const totalItems = items.length;
                return (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <PostSaleMomentumCard
                      saleId={mostRecentEnded.id}
                      saleTitle={mostRecentEnded.title}
                      totalRevenue={revenue}
                      itemsSold={itemsSold}
                      totalItems={totalItems}
                    />
                    <EfficiencyCoachingWidget />
                  </div>
                );
              })()}

              {/* Past Sales Archive */}
              <div className="bg-white dark:bg-gray-800 border border-warm-200 dark:border-gray-700 rounded-lg p-6">
                <h3 className="text-lg font-semibold text-warm-900 dark:text-warm-100 mb-4">Past Sales</h3>
                <div className="space-y-4">
                  {salesData.map((sale: Sale) => (
                    <div key={sale.id} className="flex flex-col sm:flex-row sm:items-center sm:justify-between p-4 bg-warm-50 dark:bg-gray-700 rounded-lg gap-3 sm:gap-0">
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-warm-900 dark:text-warm-100 truncate">{sale.title}</p>
                        <p className="text-sm text-warm-600 dark:text-warm-400 truncate">{sale.city}, {sale.state}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 sm:ml-4">
                        {sale.status === 'ENDED' && (
                          <>
                            <button
                              onClick={() => handleReopenSale(sale.id)}
                              className="text-amber-600 hover:text-amber-700 dark:text-amber-400 font-semibold text-sm px-3 py-1 border border-amber-300 dark:border-amber-600 rounded-full hover:bg-amber-50 dark:hover:bg-amber-900/30 transition-colors"
                            >
                              Reopen
                            </button>
                            <Link href={`/organizer/settlement/${sale.id}`} className="text-green-600 hover:text-green-700 dark:text-green-400 font-semibold text-sm">
                              Settle →
                            </Link>
                          </>
                        )}
                        <Link href={`/sales/${sale.id}`} className="text-amber-600 hover:text-amber-700 dark:text-amber-400 font-semibold text-sm">
                          View Details →
                        </Link>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

        </div>
        )}
      </div>
      )}

      <ConfirmDialog
        isOpen={confirmState.open}
        title={confirmState.title}
        message={confirmState.message}
        onConfirm={() => {
          confirmState.onConfirm();
          setConfirmState(s => ({ ...s, open: false }));
        }}
        onCancel={() => setConfirmState(s => ({ ...s, open: false }))}
      />

      {/* "Publish without items?" for dashboard publish and reopen (useGuardedPublish). */}
      {guardedPublish.dialog}

    </>
  );
}

export default OrganizerDashboard;
