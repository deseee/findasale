/**
 * Shopper Dashboard - Enhanced
 *
 * For authenticated shoppers to view:
 * - Activity summary (purchases, watchlist, saved items, streak points)
 * - Sales near them
 * - Recently viewed items
 * - Active flash deals
 * - Wishlist previews
 * - Notification preferences
 * - Purchase history, subscriptions, and pickups in tabs
 * Note: Favorites consolidated into /shopper/wishlist (My Collections page)
 */

import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDistanceToNow, parseISO } from 'date-fns';
import Link from 'next/link';
import api from '../../lib/api';
import { getItemImageUrl } from '../../lib/imageUtils';
import { useAuth } from '../../components/AuthContext';
import { huntPassIncludedWithRank, userHasHuntPass } from '../../lib/huntPass';
import { useRedirectWhen } from '../../hooks/useRedirect';
import { useToast } from '../../components/ToastContext';
import Head from 'next/head';
import ActivitySummary from '../../components/ActivitySummary';
import SalesNearYou from '../../components/SalesNearYou';
import RecentlyViewed from '../../components/RecentlyViewed';
import FlashDealsBanner from '../../components/FlashDealsBanner';
import YourWishlists from '../../components/YourWishlists';
import NotificationPreferences from '../../components/NotificationPreferences';
import MyPickupAppointments from '../../components/MyPickupAppointments';
import EmptyState from '../../components/EmptyState';
import StreakWidget from '../../components/StreakWidget'; // CD2 Phase 2: Streak Challenges
import RareFindsFeed from '../../components/RareFindsFeed'; // Hunt Pass: Rare Finds section
import Skeleton from '../../components/Skeleton';
import { useFollows } from '../../hooks/useFollows';
import BrandFollowManager from '../../components/BrandFollowManager';
import ClaimCard from '../../components/ClaimCard'; // Hold-to-Pay: Shopper pending payments
import useXpProfile from '../../hooks/useXpProfile';
import RankBadge, { ExplorerRank } from '../../components/RankBadge';
import RankProgressBar from '../../components/RankProgressBar';
import RankBenefitsCard from '../../components/RankBenefitsCard';
import MyTeamsCard from '../../components/MyTeamsCard';
import RankHeroSection from '../../components/RankHeroSection';
import ActionBar from '../../components/ActionBar';
import ExplorerGuildOnboardingCard from '../../components/ExplorerGuildOnboardingCard';

interface QrModalProps {
  qrDataUrl: string;
  referralLink: string | null;
  onClose: () => void;
  showToast: (message: string, type: 'success' | 'error' | 'info') => void;
}

