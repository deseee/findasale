import '../styles/globals.css';
// Leaflet base stylesheet: imported globally so it is present in the bundle BEFORE
// the map ever mounts. Previously loaded via an async <link> inside SaleMapInner,
// which race-loaded: Leaflet would init the map before .leaflet-map-pane got its
// CSS, leaving the pane stuck at the identity transform so markers projected
// thousands of px off-screen (H-002 attempt 2). A static import guarantees the CSS
// is applied before _resetView runs.
import 'leaflet/dist/leaflet.css';
import type { AppProps } from 'next/app';
import dynamic from 'next/dynamic';
// SSR-skip: @vercel/speed-insights ESM build does `import { useEffect } from "react"`,
// which fails Node's strict ESM loader against react@18 CJS and 500s every SSR page.
// ssr:false defers it to the browser, where React is loaded as a real module.
// NOTE (2026-07-23): <Analytics/> from @vercel/analytics was removed here: Vercel Web
// Analytics is a paid Hobby add-on that isn't enabled on this project (confirmed via
// 404 from the Analytics API), so its beacon to /_vercel/insights/view was pure wasted
// Edge Request traffic (~376 req/day, see Firewall Traffic "Top Request Paths").
// Speed Insights is a separate product/beacon: left in place, not confirmed unpaid.
const SpeedInsights = dynamic(
  () => import('@vercel/speed-insights/next').then((m) => m.SpeedInsights),
  { ssr: false }
);
import { useState, useEffect, useRef, useCallback } from 'react';
import { useRouter } from 'next/router';
import Head from 'next/head';
import { QueryClient, QueryClientProvider, MutationCache } from '@tanstack/react-query';
import { SessionProvider, useSession, signOut } from 'next-auth/react';
import api from '../lib/api';
import { csrfHeaders } from '../lib/csrfHeader';
import { CLAIM_COPY, classifyClaim, rememberClaim, type ClaimOutcome } from '../lib/claimOutcome';
import { isLinkingGoogle } from '../lib/linkGoogle';
import { shouldShowSwUpdateToast } from '../lib/swUpdateToast';
import { retryOnce } from '../lib/queryRetry';
import { askAgain, forgetAnswers, lookAgainAsMember } from '../lib/sessionAnswers';
import Layout from '../components/Layout';
import { AuthProvider, useAuth } from '../components/AuthContext';
import { ToastProvider, useToast } from '../components/ToastContext';
import { CartProvider } from '../context/CartContext';
import { FeedbackProvider } from '../context/FeedbackContext';
const InstallPrompt = dynamic(() => import('../components/InstallPrompt'), { ssr: false });
const FeedbackSurvey = dynamic(() => import('../components/FeedbackSurvey'), { ssr: false });
import { usePushSubscription } from '../hooks/usePushSubscription';
import { useTheme } from '../hooks/useTheme'; // #63: Dark Mode
import { useSentryUserContext } from '../hooks/useSentryUserContext'; // Feature #21: User Impact Scoring
import OnboardingModal from '../components/OnboardingModal'; // Phase 27
const PosPaymentRequestAlert = dynamic(() => import('../components/PosPaymentRequestAlert'), { ssr: false });
import ErrorBoundary from '../components/ErrorBoundary';
const NudgeBar = dynamic(() => import('../components/NudgeBar'), { ssr: false });
const RankUpManager = dynamic(() => import('../components/RankUpManager'), { ssr: false });
const PassportUnlockManager = dynamic(() => import('../components/PassportUnlockManager'), { ssr: false }); // Sale Passport (feature #29): global stamp/milestone unlock toasts
import { DegradationProvider } from '../contexts/DegradationContext'; // Feature #20: Proactive Degradation Mode
const DegradationBanner = dynamic(() => import('../components/DegradationBanner'), { ssr: false }); // Feature #20: Proactive Degradation Mode
import { useDegradationMode } from '../hooks/useDegradationMode'; // Feature #20: Proactive Degradation Mode
import { LowBandwidthProvider } from '../contexts/LowBandwidthContext'; // Feature #22: Low-Bandwidth Mode
const LowBandwidthBanner = dynamic(() => import('../components/LowBandwidthBanner'), { ssr: false }); // Feature #22: Low-Bandwidth Mode
const ImpersonationBanner = dynamic(() => import('../components/ImpersonationBanner'), { ssr: false }); // 2026-09-25: exit-impersonation-adr
import { useLowBandwidthInitializer } from '../hooks/useLowBandwidthInitializer'; // Feature #22: Low-Bandwidth Mode
import { OfflineSyncProvider } from '../contexts/OfflineSyncContext'; // Feature #69: Local-First Offline Mode
import CookieConsentBanner from '../components/CookieConsentBanner';
import GoogleAnalytics from '../components/GoogleAnalytics';

