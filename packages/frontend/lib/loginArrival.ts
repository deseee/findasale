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
 * True when `target` is a page this user can stay on. The organizer and admin pages send anyone without the role
 * straight back to /login, so returning them there would loop. The sign-in pages are never a destination either.
 */
function canStayOn(target: string, user: ArrivalUser): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(target, 'https://finda.sale').pathname).toLowerCase();
  } catch {
    return false;
  }
  if (isUnder(path, '/login') || isUnder(path, '/register')) return false;
  if (isUnder(path, '/organizer')) return hasRole(user, 'ORGANIZER');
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

/** A page that sends a signed-in visitor back to /login this soon after we sent them on would loop. */
export const ARRIVAL_LOOP_WINDOW_MS = 10_000;

export function isArrivalLoop(lastRedirectAt: number, now: number): boolean {
  return lastRedirectAt > 0 && now - lastRedirectAt >= 0 && now - lastRedirectAt < ARRIVAL_LOOP_WINDOW_MS;
}

const LAST_ARRIVAL_KEY = 'fas_login_arrival_at';

/** Records this redirect, and answers false when one just happened in this tab (show the form instead). */
export function claimArrivalRedirect(now: number = Date.now()): boolean {
  try {
    if (isArrivalLoop(Number(sessionStorage.getItem(LAST_ARRIVAL_KEY)) || 0, now)) return false;
    sessionStorage.setItem(LAST_ARRIVAL_KEY, String(now));
    return true;
  } catch {
    return false; // storage blocked: no way to spot a loop, so leave the visitor on the form
  }
}

// "Log out" opens /login at once, while the logout request is still running and `user` is still set. Without this
// flag the login page would send the visitor straight back into the account they are leaving.
let signingOut = false;
export const setSigningOut = (value: boolean): void => {
  signingOut = value;
};
export const isSigningOut = (): boolean => signingOut;
