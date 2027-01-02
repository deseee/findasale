import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import api, {
  SESSION_ENDED_EVENT,
  SESSION_MARKER_KEY,
  setSessionMarker,
  clearSessionMarker,
  hasSessionMarker,
  refreshSession,
} from '../lib/api';
import { isSigningOut, setSigningOut } from '../lib/loginArrival';
import { REGISTER_PATH, clearSignedInStorage, isOfflineFailure, readRegisterSession } from '../lib/signedInStorage';
import { TransientRefreshError, classifyRefreshError } from '../lib/authRefresh';
import { onOtherTabSignOut } from '../lib/otherTabSignOut';

/**
 * S-TIER-RECONCILE: SINGLE SOURCE OF TRUTH for the organizer subscription tier.
 *
 * The tier signal arrives under two different field names depending on the source:
 *   - GET /auth/me  -> `organizerTier`      (API shape, read from Organizer.subscriptionTier)
 *   - decoded JWT   -> `subscriptionTier`   (token claim shape)
 *
 * Previously each call site read only ONE of those names and fell back to
 * `|| 'SIMPLE'`. That silently downgraded a PAYING organizer to the free tier
 * whenever the expected field was missing (e.g. tokens minted by
 * POST /users/me/organizer-setup and POST /auth/refresh carry no
 * `subscriptionTier` claim at all), which hides every PRO/TEAMS feature and
 * shows "Upgrade to PRO" to a customer who is already billed for TEAMS.
 *
 * This resolver accepts either name and returns `undefined` — NOT 'SIMPLE' —
 * when neither is present, so "tier unknown" stays distinguishable from
 * "tier really is SIMPLE". Consumers (useOrganizerTier) keep paid features
 * closed on unknown, but must not render downgrade/upgrade copy.
 * The backend remains authoritative: requireTier reads Organizer.subscriptionTier
 * straight from the database and is unaffected by this value.
 */
export function resolveOrganizerTier(
  source: any,
  origin: 'auth/me' | 'jwt'
): string | undefined {
  const tier = source?.organizerTier ?? source?.subscriptionTier;
  if (tier === undefined || tier === null || tier === '') {
    // Loud, not silent: a missing tier is a data/contract problem, never a downgrade.
    console.error(
      `[AuthContext] Organizer tier missing from ${origin} payload. Treating tier as UNKNOWN (not SIMPLE). ` +
        'Paid features stay gated but no upgrade prompt will be shown.'
    );
    return undefined;
  }
  return tier as string;
}

interface User {
  id: string;
  email: string;
  name: string;
  firstName?: string;
  businessName?: string;
  role: string;
  roles?: string[]; // Feature #72 Phase 2: Array of roles
  points: number;
  guildXp?: number; // Phase 2a: Explorer's Guild XP
  // explorerRank removed: fetch fresh from /api/xp/profile instead of caching stale rank in JWT
  referralCode?: string;
  categoryInterests?: string[];
  streakPoints?: number;
  huntPassActive?: boolean;
  huntPassExpiry?: string;
  hasHuntPass?: boolean; // paid, trial, or included with Grandmaster rank
  huntPassSource?: 'rank' | 'paid' | null;
  organizerTier?: string;
  subscriptionStatus?: string | null;
  subscriptionLapsed?: boolean; // Feature #75: Whether subscription is currently lapsed (past_due)
  notificationPrefs?: Record<string, boolean>;
  onboardingComplete?: boolean;
  teamsOnboardingComplete?: boolean;
  createdAt?: string;
  verificationStatus?: string;
  profileSlug?: string | null;
  purchasesVisible?: boolean;
  emailVerified?: boolean; // S512: email verification gate
  // Exit-impersonation (2026-09-25, exit-impersonation-adr): present only while an admin
  // is impersonating this session. Sourced from the JWT's impersonatedBy claim, forwarded
  // by middleware/auth.ts onto req.user so it survives both the initial "Log in as" and a
  // page refresh mid-impersonation (via GET /auth/me).
  impersonatedBy?: string | null;
  impersonatingAdminEmail?: string | null;
  impersonatingAdminName?: string | null;
}