// #63 Dark Mode: Apply theme class on mount to prevent FOUC
function ThemeInitializer() {
  useTheme(); // Side effect: applies dark/light class to <html> on mount

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const savedSize = localStorage.getItem('findasale_font_size');
    if (savedSize) {
      document.documentElement.style.setProperty('--base-font-size', savedSize + 'px');
    }
  }, []);

  return null;
}

// SW update notifier: renders a dismissible toast when a new service worker is waiting
// Registers the user's browser for push notifications once they're logged in
function PushSubscriber() {
  usePushSubscription();
  return null;
}

// Feature #21: Sync user context to Sentry on every login/logout
// Enables prioritization by user impact (tier, points, hunt pass status)
function SentryUserContextSync() {
  useSentryUserContext();
  return null;
}

// Feature #22: Monitor network quality and sync to global context
function LowBandwidthMonitor() {
  useLowBandwidthInitializer(); // Syncs network quality hook to LowBandwidthContext
  return null;
}

// Fixes FINDASALE-NEXTJS-10 -- stale-deployment recovery. This project deploys to
// Vercel on every push to main, at very high frequency (often multiple deploys/hour --
// see git history / Railway deploy list for comparable frequency on the backend side).
// A page already open in a browser holds the OLD build's buildId. Next.js client-side
// navigation -- <Link> clicks AND Next's automatic viewport prefetch of any <Link>
// (e.g. this exact page's category tabs/breadcrumb links) -- fetches
// /_next/data/<oldBuildId>/... for the next page's props. Once Vercel has cut over to
// a newer deployment, that old buildId's data route no longer exists and Vercel's edge
// returns its HTML 404 page (starts with "<!DOCTYPE html>") instead of JSON. Next's
// router feeds that body straight into JSON.parse, throwing
// "SyntaxError: Unexpected token '<'". Confirmed via Sentry FINDASALE-NEXTJS-10
// (finda.sale/city/davenport-ia/flea-markets, 2026-08-10T20:02:23Z, mechanism:
// auto.browser.global_handlers.onerror, stacktrace only a minified Next.js router
// chunk -- no app-code frame, "Users Impacted: 0" / 3 occurrences at one timestamp).
// Live-verified (2026-08-11) the by-city API, the Option-B middleware rewrite, and the
// current deployment's own data route all resolve correctly for this exact
// citySlug/category -- ruling out an application/backend-level cause. This is the same
// class of gap as the service-worker-registration unhandled-rejection fix above
// (Sentry FINDASALE-NEXTJS-1): Next.js self-heals a stale *asset chunk* load failure
// (ChunkLoadError) across a redeploy, but does not self-heal a stale *data*
// (_next/data JSON) fetch. This component covers that gap by forcing one full reload,
// which always re-fetches the current build's HTML/buildId fresh.
function StaleDeploymentRecovery() {
  const router = useRouter();

  useEffect(() => {
    if (typeof window === 'undefined') return;

    // Guard against a reload loop if the reloaded page throws the same class of
    // error again (e.g. a genuinely broken deployment, not just a stale buildId) --
    // only auto-reload once per minute per browser tab.
    const RELOAD_GUARD_KEY = 'fsa_stale_build_reload_at';
    let hasAttemptedInMemory = false;

    const isStaleDeploySignature = (message: unknown): boolean => {
      if (typeof message !== 'string') return false;
      return (
        message.includes("Unexpected token '<'") ||
        message.includes('is not valid JSON') ||
        message.includes('ChunkLoadError') ||
        /Loading (CSS )?chunk [\w-]+ failed/i.test(message)
      );
    };

    const attemptRecovery = (message: unknown) => {
      if (!isStaleDeploySignature(message)) return;
      try {
        const last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || '0');
        if (Date.now() - last < 60_000) return; // already tried within the last minute
        sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
      } catch {
        // sessionStorage unavailable (e.g. strict private-browsing quota) -- fall back
        // to the in-memory guard below so a real reload loop still can't happen.
        if (hasAttemptedInMemory) return;
        hasAttemptedInMemory = true;
      }
      window.location.reload();
    };

    const handleWindowError = (event: ErrorEvent) => {
      attemptRecovery(event.message || event.error?.message);
    };
    const handleRejection = (event: PromiseRejectionEvent) => {
      const reason: any = event.reason;
      attemptRecovery(reason?.message ?? String(reason));
    };
    const handleRouteChangeError = (err: unknown) => {
      attemptRecovery((err as Error)?.message);
    };

    window.addEventListener('error', handleWindowError);
    window.addEventListener('unhandledrejection', handleRejection);
    router.events.on('routeChangeError', handleRouteChangeError);

    return () => {
      window.removeEventListener('error', handleWindowError);
      window.removeEventListener('unhandledrejection', handleRejection);
      router.events.off('routeChangeError', handleRouteChangeError);
    };
  }, [router.events]);

  return null;
}

