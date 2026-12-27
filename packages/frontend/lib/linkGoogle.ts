/**
 * linkGoogle: tells "link Google to my account" apart from "sign in with Google".
 *
 * Both go through the same Google round trip and come back with the same pending profile. The settings pages come back
 * to themselves with ?linkGoogle=1, and OAuthBridge (_app.tsx) leaves the profile alone there so LinkGoogleAccount can
 * send it to POST /auth/oauth/link instead of signing in with it.
 */
export const LINK_GOOGLE_PAGES = ['/organizer/settings', '/shopper/settings'];

export function isLinkingGoogle(location: { pathname: string; search: string } | undefined): boolean {
  if (!location) return false;
  const path = location.pathname.replace(/\/+$/, '');
  return LINK_GOOGLE_PAGES.includes(path) && new URLSearchParams(location.search).get('linkGoogle') === '1';
}