interface AuthContextType {
  user: User | null;
  login: (token: string) => void;
  logout: () => void;
  updateUser: (updates: Partial<User>) => void;
  isLoading: boolean;
  onRankUp?: (newRank: string) => void;
  exitImpersonation: () => Promise<void>; // 2026-09-25, exit-impersonation-adr
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

interface AuthProviderProps {
  children: React.ReactNode;
  /** Someone else is signed in from here on, or nobody. Called just before `user` changes. */
  onPersonChange?: () => void;
  /** The page opened with a lapsed sign-in that has just been renewed, so it may have loaded as a visitor so far. */
  onSessionRenewed?: () => void;
}

export const AuthProvider: React.FC<AuthProviderProps> = ({ children, onPersonChange, onSessionRenewed }) => {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [onRankUp, setOnRankUp] = useState<((newRank: string) => void) | undefined>(undefined);
  const personId = useRef<string | null>(null); // whose answers this tab holds
  const signedInAt = useRef(0);
  const change = useRef(0); // counts sign-ins and sign-outs in this tab
  const notify = useRef({ onPersonChange, onSessionRenewed });
  notify.current = { onPersonChange, onSessionRenewed };

  // The server closed the session. `user` stays: lib/api.ts is already sending this tab to the page that explains it.
  useEffect(() => {
    const onEnded = () => {
      personId.current = null;
      notify.current.onPersonChange?.();
    };
    window.addEventListener(SESSION_ENDED_EVENT, onEnded);
    return () => window.removeEventListener(SESSION_ENDED_EVENT, onEnded);
  }, []);

  useEffect(() => {
    const hydrateFromMeResponse = (user: any) => {
      // EPN review fix: session confirmed valid — set marker so the api.ts 401
      // interceptor knows this browser has a real session (covers cleared storage).
      setSessionMarker();
      personId.current = user.id;
      signedInAt.current = Date.now();
      setUser({
        id: user.id,
        email: user.email,
        name: user.name,
        firstName: user.firstName || '',
        businessName: user.businessName || '',
        role: user.role,
        roles: user.roles || [user.role],
        points: user.points || 0,
        guildXp: user.guildXp || 0,
        referralCode: user.referralCode || '',
        huntPassActive: user.huntPassActive,
        huntPassExpiry: user.huntPassExpiry,
        hasHuntPass: user.hasHuntPass,
        huntPassSource: user.huntPassSource,
        organizerTier: resolveOrganizerTier(user, 'auth/me'),
        subscriptionStatus: user.subscriptionStatus ?? null,
        subscriptionLapsed: user.subscriptionLapsed ?? false,
        onboardingComplete: user.onboardingComplete ?? false,
        teamsOnboardingComplete: user.teamsOnboardingComplete ?? false,
        createdAt: user.createdAt,
        emailVerified: user.emailVerified ?? true,
        impersonatedBy: user.impersonatedBy ?? null,
        impersonatingAdminEmail: user.impersonatingAdminEmail ?? null,
        impersonatingAdminName: user.impersonatingAdminName ?? null,
      });
    };

    const initAuth = async () => {
      // P0 Security Fix: Restore session from httpOnly cookie on mount
      try {
        const meResponse = await api.get('/auth/me');
        if (meResponse.data?.user) {
          // Not when a sign-out came while this answer was on its way
          if (!isSigningOut()) hydrateFromMeResponse(meResponse.data.user);
          setIsLoading(false);
          return;
        }
      } catch (err: any) {
        if (err.response?.status === 429) {
          // CRIT-1 fix: Rate limiter fired on /auth/me (e.g. after failed login/register attempts
          // from the same IP). A 429 does NOT mean the user is logged out — it means the backend
          // is temporarily throttling. Keep isLoading=false and leave user as null (not logged in
          // from React's perspective), but do NOT redirect or clear cookies. The user can refresh
          // manually or navigate again once the window expires.
          console.warn('[AuthContext] /auth/me rate-limited (429). Treating as temporarily unavailable, not logged-out.');
          setIsLoading(false);
          return;
        }
        if (err.response?.status === 401) {
          // S708 sign-off fix: access token may have expired while refresh token is still valid.
          // Try POST /auth/refresh once — if successful, retry /auth/me. Only treat as logged-out
          // if the refresh itself fails. Without this, any tab idle longer than the access-token
          // TTL appears signed out even though the user has a valid 30-day refresh cookie.
          try {
            await refreshSession();
            const retryMe = await api.get('/auth/me');
            if (retryMe.data?.user) {
              if (!isSigningOut()) hydrateFromMeResponse(retryMe.data.user);
              notify.current.onSessionRenewed?.();
              setIsLoading(false);
              return;
            }
          } catch (refreshError) {
            // Refresh failed. Unless it was only a transient server/network problem, the user is genuinely logged out:
            // clear the session marker so the api.ts 401 interceptor treats this browser as anonymous (no redirect
            // from public pages). Fall through to setIsLoading(false).
            const transient = refreshError instanceof TransientRefreshError || classifyRefreshError(refreshError as any) === 'TRANSIENT';
            if (!transient) clearSessionMarker();
          }
          setIsLoading(false);
          return;
        }
        // The register reloaded with no connection: carry on as the person who was using it in this tab, so cash
        // sales can still be queued. Every server call is still checked against their real session.
        if (isOfflineFailure(err) && hasSessionMarker() && window.location.pathname === REGISTER_PATH) {
          const saved = readRegisterSession();
          if (saved) {
            setUser({ ...saved.user, email: '', points: 0 });
            setIsLoading(false);
            return;
          }
        }
        console.error('[AuthContext] Session restore failed:', err?.message);
      }

      setIsLoading(false);
    };

    initAuth();

    // Another tab logged out: this one shows nobody either, and a member page then leads to sign-in.
    const leaveSession = () => {
      change.current += 1;
      setSigningOut(true); // as in logout(): the page being left sends its visitor to /login
      void clearSignedInStorage();
      personId.current = null;
      notify.current.onPersonChange?.();
      setUser(null);
    };
    const askWhoItIs = async () => {
      const asked = change.current;
      try {
        const me = (await api.get('/auth/me')).data?.user;
        if (change.current !== asked) return;
        if (!me) return leaveSession();
        if (me.id !== personId.current) notify.current.onPersonChange?.();
        setSigningOut(false); // someone is signed in here again
        hydrateFromMeResponse(me);
      } catch (err: any) {
        if (change.current !== asked) return;
        // Any other failure says nothing about the session. Without a marker it is over all the same.
        if (err?.response?.status === 401 || !hasSessionMarker()) leaveSession();
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SESSION_MARKER_KEY || event.newValue !== null) return;
      const tab = { markerIsBack: hasSessionMarker(), signedInAt: signedInAt.current, now: Date.now() };
      if (onOtherTabSignOut(tab) === 'leave') leaveSession();
      else void askWhoItIs();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const login = useCallback((token: string) => {
    change.current += 1;
    setSigningOut(false);
    // Note: Token is now stored in httpOnly cookie by backend /login endpoint
    // No longer storing in localStorage for security
    // Decode token to get user info for immediate context update
    try {
      const payload = JSON.parse(atob(token.split('.')[1]));
      setSessionMarker(); // EPN review fix: user just logged in on this browser
      // Not for a new token of the same person (they became an organizer)
      if (payload.id !== personId.current) notify.current.onPersonChange?.();
      personId.current = payload.id;
      signedInAt.current = Date.now();
      setUser({
        id: payload.id,
        email: payload.email,
        name: payload.name,
        firstName: payload.firstName || '',
        businessName: payload.businessName || '',
        role: payload.role,
        roles: payload.roles || [payload.role],
        points: payload.points || 0,
        guildXp: payload.guildXp || 0,
        referralCode: payload.referralCode || '',
        huntPassActive: payload.huntPassActive,
        huntPassExpiry: payload.huntPassExpiry,
        hasHuntPass: payload.hasHuntPass,
        huntPassSource: payload.huntPassSource,
        organizerTier: resolveOrganizerTier(payload, 'jwt'),
        subscriptionStatus: payload.subscriptionStatus ?? null,
        subscriptionLapsed: payload.subscriptionLapsed ?? false,
        onboardingComplete: payload.onboardingComplete ?? false,
        teamsOnboardingComplete: payload.teamsOnboardingComplete ?? false,
        createdAt: payload.createdAt,
        emailVerified: payload.emailVerified ?? true,
        impersonatedBy: payload.impersonatedBy ?? null,
        impersonatingAdminEmail: payload.impersonatingAdminEmail ?? null,
        impersonatingAdminName: payload.impersonatingAdminName ?? null,
      });
    } catch (e) {
      console.error('Failed to decode token', e);
    }
  }, []);

  const logout = useCallback(async () => {
    change.current += 1;
    setSigningOut(true); // until the next login(): see lib/loginArrival.ts
    // P0 Security Fix: Call logout endpoint to clear httpOnly cookies
    try {
      await api.post('/auth/logout');
    } catch (err) {
      console.warn('Logout request failed:', err);
      // Continue with client-side cleanup even if request fails
    }

    localStorage.removeItem('fas_shopper_cart');
    clearSessionMarker(); // EPN review fix: no session on this browser anymore
    void clearSignedInStorage();
    personId.current = null;
    notify.current.onPersonChange?.();
    setUser(null);
  }, []);

  const updateUser = useCallback((updates: Partial<User>) => {
    setUser(prev => prev ? { ...prev, ...updates } : null);
  }, []);

  // 2026-09-25 (exit-impersonation-adr): restores the admin's own full session
  // (accessToken + refreshToken) after "Log in as". POST /auth/exit-impersonation
  // returns the same { user, token } shape login() already expects, so this is just
  // "call the endpoint, then feed its token into the existing login()" -- no separate
  // session-restoration code path needed.
  const exitImpersonation = useCallback(async () => {
    try {
      const response = await api.post('/auth/exit-impersonation');
      if (response.data?.token) {
        login(response.data.token);
      }
    } catch (err) {
      console.error('[AuthContext] exitImpersonation failed:', err);
      // No valid session to fall back to (e.g. admin account gone mid-impersonation) --
      // send to /login rather than leaving the user stuck on a 15-minute-to-live token.
      window.location.href = '/login';
    }
  }, [login]);

  return (
    <AuthContext.Provider value={{ user, login, logout, updateUser, isLoading, onRankUp, exitImpersonation }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
