/**
 * Where /login sends a visitor who arrives already signed in.
 *
 * Kept free of React and the router so the rules can be unit tested (lib/__tests__/loginArrival.test.ts).
 */
import { safeReturnTo } from './safeUrl';

export interface ArrivalUser {
  role?: string | null;
  roles?: string[] | null;
}

export interface ArrivalQuery {
  inviteToken?: string | string[];
  redirect?: string | string[];
  message?: string | string[];
}

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? '';

const hasRole = (user: ArrivalUser, role: string): boolean => user.role === role || !!user.roles?.includes(role);

/** Matches "/organizer" and "/organizer/..." but not the public "/organizers/...". */
const isUnder = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);

/**
 * The pages under /organizer that open for any signed-in account: people who work a team's register or booths keep the
 * plain shopper role, and the page (or the server behind it) checks their access. Every other page there sends them back
 * to /login. /organizer/members is left out on purpose: it sends back anyone who is in no workspace, which can't be
 * known here. Compare with the page's own guard before adding one.
 */
const OPEN_ORGANIZER_PAGES: RegExp[] = [
  /^\/organizer\/pos$/,
  /^\/organizer\/workspace$/,
  /^\/organizer\/markdown-retag$/,
  /^\/organizer\/bulk-lots\/[^/]+\/holds$/,
  /^\/organizer\/hubs\/[^/]+\/(cart|cashiers|vendor-booths)$/,
  /^\/organizer\/storefront\/[^/]+$/, // public: an organizer's storefront
];

/**
 * True when `target` is a page this user can stay on. Most organizer pages and all admin pages send anyone without the
 * role straight back to /login, so returning them there would loop. The sign-in pages are never a destination either.
 */
function canStayOn(target: string, user: ArrivalUser): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(target, 'https://finda.sale').pathname).toLowerCase().replace(/(.)\/+$/, '$1');
  } catch {
    return false;
  }
  if (isUnder(path, '/login') || isUnder(path, '/register')) return false;
  if (isUnder(path, '/organizer')) return hasRole(user, 'ORGANIZER') || OPEN_ORGANIZER_PAGES.some((page) => page.test(path));
  if (isUnder(path, '/admin')) return hasRole(user, 'ADMIN');
  return true;
}

/** The page to send a signed-in arrival to, or null to stay on /login (a ?message= notice has to be read there). */
export function signedInArrivalTarget(user: ArrivalUser | null | undefined, query: ArrivalQuery): string | null {
  if (!user) return null;
  if (first(query.message)) return null;

  const inviteToken = first(query.inviteToken);
  if (inviteToken) return `/join?token=${encodeURIComponent(inviteToken)}`;

  const redirect = safeReturnTo(query.redirect, '');
  if (redirect && canStayOn(redirect, user)) return redirect;

  return hasRole(user, 'ORGANIZER') ? '/organizer/dashboard' : '/';
}

/**
 * "Access denied" can come up while a sign-in is still settling. The page that was asked for, when this account may open it;
 * null when it may not, or when nobody is signed in.
 */
export function pageToTryAgain(user: ArrivalUser | null | undefined, asked: string | string[] | undefined): string | null {
  const target = safeReturnTo(asked, '');
  return user && target && canStayOn(target, user) ? target : null;
}

/** A page that sends a signed-in visitor back to /login this soon after we sent them on would loop. */
export const ARRIVAL_LOOP_WINDOW_MS = 10_000;

export function isArrivalLoop(lastRedirectAt: number, now: number): boolean {
  return lastRedirectAt > 0 && now - lastRedirectAt >= 0 && now - lastRedirectAt < ARRIVAL_LOOP_WINDOW_MS;
}

const LAST_ARRIVAL_KEY = 'fas_login_arrival_at';
/** Kept apart from the one above: "access denied" can follow an arrival at once. */
export const LAST_RETRY_KEY = 'fas_access_retry_at';

/** Records this redirect, and answers false when one just happened in this tab (show the form instead). */
export function claimArrivalRedirect(now: number = Date.now(), key: string = LAST_ARRIVAL_KEY): boolean {
  try {
    if (isArrivalLoop(Number(sessionStorage.getItem(key)) || 0, now)) return false;
    sessionStorage.setItem(key, String(now));
    return true;
  } catch {
    return false; // storage blocked: no way to spot a loop, so leave the visitor on the form
  }
}

/**
 * The sign-in page that brings the visitor back to `from` afterwards: this page, unless a link names another. In an effect
 * or a press leave it out, because router.asPath is still the bare pattern ("/sales/[id]") while a page opens.
 * Someone who logs out goes to the bare /login: the next person to sign in here may be someone else.
 */
export function loginPath(from?: string): string {
  const target = pageToReturnTo(from);
  return signingOut || !target ? '/login' : `/login?redirect=${encodeURIComponent(target)}`;
}

/** `from`, or else this page, when it is one to come back to after signing in; '' when it is not. */
function pageToReturnTo(from?: string): string {
  const here = typeof window === 'undefined' ? '' : `${window.location?.pathname ?? ''}${window.location?.search ?? ''}`;
  const target = safeReturnTo(from ?? here, '');
  const path = target.split(/[?#]/)[0];
  return path === '/' || ['/login', '/register', '/access-denied'].some((page) => isUnder(path, page)) ? '' : target;
}

// "Log out" opens /login at once, while the logout request is still running and `user` is still set. Without this
// flag the login page would send the visitor straight back into the account they are leaving. It stays set until the
// next sign-in, because the logout can also finish first: the page being left then sees no user (see accessDeniedPath).
let signingOut = false;
export const setSigningOut = (value: boolean): void => {
  signingOut = value;
};
export const isSigningOut = (): boolean => signingOut;

/**
 * Where a page sends a visitor who may not see it. Someone who has just logged out from it belongs on /login, not on
 * "access denied", which would also replace the /login page that is still loading. That page is told which one was asked
 * for, so that its "Log In" link leads back there. Call it in an effect, like loginPath.
 */
export function accessDeniedPath(): string {
  if (signingOut) return '/login';
  const target = pageToReturnTo();
  return target ? `/access-denied?redirect=${encodeURIComponent(target)}` : '/access-denied';
}