function ServiceWorkerUpdateNotifier() {
  const { showToast } = useToast();

  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;

    // Only a page that already had a controller can be "updated". On first install the new worker
    // claims the page (skipWaiting + clientsClaim) and fires controllerchange with nothing to update.
    const hadController = !!navigator.serviceWorker.controller;
    let notified = false;

    const handleControllerChange = () => {
      if (!shouldShowSwUpdateToast({ hadController, alreadyNotified: notified })) return;
      notified = true;
      // A new SW has taken control of an already-controlled page: prompt user to reload
      showToast('A new version is available. Reload to update.', 'info');
    };

    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);

    // next-pwa auto-registration is disabled (register: false in next.config.js).
    // We register manually here so the promise always has a .catch(), preventing
    // unhandled rejections on 404 pages (Sentry FINDASALE-NEXTJS-1, 47 events).
    if (process.env.NODE_ENV === 'production') {
      navigator.serviceWorker.register('/sw.js').catch((err) => {
        // Registration failure is non-fatal: the app works without a service worker.
        console.warn('[SW] registration failed (non-critical):', err);
      });
    }

    return () => {
      navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
    };
  }, [showToast]);

  return null;
}

// Phase 31: Bridge NextAuth OAuth session → our JWT AuthContext.
function OAuthBridge() {
  const { data: session, status } = useSession();
  const { login } = useAuth();
  const router = useRouter();
  const [exchanging, setExchanging] = useState(false);
  const { showToast } = useToast();
  const heldForLinking = useRef(false);

  useEffect(() => {
    const oauthProfile = (session as any)?.oauthProfile;
    // A settings page asked for this profile to LINK Google (components/LinkGoogleAccount.tsx), not to sign in with it.
    if (status === 'unauthenticated') heldForLinking.current = false;
    if (oauthProfile && isLinkingGoogle(window.location)) heldForLinking.current = true;
    if (heldForLinking.current) return;
    // P1 Security Fix: Removed `!user` guard: previously, an existing JWT session for
    // account A would prevent the OAuth exchange for account B from firing, leaving the
    // user silently stuck on account A's session after completing Google OAuth as account B.
    // The exchange must always run when there is a pending oauthProfile, regardless of
    // whether a prior session is active. The backend sets new cookies that overwrite the
    // existing accessToken/refreshToken, and login() replaces the React auth context.
    if (status === 'authenticated' && oauthProfile && !exchanging) {
      setExchanging(true);
      // POST directly from browser → Next.js proxy (beforeFiles) → Railway
      // This ensures Railway's Set-Cookie headers reach the BROWSER, not Vercel
      // Note: Raw fetch intentionally used here (not api axios instance).
      // The CSRF middleware skips /auth/oauth: see packages/backend/src/middleware/csrf.ts.
      // If the CSRF skip list is ever changed, this call must be updated to include x-csrf-token.
      fetch('/api/auth/oauth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(oauthProfile),
        credentials: 'include', // Include cookies in request AND store response cookies
      })
        .then(async res => {
          const data = await res.json().catch(() => ({}));
          return { ok: res.ok, status: res.status, data };
        })
        .then(async ({ ok, status, data }) => {
          // Roadmap #422 (Option B): Backend now refuses to silently link a Google
          // identity to an existing email account. Redirect to login with a clear
          // message so the user can sign in with their password, then link from
          // account settings.
          if (status === 409 && data?.code === 'OAUTH_LINK_REQUIRED') {
            signOut({ redirect: false }).finally(() => {
              router.replace(
                `/login?message=${encodeURIComponent(
                  data.message ||
                    'This email is already registered. Please log in first, then link Google from your account settings.'
                )}`
              );
            });
            return;
          }
          // Rate limit or server error: redirect to login with explanation instead of silently landing unlogged
          if (status === 429 || (!ok && !data?.token)) {
            const msg = status === 429
              ? 'Too many login attempts. Please try again in 15 minutes.'
              : 'Sign-in failed. Please try again.';
            signOut({ redirect: false }).finally(() => {
              router.replace(`/login?message=${encodeURIComponent(msg)}`);
            });
            return;
          }
          if (ok && data?.token) {
            login(data.token);
            // Feature #443: 1-click OAuth claim: attempt claim before redirect
            const claimOrganizerId = typeof window !== 'undefined'
              ? sessionStorage.getItem('claimOrganizerId')
              : null;
            if (claimOrganizerId) {
              sessionStorage.removeItem('claimOrganizerId');
              // BUG FIX (2026-07-20): this previously only caught network-level throws:
              // fetch() does NOT reject on a non-2xx response (e.g. 409 ALREADY_ORGANIZER /
              // ALREADY_CLAIMED), so a failed claim fell straight through to the unconditional
              // "?claimed=true" redirect below with no error ever surfaced. This is the most
              // likely real-world path for the claim flow (fires on every OAuth login with a
              // pending claim, regardless of which page NextAuth returns to), so this was
              // almost certainly the dominant silent-failure site.
              let claim: ClaimOutcome = 'FAILED';
              try {
                // BUG FIX (2026-11-26): /api/auth/oauth just set the session cookies, so the backend's
                // CSRF check no longer accepts Bearer alone and 403'd every OAuth claim. Send the
                // double-submit header too (lib/csrfHeader.ts).
                const claimRes = await fetch(`/api/organizers/${claimOrganizerId}/claim-oauth`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${data.token}`, ...csrfHeaders() },
                  credentials: 'include',
                });
                const claimData = await claimRes.json().catch(() => ({}));
                claim = classifyClaim(claimRes.status, claimData);
                if (!claimRes.ok) console.error('[claim-oauth] failed:', claimRes.status, claimData);
              } catch (e) {
                console.error('[claim-oauth] failed:', e);
              }
              await signOut({ redirect: false }).catch(err =>
                console.error('[OAuthBridge] signOut failed after claim:', err)
              );
              if (claim === 'CLAIMED') {
                router.replace('/organizer/dashboard?claimed=true');
                return;
              }
              if (claim === 'VERIFY_EMAIL' && data.user?.email) rememberClaim(claimOrganizerId, data.user.email);
              showToast(CLAIM_COPY[claim].message, CLAIM_COPY[claim].tone);
              // A claim under review does not make them an organizer yet, so send them where their account belongs.
              let organizerAccount = false;
              try {
                const claims = JSON.parse(atob(data.token.split('.')[1]));
                organizerAccount = claims.roles?.includes('ORGANIZER') || claims.role === 'ORGANIZER';
              } catch { /* token decode failed: treat as a shopper */ }
              router.replace(organizerAccount ? '/organizer/dashboard' : '/');
              return;
            }
            // Redirect to role-based dashboard after OAuth login
            await signOut({ redirect: false }).catch(err =>
              console.error('[OAuthBridge] signOut failed:', err)
            );
            try {
              const payload = JSON.parse(atob(data.token.split('.')[1]));
              const isOrganizer = payload.roles?.includes('ORGANIZER') || payload.role === 'ORGANIZER';
              const destination = data.returnTo || (isOrganizer ? '/organizer/dashboard' : '/');
              router.replace(destination);
            } catch (_e) {
              // Token decode failed: stay on current page
            }
            return;
          }
          // Sign out of NextAuth session (no longer needed)
          signOut({ redirect: false });
        })
        .catch(err => {
          console.error('[OAuthBridge] Browser exchange failed:', err);
          setExchanging(false);
        });
    }
  }, [session, status, exchanging, login, router]);

  return null;
}

/**
 * Phase 27: Show 3-step onboarding modal to new shoppers on first login.
 * Organizers and admins are excluded. Completion stored in localStorage.
 * CRITICAL: Only show on first shopper page (homepage, trending), not on
 * secondary pages like /shopper/wishlist, /shopper/messages, /inspiration.
 */
function OnboardingShower() {
  const { user } = useAuth();
  const router = useRouter();
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (!user || user.roles?.includes('ORGANIZER') || user.roles?.includes('ADMIN')) return;
    if (typeof window === 'undefined') return;

    // Only show on first-time shopper pages (homepage, trending)
    // Do NOT show on secondary pages like /favorites, /messages, /inspiration
    const shopperFirstPages = ['/', '/trending'];
    const isFirstPage = shopperFirstPages.some(p => router.pathname === p);
    if (!isFirstPage) return;

    const done = localStorage.getItem('findasale_onboarded');
    if (!done) setShow(true);
  }, [user, router.pathname]);

  const handleComplete = () => {
    if (typeof window !== 'undefined') {
      localStorage.setItem('findasale_onboarded', '1');
    }
    setShow(false);
  };

  if (!show) return null;
  return <OnboardingModal onComplete={handleComplete} />;
}

/**
 * Feature #20: Monitor server degradation and update global state
 */
function DegradationMonitor() {
  useDegradationMode(); // Polls every 3min when authenticated (2026-07-06: was 60s)
  return null;
}

/**
 * Bug #6: Listen for 429 rate limit events from api.ts interceptor
 * and display user-visible toast notification
 */
function RateLimitListener() {
  const { showToast } = useToast();

  useEffect(() => {
    const handleRateLimit = (event: Event) => {
      const customEvent = event as CustomEvent;
      const { message } = customEvent.detail;
      showToast(message, 'warning');
    };

    window.addEventListener('rateLimit429', handleRateLimit);
    return () => window.removeEventListener('rateLimit429', handleRateLimit);
  }, [showToast]);

  return null;
}

/**
 * Auth notices raised by the api.ts interceptor (2026-09-30): a temporary session-refresh problem (the user is NOT
 * logged out) and a suspended account.
 */
function AuthNoticeListener() {
  const { showToast } = useToast();

  useEffect(() => {
    const onTemporary = (event: Event) => {
      showToast((event as CustomEvent).detail?.message || 'We could not refresh your session just now. Please try again in a moment.', 'warning');
    };
    const onSuspended = (event: Event) => {
      showToast((event as CustomEvent).detail?.message || 'Your account is suspended. Contact support@finda.sale.', 'error');
    };
    window.addEventListener('authTemporaryError', onTemporary);
    window.addEventListener('accountSuspended', onSuspended);
    return () => {
      window.removeEventListener('authTemporaryError', onTemporary);
      window.removeEventListener('accountSuspended', onSuspended);
    };
  }, [showToast]);

  return null;
}

/**
 * #18: Capture and record UTM parameters on page load
 * Fires a silent pixel call to record social link clicks
 *
 * Uses window.location.search (not router.query) because Vercel's edge routing
 * produces a redirectCount=3 chain that strips query params before router.isReady
 * fires. Reading window.location.search on initial mount captures the original URL
 * before any client-side redirect normalises it away.
 * (Fixes #462/#463/#464: outreach attribution silently broken on Vercel.)
 */
function UTMCapture() {
  // #462/#463/#464: Three-source UTM capture:
  //
  // Root cause confirmed S836: Chrome incognito strips utm_* params at browser level
  // before the request is sent. Server-side fixes cannot intercept them.
  //
  // Fix: Outreach email links now use fsa_* param names (fsa_src, fsa_med, fsa_cmp,
  // fsa_cnt) which Chrome does not recognise as tracking params and does not strip.
  //
  // Source 1 (primary): fsa_* params in window.location.search (Chrome-safe, email links)
  // Source 2 (legacy): utm_* params in window.location.search (social shares, direct links)
  // Source 3 (fallback): fsa_utm_pending cookie set by middleware.ts (survives redirects)
  //
  // All sources normalise to utm_* names before storing in sessionStorage.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const urlParams = new URLSearchParams(window.location.search);
    const saleId = urlParams.get('saleId') ?? undefined;

    // --- Source 1: fsa_* params (Chrome-safe: email outreach links) ---
    let utm_source: string | undefined = urlParams.get('fsa_src') ?? undefined;
    let utm_medium: string | undefined = urlParams.get('fsa_med') ?? undefined;
    let utm_campaign: string | undefined = urlParams.get('fsa_cmp') ?? undefined;
    let utm_content: string | undefined = urlParams.get('fsa_cnt') ?? undefined;
    let ref: string | undefined = urlParams.get('ref') ?? undefined;

    // --- Source 2: utm_* params (social shares / non-incognito direct links) ---
    if (!utm_source && !utm_medium && !utm_campaign && !utm_content) {
      utm_source = urlParams.get('utm_source') ?? undefined;
      utm_medium = urlParams.get('utm_medium') ?? undefined;
      utm_campaign = urlParams.get('utm_campaign') ?? undefined;
      utm_content = urlParams.get('utm_content') ?? undefined;
      if (!ref) ref = urlParams.get('ref') ?? undefined;
    }

    // --- Source 3: Cookie fallback (middleware.ts sets this before any redirect fires) ---
    if (!utm_source && !utm_medium && !utm_campaign && !utm_content) {
      try {
        const cookieMatch = document.cookie
          .split('; ')
          .find(row => row.startsWith('fsa_utm_pending='));
        if (cookieMatch) {
          const raw = decodeURIComponent(cookieMatch.split('=').slice(1).join('='));
          const parsed = JSON.parse(raw);
          utm_source = parsed.utm_source;
          utm_medium = parsed.utm_medium;
          utm_campaign = parsed.utm_campaign;
          utm_content = parsed.utm_content;
          ref = parsed.ref;
          document.cookie = 'fsa_utm_pending=; path=/; max-age=0; SameSite=Lax';
        }
      } catch {
        // Non-fatal
      }
    }

    if (!utm_source && !utm_medium && !utm_campaign && !utm_content) return;

    try {
      sessionStorage.setItem('fsa_utm', JSON.stringify({
        utm_source,
        utm_medium,
        utm_campaign,
        utm_content,
        ref,
        captured_at: new Date().toISOString(),
      }));
    } catch {}

    // Fire pixel only when saleId present (existing behaviour)
    if (!saleId) return;
    const pixelParams = new URLSearchParams();
    pixelParams.append('saleId', saleId);
    if (utm_source) pixelParams.append('utm_source', utm_source);
    if (utm_medium) pixelParams.append('utm_medium', utm_medium);
    if (utm_campaign) pixelParams.append('utm_campaign', utm_campaign);
    if (utm_content) pixelParams.append('utm_content', utm_content);
    fetch(`/api/link-clicks/record?${pixelParams}`, { method: 'GET' }).catch(() => {});
  }, []);

  return null;
}

function MyApp({ Component, pageProps: { session, ...pageProps } }: AppProps) {
  const router = useRouter();
  const [queryClient] = useState(
    () =>
      new QueryClient({
        mutationCache: new MutationCache({
          onError: (error) => {
            // Errors are handled by individual mutation onError callbacks.
            // This global handler prevents unhandled promise rejections from mutateAsync() callers.
            console.error('[MutationCache] unhandled mutation error:', error);
          },
        }),
        defaultOptions: {
          queries: {
            staleTime: 60 * 1000,
            gcTime: 5 * 60 * 1000, // Garbage collect after 5 min to prevent quota exceeded on mobile
            retry: retryOnce,
          },
        },
      })
  );

  // Another person, or nobody, from here on: nothing the last one loaded may stay. The effect runs once every page below
  // has been drawn for the new person, because this state and `user` change together.
  const [forgottenAt, setForgottenAt] = useState(0);
  const handlePersonChange = useCallback(() => {
    forgetAnswers(queryClient);
    setForgottenAt(Date.now());
  }, [queryClient]);
  useEffect(() => {
    if (forgottenAt) void askAgain(queryClient, forgottenAt);
  }, [queryClient, forgottenAt]);
  const handleSessionRenewed = useCallback(() => lookAgainAsMember(queryClient), [queryClient]);

  // Support per-page layouts via getLayout function
  const getLayout = (Component as any).getLayout || ((page: React.ReactNode) => <Layout>{page}</Layout>);

  // Canonical URL: strip query params, always point to finda.sale (non-www).
  // SEO2: On the statically-generated homepage, router.asPath resolves to the
  // file-system route name "/index" during static generation, which baked
  // https://finda.sale/index into the homepage HTML and conflicted with the
  // page-level canonical (https://finda.sale). Normalise "/index" and "/" so the
  // root always emits the bare origin with no trailing slash. The shared
  // key="canonical" lets Next.js Head collapse this global tag and any page-level
  // canonical into a SINGLE element (the page-level one, rendered later, wins),
  // eliminating duplicate canonical tags site-wide.
  const rawPath = router.asPath.split('?')[0].split('#')[0];
  const normalizedPath = rawPath === '/index' || rawPath === '/' ? '' : rawPath;
  const canonicalUrl = `https://finda.sale${normalizedPath}`;

  return (
    <SessionProvider session={session} basePath="/api/auth">
      <Head>
        <link rel="canonical" href={canonicalUrl} key="canonical" />
        {/* Defaults a page may replace. They live here and not in _document because next/head never removes a
            _document tag. How next/head removes a double: metas with a `name` (description, twitter:*) match on that
            name, but metas with a `property` (og:*) match ONLY on `key`. So the og: defaults below are keyed, and
            every page that sets its own og:type or og:site_name must use the same key or both tags are sent.
            Leave `name` metas unkeyed everywhere: a keyed one no longer matches by name. */}
        <meta
          name="description"
          content="FindA.Sale. Discover yard sales, garage sales, auctions, flea markets, and more near you. Browse items, favorite sales, and buy online."
        />
        <meta property="og:type" content="website" key="og:type" />
        <meta property="og:site_name" content="FindA.Sale" key="og:site_name" />
        <meta name="twitter:card" content="summary_large_image" />
      </Head>
      <ToastProvider>
        <AuthProvider onPersonChange={handlePersonChange} onSessionRenewed={handleSessionRenewed}>
          <DegradationProvider>
            <LowBandwidthProvider>
              <QueryClientProvider client={queryClient}>
              <OfflineSyncProvider>
              <ThemeInitializer />
              <CartProvider>
              <FeedbackProvider>
              {/* ADR-114 hold-load remount fix (2026-08-31): was keyed on router.asPath
                  (path + query string). Any router.replace() that changes only the query
                  string (e.g. pos.tsx clearing ?holdReservationIds= after loading a hold
                  into the cart) changed this key, which forces React to fully UNMOUNT and
                  REMOUNT the page component underneath -- wiping cart/loadedHold/paymentMode
                  state that had just been set synchronously moments earlier. ToastProvider
                  sits above this boundary so the success toast still fired, masking the
                  reset. Reuse `rawPath` (already computed above, strips query/hash) so the
                  boundary still remounts on a real page-to-page or dynamic-segment change
                  (error-state reset -- the original intent) but no longer remounts on a
                  same-page query-string-only change. */}
              <ErrorBoundary key={rawPath}>
                {getLayout(<Component {...pageProps} />)}
              </ErrorBoundary>
              <FeedbackSurvey />
              </FeedbackProvider>
              </CartProvider>
              {/* PWA helpers */}
              <ServiceWorkerUpdateNotifier />
              <StaleDeploymentRecovery />
              <PushSubscriber />
              <InstallPrompt />
              <NudgeBar />
              {/* Bug #6: Rate limit toast listener */}
              <RateLimitListener />
              <AuthNoticeListener />
              {/* Feature #20: Proactive Degradation Mode */}
              <DegradationMonitor />
              <DegradationBanner />
              {/* Feature #22: Low-Bandwidth Mode */}
              <LowBandwidthMonitor />
              <LowBandwidthBanner />
              {/* 2026-09-25: persistent "Log in as" indicator + exit button, exit-impersonation-adr */}
              <ImpersonationBanner />
              {/* #18: UTM capture for social link clicks */}
              <UTMCapture />
              {/* Feature #21: Sentry user context sync */}
              <SentryUserContextSync />
              {/* Phase 31: OAuth → JWT bridge */}
              <OAuthBridge />
              {/* Phase 27: First-time shopper onboarding */}
              <OnboardingShower />
              {/* POS: Global fullscreen payment request alert for shoppers */}
              <PosPaymentRequestAlert />
              {/* Explorer's Guild: Rank-up celebration modal */}
              <RankUpManager />
              {/* Sale Passport: stamp and milestone unlock toasts */}
              <PassportUnlockManager />
              {/* Cookie Consent Banner */}
              <CookieConsentBanner />
              {/* GA4: consent-gated, env-var-controlled */}
              <GoogleAnalytics />
              {/* Vercel Speed Insights: <Analytics/> removed, Web Analytics isn't a paid feature here.
                  Confirmed 2026-09-06 (Ops & Cost Guard cost-reduction pass): Speed Insights Plus Events
                  IS billed ($3.25 of the ~$21/cycle Vercel infra cost, cycle-to-date) -- resolves the
                  "not confirmed unpaid" uncertainty this comment used to carry. sampleRate halves the
                  billed event volume; beforeSend drops /admin/* entirely since only Patrick visits those
                  pages and their load performance has zero bearing on real shopper/organizer experience. */}
              <SpeedInsights
                sampleRate={0.5}
                beforeSend={(data) => (data.url.includes('/admin') ? null : data)}
              />
              </OfflineSyncProvider>
              </QueryClientProvider>
            </LowBandwidthProvider>
          </DegradationProvider>
        </AuthProvider>
      </ToastProvider>
    </SessionProvider>
  );
}

export default MyApp;