function QrModal({ qrDataUrl, referralLink, onClose, showToast }: QrModalProps) {
  const [expanded, setExpanded] = React.useState(false);

  const handleShare = async () => {
    const link = referralLink || window.location.origin;
    if (navigator.share) {
      try {
        await navigator.share({ title: 'FindA.Sale', url: link });
      } catch {
        // User cancelled: no toast needed
      }
    } else {
      try {
        await navigator.clipboard.writeText(link);
        showToast('Link copied to clipboard!', 'success');
      } catch {
        showToast('Could not copy link', 'error');
      }
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black bg-opacity-60 z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-gray-900 dark:bg-gray-950 rounded-lg p-6 max-w-sm w-full shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-center mb-6">
          <h2 className="text-xl font-bold text-white">Your QR Code</h2>
          <button
            onClick={onClose}
            className="p-1 rounded-md text-gray-400 hover:text-white transition-colors"
            aria-label="Close QR modal"
          >
            <svg className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="flex justify-center mb-4">
          <button
            onClick={() => setExpanded((prev) => !prev)}
            className="focus:outline-none focus:ring-2 focus:ring-amber-500 rounded-lg"
            aria-label={expanded ? 'Shrink QR code' : 'Expand QR code'}
            title={expanded ? 'Click to shrink' : 'Click to expand'}
          >
            <img
              src={qrDataUrl}
              alt="Your personal QR code for checkout"
              className={`border-4 border-amber-600 rounded-lg transition-all duration-200 ${expanded ? 'w-72 h-72' : 'w-56 h-56'}`}
            />
          </button>
        </div>
        <p className="text-center text-xs text-gray-500 mb-4">Tap QR to {expanded ? 'shrink' : 'expand'}</p>
        <p className="text-center text-sm text-gray-300 mb-4">
          Show this to the organizer at checkout
        </p>
        <button
          onClick={handleShare}
          className="w-full bg-amber-600 hover:bg-amber-700 text-white py-2 px-4 rounded-lg font-semibold transition-colors"
        >
          Share My Link
        </button>
      </div>
    </div>
  );
}

const ShopperDashboard = () => {
  const router = useRouter();
  const { user, isLoading } = useAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<'overview' | 'subscribed' | 'pickups' | 'brands'>('overview');
  const [isHuntPassDismissed, setIsHuntPassDismissed] = useState(false);
  const [isReferralDismissed, setIsReferralDismissed] = useState(false);
  const [referralLink, setReferralLink] = useState<string | null>(null);
  const [shopperQRCodeDataUrl, setShopperQRCodeDataUrl] = useState<string | null>(null);
  const [qrOpen, setQrOpen] = useState(true);
  const [showQrModal, setShowQrModal] = useState(false);
  const [hasSeenGuildOnboarding, setHasSeenGuildOnboarding] = useState(false);
  const [welcomeDismissed, setWelcomeDismissed] = useState(false);

  // Handle hash-based tab navigation on mount and when hash changes
  useEffect(() => {
    if (router.isReady && router.asPath.includes('#')) {
      const hash = router.asPath.split('#')[1];
      if (['overview', 'subscribed', 'pickups', 'brands'].includes(hash)) {
        setActiveTab(hash as any);
      }
    }
  }, [router.isReady, router.asPath]);

  // Load Hunt Pass dismissal state from localStorage
  useEffect(() => {
    const dismissed = localStorage.getItem('huntpass_cta_dismissed');
    if (dismissed) {
      setIsHuntPassDismissed(true);
    }
  }, []);

  // Load Referral dismissal state from localStorage (7-day expiry)
  useEffect(() => {
    const dismissedAt = localStorage.getItem('referral_cta_dismissed');
    if (dismissedAt) {
      const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
      if (Date.now() - parseInt(dismissedAt, 10) < SEVEN_DAYS_MS) {
        setIsReferralDismissed(true);
      } else {
        localStorage.removeItem('referral_cta_dismissed');
      }
    }
  }, []);

  // Load Explorer's Guild onboarding state from localStorage
  useEffect(() => {
    const seen = localStorage.getItem('explorer_guild_onboarded');
    if (seen) {
      setHasSeenGuildOnboarding(true);
    }
  }, []);

  // Load welcome card dismissal state from localStorage
  useEffect(() => {
    const dismissed = localStorage.getItem('finda_welcome_dismissed');
    if (dismissed === 'true') {
      setWelcomeDismissed(true);
    }
  }, []);

  // Fetch referral code
  useEffect(() => {
    if (user?.id && !isReferralDismissed) {
      const fetchReferralCode = async () => {
        try {
          const response = await api.get('/referrals/my-code');
          if (response.data?.code) {
            const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
            setReferralLink(`${baseUrl}/register?ref=${response.data.code}`);
          }
        } catch (error) {
          if (process.env.NODE_ENV !== 'production') console.error('Failed to fetch referral code:', error);
        }
      };
      fetchReferralCode();
    }
  }, [user?.id, isReferralDismissed]);

  // Fetch shopper QR code
  useEffect(() => {
    if (user?.id) {
      const fetchQRCode = async () => {
        try {
          const response = await api.get(`/users/qr/${user.id}`);
          if (response.data?.qrCodeDataUrl) {
            setShopperQRCodeDataUrl(response.data.qrCodeDataUrl);
          }
        } catch (error) {
          if (process.env.NODE_ENV !== 'production') console.error('Failed to fetch QR code:', error);
        }
      };
      fetchQRCode();
    }
  }, [user?.id]);

  const handleDismissHuntPass = () => {
    localStorage.setItem('huntpass_cta_dismissed', 'true');
    setIsHuntPassDismissed(true);
  };

  const handleDismissReferral = () => {
    localStorage.setItem('referral_cta_dismissed', Date.now().toString());
    setIsReferralDismissed(true);
  };

  const handleCopyReferralLink = () => {
    if (referralLink) {
      navigator.clipboard.writeText(referralLink).then(() => {
        showToast('Referral link copied!', 'success');
      }).catch((err) => {
        console.warn('[dashboard] Clipboard write failed:', err);
      });
    }
  };

  const handleDismissWelcome = () => {
    localStorage.setItem('finda_welcome_dismissed', 'true');
    setWelcomeDismissed(true);
  };

  // All hooks MUST be called before any conditional return (Rules of Hooks).
  // Queries are guarded by `enabled: !!user?.id` so they do nothing when user is null.
  const { data: purchases, isError: purchasesError, isLoading: purchasesLoading } = useQuery({
    queryKey: ['shopper-purchases'],
    queryFn: async () => {
      const response = await api.get('/users/purchases');
      return response.data;
    },
    enabled: !!user?.id,
  });

  // Favorites consolidated to /shopper/wishlist (My Collections page)

  const { data: userData, isError: userDataError, isLoading: userDataLoading } = useQuery({
    queryKey: ['user'],
    queryFn: async () => {
      const response = await api.get('/users/me');
      return response.data;
    },
    enabled: !!user?.id,
  });

  const { data: follows, isLoading: followsLoading, isError: followsError } = useFollows();

  // Hold-to-Pay: Fetch pending invoices for shopper
  const { data: pendingInvoices = [], isError: invoicesError, isLoading: invoicesLoading } = useQuery({
    queryKey: ['pending-invoices'],
    queryFn: async () => {
      const response = await api.get('/reservations/my-invoices');
      return response.data || [];
    },
    enabled: !!user?.id,
  });

  // Fetch shopper holds for Pickups tab
  const { data: holds = [], isLoading: holdsLoading, isError: holdsError } = useQuery({
    queryKey: ['shopper-holds'],
    queryFn: async () => {
      const response = await api.get('/reservations/shopper');
      return response.data || [];
    },
    enabled: !!user?.id,
  });

  // Fetch XP profile for rank progress
  const { data: xpProfile, isLoading: xpLoading, isError: xpError } = useXpProfile(!!user?.id);

  // Redirect unauthenticated users: must come AFTER all hook calls
  const needsLogin = !isLoading && !user;
  useRedirectWhen(needsLogin, '/login?redirect=/shopper/dashboard');
  if (needsLogin) return null;

  // Check if any critical fetch has failed
  const hasError = purchasesError || userDataError || followsError || invoicesError || holdsError || xpError;

  // Rank threshold configuration: must match backend xpService.ts RANK_THRESHOLDS
  const RANK_THRESHOLDS: Record<ExplorerRank, number> = {
    INITIATE: 0,
    SCOUT: 500,
    RANGER: 2000,
    SAGE: 5000,
    GRANDMASTER: 12000,
  };

  // Next rank thresholds (XP required to reach the next rank from current rank)
  const NEXT_RANK_THRESHOLDS: Record<ExplorerRank, number> = {
    INITIATE: 500,
    SCOUT: 2000,
    RANGER: 5000,
    SAGE: 12000,
    GRANDMASTER: 12000,
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900 py-8">
        <div className="max-w-6xl mx-auto px-4">
          <Skeleton className="h-10 w-64 mb-8" />
          <div className="space-y-4">
            {[1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-40" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  // Determine shopper state: new (0 purchases) vs. returning (has purchases or saves)
  const isNewShopper = !purchases || purchases.length === 0;

  return (
    <>
      <Head>
        <title>My Dashboard - FindA.Sale</title>
      </Head>
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900">
        <div className="max-w-6xl mx-auto px-4 py-8">
          {/* Error banner: shows if any critical fetch fails. Real Retry button
              (2026-08-29 audit fix -- was text-only "Please refresh", no clickable
              recovery action, per D-009). Full reload chosen over per-query refetch
              since 5 independent queries (2 of them via hooks outside this file --
              useFollows, useXpProfile -- whose query keys/refetch fns aren't exposed
              here) feed into one banner; a reload re-runs all of them correctly with
              no risk of missing one. */}
          {hasError && (
            <div className="mb-6 p-4 bg-red-50 dark:bg-red-900/20 border border-red-300 dark:border-red-700 rounded-lg flex items-center justify-between gap-4">
              <p className="text-red-800 dark:text-red-300 font-semibold">Something went wrong loading your dashboard.</p>
              <button
                onClick={() => window.location.reload()}
                className="shrink-0 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-semibold transition-colors"
              >
                Retry
              </button>
            </div>
          )}

          {/* Above the fold: State-aware hero section. Skeleton while purchases loads
              (2026-08-29 audit fix -- was flashing the New Shopper banner to returning
              shoppers for a moment because isNewShopper defaulted true pre-load). */}
          {purchasesLoading ? (
            <div className="mb-8">
              <Skeleton className="h-10 w-64 mb-4" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : isNewShopper && !welcomeDismissed ? (
            // State A: New shopper
            <div className="relative bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 p-8 mb-8 text-center">
              <button
                onClick={handleDismissWelcome}
                className="absolute top-3 right-3 text-warm-500 dark:text-warm-400 hover:text-warm-600 dark:hover:text-warm-400 transition-colors"
                aria-label="Dismiss welcome card"
              >
                ×
              </button>
              <h1 className="text-4xl font-bold text-warm-900 dark:text-warm-100 mb-2">Welcome to treasure hunting!</h1>
              <p className="text-lg text-warm-600 dark:text-warm-400 mb-6">Explore nearby sales, add your favorite items, and discover unique treasures.</p>
              <div className="flex flex-col sm:flex-row gap-3 justify-center">
                <Link
                  href="/"
                  className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-3 px-6 rounded-lg transition-colors"
                >
                  Browse Sales
                </Link>
                <Link
                  href="/map"
                  className="inline-block border-2 border-amber-600 text-amber-600 hover:bg-amber-50 dark:hover:bg-gray-700 font-bold py-3 px-6 rounded-lg transition-colors"
                >
                  See What's Near You
                </Link>
              </div>
            </div>
          ) : (
            // State B: Returning shopper
            <div className="mb-8">
              <h1 className="text-3xl font-bold text-warm-900 dark:text-warm-100 mb-4 [overflow-wrap:anywhere]">
                Welcome back, {user?.firstName || user?.name || 'Explorer'}!
              </h1>

              {/* Personalized hook: Priority 1 - Pending payments */}
              {pendingInvoices && pendingInvoices.length > 0 && (
                <div className="bg-red-50 dark:bg-red-900/20 border-l-4 border-red-500 p-4 mb-6 rounded">
                  <p className="text-red-900 dark:text-red-300 font-semibold">
                    💳 You have {pendingInvoices.length} pending payment{pendingInvoices.length !== 1 ? 's' : ''} due by{' '}
                    {pendingInvoices[0]?.expiresAt
                      ? new Date(pendingInvoices[0].expiresAt).toLocaleDateString()
                      : 'soon'}
                  </p>
                  <Link
                    href="#overview"
                    className="text-red-600 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300 font-semibold underline text-sm mt-2 inline-block"
                  >
                    Complete Payments →
                  </Link>
                </div>
              )}
            </div>
          )}

          {/* 1. Rank/XP Hero Card */}
          <div className="mb-8">
            {xpLoading ? (
              <Skeleton className="h-64" />
            ) : xpProfile ? (
              <RankHeroSection
                rank={xpProfile.explorerRank}
                rankXp={xpProfile.rankProgress.currentXp}
                xpToNext={NEXT_RANK_THRESHOLDS[xpProfile.explorerRank]}
                userName={user?.firstName || user?.name || 'Explorer'}
                huntPassIncluded={huntPassIncludedWithRank(xpProfile)}
              />
            ) : (
              <div className="h-64 rounded-lg border border-warm-200 dark:border-gray-700 flex items-center justify-center bg-white dark:bg-gray-800">
                <p className="text-warm-500 dark:text-gray-400 text-sm">Couldn't load your rank. Refresh to try again.</p>
              </div>
            )}
          </div>

          {/* 1a. QR expanded panel (immediately below RankHeroSection, only when qrOpen === true) */}
          {shopperQRCodeDataUrl && qrOpen && (
            <div className="relative bg-white dark:bg-gray-800 rounded-lg border border-warm-200 dark:border-gray-700 p-6 mb-8 w-full">
              <button
                onClick={() => setQrOpen(false)}
                className="absolute top-3 right-3 text-warm-500 dark:text-gray-400 hover:text-warm-600 dark:hover:text-gray-300 transition-colors"
                aria-label="Hide QR code panel"
              >
                ×
              </button>
              <p className="text-sm text-warm-600 dark:text-warm-400 mb-4">
                Show this to the organizer at checkout to instantly load your active holds and cart items.
              </p>
              <div className="flex justify-center mb-4">
                <img
                  src={shopperQRCodeDataUrl}
                  alt="Your personal QR code for checkout"
                  className="w-48 h-48 border-2 border-warm-200 dark:border-gray-600 rounded-lg"
                />
              </div>
              <p className="text-xs text-warm-500 dark:text-warm-400 text-center">
                Scan to verify your account and active holds at POS
              </p>
            </div>
          )}

          {/* QR Modal */}
          {showQrModal && shopperQRCodeDataUrl && (
            <QrModal
              qrDataUrl={shopperQRCodeDataUrl}
              referralLink={referralLink}
              onClose={() => setShowQrModal(false)}
              showToast={showToast}
            />
          )}

          {/* 1b. Explorer's Guild Onboarding Card (for INITIATE users) */}
          {xpProfile && xpProfile.explorerRank === 'INITIATE' && !hasSeenGuildOnboarding && (
            <ExplorerGuildOnboardingCard
              onDismiss={() => setHasSeenGuildOnboarding(true)}
            />
          )}

          {/* 2. Action buttons row (Browse Sales, Collections, Purchase History, Treasure Trails, My QR) */}
          <ActionBar className="mb-8" onQrClick={() => setShowQrModal(true)} />

          {/* 2a. Streak / XP / Hunt Pass quick strip */}
          <div className="mb-8">
            <StreakWidget />
          </div>

          {/* 4. Hunt Pass CTA strip (keep it slim) */}
          {user && xpProfile && !userHasHuntPass(user) && !userHasHuntPass(xpProfile) && (
            <div className="flex items-center justify-between bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-700 rounded-lg px-4 py-3 mb-6">
              <span className="text-sm text-purple-800 dark:text-purple-200">
                ⭐ <strong>Hunt Pass</strong>. Earn 1.5x XP on every purchase
              </span>
              <Link
                href="/shopper/hunt-pass"
                className="text-sm font-semibold text-purple-700 dark:text-purple-300 hover:text-purple-900 dark:hover:text-purple-100 whitespace-nowrap ml-4"
              >
                $4.99/mo →
              </Link>
            </div>
          )}

          {/* 5. Share & Earn Referral Card */}
          {user && !isReferralDismissed && (
            <div className="relative bg-gradient-to-r from-amber-50 to-orange-50 dark:from-amber-900/20 dark:to-orange-900/20 border border-amber-200 dark:border-amber-700 rounded-lg p-5 mb-6">
              <button
                onClick={handleDismissReferral}
                className="absolute top-3 right-3 text-warm-500 dark:text-warm-400 hover:text-warm-600 dark:hover:text-warm-400 transition-colors"
                aria-label="Dismiss referral card"
              >
                ×
              </button>
              <div className="flex items-start gap-3">
                <span className="text-2xl">🎁</span>
                <div className="flex-1">
                  <h3 className="font-semibold text-amber-900 dark:text-amber-200 mb-1">Share & Earn</h3>
                  <p className="text-sm text-amber-800 dark:text-amber-300 mb-3">
                    Invite friends to FindA.Sale and earn XP when they join and when they first buy something. Share your personal link and climb the ranks faster!
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Link
                      href="/shopper/referrals"
                      className="inline-block bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold py-2 px-4 rounded-lg transition-colors"
                    >
                      View Referral Page →
                    </Link>
                    {referralLink && (
                      <button
                        onClick={handleCopyReferralLink}
                        className="inline-block border border-amber-600 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/30 text-sm font-semibold py-2 px-4 rounded-lg transition-colors"
                      >
                        Copy Link
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Tabs */}
          <div role="tablist" className="flex gap-2 mb-8 border-b border-warm-200 dark:border-gray-700 overflow-x-auto">
            {[
              { id: 'overview', label: 'Overview' },
              { id: 'subscribed', label: 'Subscribed' },
              { id: 'pickups', label: 'Pickups' },
              { id: 'brands', label: 'Brands' },
            ].map((tab) => (
              <button
                key={tab.id}
                role="tab"
                aria-selected={activeTab === tab.id}
                onClick={() => {
                  setActiveTab(tab.id as any);
                  router.push(`#${tab.id}`);
                }}
                className={`pb-2 font-medium whitespace-nowrap transition-colors ${
                  activeTab === tab.id
                    ? 'border-b-2 border-amber-600 text-amber-600'
                    : 'text-warm-600 dark:text-warm-400 hover:text-warm-900 dark:hover:text-warm-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Overview Tab */}
          {activeTab === 'overview' && (
            <div className="space-y-6">
              {/* Achievements now live on /shopper/explorer-profile only (S540 dedup) */}

              {/* Hold-to-Pay: Pending Payments Section: Priority #1. Skeleton while
                  invoices load (2026-08-29 audit fix -- was silently rendering nothing
                  until resolved). */}
              {invoicesLoading ? (
                <Skeleton className="h-32" />
              ) : pendingInvoices && pendingInvoices.length > 0 && (
                <div>
                  <h2 className="text-xl font-bold text-warm-900 dark:text-warm-100 mb-4">
                    💳 Pending Payments ({pendingInvoices.length})
                  </h2>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {/* Wired against the shape GET /reservations/my-invoices actually
                        returns (reservationController.ts getMyInvoices): id, status,
                        totalAmount, platformFeeAmount, stripeSessionId, expiresAt,
                        createdAt, item. Every flat `invoice.itemX` key read here before
                        was undefined -- itemPrice undefined made `itemPrice.toFixed(2)`
                        throw during render, and itemId undefined made the release button
                        send `DELETE /reservations/undefined`.
                        `reservationId`, `checkoutUrl` and `organizerName` are still
                        absent from that response and are spec'd as a backend change; the
                        component degrades safely on each rather than firing a bad
                        request. */}
                    {pendingInvoices.map((invoice: any) => (
                      <ClaimCard
                        key={invoice.id}
                        invoiceId={invoice.id}
                        reservationId={invoice.reservationId}
                        itemTitle={invoice.item?.title}
                        itemPrice={invoice.item?.price}
                        itemPhoto={invoice.item?.photoUrls?.[0]}
                        checkoutUrl={invoice.checkoutUrl}
                        expiresAt={invoice.expiresAt}
                        organizerName={invoice.organizerName ?? invoice.item?.sale?.title}
                        onPaymentSuccess={() => {
                          queryClient.invalidateQueries({ queryKey: ['pending-invoices'] });
                          queryClient.invalidateQueries({ queryKey: ['shopper-holds'] });
                        }}
                        onReleaseHold={() => {
                          queryClient.invalidateQueries({ queryKey: ['pending-invoices'] });
                          queryClient.invalidateQueries({ queryKey: ['shopper-holds'] });
                        }}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Your Collections: Priority #2 (after pending payments) */}
              <YourWishlists />

              {/* Recently Viewed */}
              <RecentlyViewed />

              {/* My Teams Card */}
              <MyTeamsCard />

              {/* Rank Benefits: what the shopper's current rank unlocks */}
              {xpProfile && !xpLoading && (
                <RankBenefitsCard rank={xpProfile.explorerRank} huntPassIncluded={huntPassIncludedWithRank(xpProfile)} />
              )}

              {/* Hunt Pass Active Badge */}
              {user && userHasHuntPass(user) && (
                <div className="bg-gradient-to-r from-purple-50 to-pink-50 dark:from-purple-900/20 dark:to-pink-900/20 border border-purple-200 dark:border-purple-700 rounded-lg p-4">
                  <div className="flex items-start gap-3">
                    <span className="text-xl">✅</span>
                    <div className="flex-1">
                      <h3 className="font-semibold text-purple-900 dark:text-purple-300 mb-1">Hunt Pass Active</h3>
                      <p className="text-sm text-purple-800 dark:text-purple-200">You're earning 1.5x XP on almost every action and get 12-hour early access to Legendary items!</p>
                    </div>
                  </div>
                </div>
              )}

              {/* Rare Finds Feed: Hunt Pass only. Skeleton while userData loads
                  (2026-08-29 audit fix -- was silently rendering nothing until resolved). */}
              {userDataLoading ? (
                <Skeleton className="h-6 w-40" />
              ) : (
                userData && userHasHuntPass(userData) && <RareFindsFeed />
              )}

              <ActivitySummary />

              {/* SalesNearYou hidden per Patrick feedback: feature not working */}
              {false && <SalesNearYou />}

              <FlashDealsBanner />

              {/* Notification preferences */}
              <NotificationPreferences userPrefs={userData?.notificationPrefs} />
            </div>
          )}

          {/* Subscribed Tab */}
          {activeTab === 'subscribed' && (
            <div>
              {followsLoading ? (
                <div className="space-y-3">
                  {[1, 2, 3].map((i) => <Skeleton key={i} className="h-16" />)}
                </div>
              ) : follows && follows.length > 0 ? (
                <div className="space-y-3">
                  {follows.map((follow) => (
                    <div key={follow.id} className="card p-4 flex items-center gap-4 hover:shadow-md transition-shadow">
                      {follow.organizer.profilePhoto ? (
                        <img
                          src={follow.organizer.profilePhoto}
                          alt={follow.organizer.businessName}
                          className="w-12 h-12 rounded-full object-cover flex-shrink-0"
                        />
                      ) : (
                        <div className="w-12 h-12 rounded-full bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center text-amber-700 dark:text-amber-300 font-bold text-lg flex-shrink-0">
                          {follow.organizer.businessName.charAt(0).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0">
                        <Link href={`/organizers/${follow.organizerId}`}>
                          <p className="font-semibold text-warm-900 dark:text-warm-100 hover:text-amber-600 dark:hover:text-amber-400 truncate cursor-pointer">
                            {follow.organizer.businessName}
                          </p>
                        </Link>
                        <p className="text-xs text-warm-500 dark:text-warm-400">
                          Following since {new Date(follow.createdAt).toLocaleDateString()}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-center py-16">
                  <p className="text-5xl mb-4">🔔</p>
                  <h3 className="text-xl font-semibold text-warm-900 dark:text-warm-100 mb-2">No organizers followed yet</h3>
                  <p className="text-warm-600 dark:text-warm-400 mb-6">
                    Follow an organizer from any sale page to see their upcoming sales here.
                  </p>
                  <Link
                    href="/"
                    className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-6 rounded-lg transition-colors"
                  >
                    Browse Sales
                  </Link>
                </div>
              )}
            </div>
          )}

          {/* Pickups Tab */}
          {activeTab === 'pickups' && (
            <div className="space-y-8">
              {/* Booked pickup appointments (time-slot bookings) */}
              <MyPickupAppointments />

              {/* Active holds */}
              {holdsLoading ? (
                <div className="space-y-3">
                  {[1, 2, 3].map((i) => <Skeleton key={i} className="h-24" />)}
                </div>
              ) : holds && holds.length > 0 ? (
                <div className="space-y-4">
                  {holds.map((hold: any) => (
                    <div key={hold.id} className="card p-4 border border-warm-200 dark:border-gray-700 rounded-lg hover:shadow-md transition-shadow">
                      <div className="flex gap-4">
                        {hold.item.photoUrls && hold.item.photoUrls.length > 0 && (
                          <img
                            src={getItemImageUrl(hold.item.photoUrls[0]) ?? hold.item.photoUrls[0]}
                            alt={hold.item.title}
                            className="w-20 h-20 object-cover rounded-md flex-shrink-0"
                          />
                        )}
                        <div className="flex-1 min-w-0">
                          <h3 className="font-semibold text-warm-900 dark:text-warm-100 mb-1">
                            {hold.item.title}
                          </h3>
                          <p className="text-sm text-warm-600 dark:text-warm-400 mb-2">
                            {hold.item.sale?.title}
                          </p>
                          <div className="flex items-center gap-2">
                            {hold.expiresAt && (
                              <span className="text-xs text-amber-600 dark:text-amber-400 font-medium">
                                Expires in{' '}
                                {formatDistanceToNow(parseISO(hold.expiresAt), { addSuffix: true })}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-col gap-2 flex-shrink-0">
                          {hold.item.id && (
                            <Link
                              href={`/items/${hold.item.id}`}
                              className="text-sm font-semibold text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300"
                            >
                              View Item
                            </Link>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-center py-16">
                  <p className="text-5xl mb-4">🎁</p>
                  <h3 className="text-xl font-semibold text-warm-900 dark:text-warm-100 mb-2">No active holds</h3>
                  <p className="text-warm-600 dark:text-warm-400 mb-6">
                    When you place a hold on an item at a sale, it will appear here.
                  </p>
                  <Link
                    href="/"
                    className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-6 rounded-lg transition-colors"
                  >
                    Browse Sales
                  </Link>
                </div>
              )}
            </div>
          )}

          {/* Brands Tab */}
          {activeTab === 'brands' && (
            <div>
              <BrandFollowManager />
            </div>
          )}

        </div>
      </div>
    </>
  );
};

export default ShopperDashboard;
