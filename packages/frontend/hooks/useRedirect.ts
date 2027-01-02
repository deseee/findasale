import { useEffect } from 'react';
import { useRouter } from 'next/router';
import { accessDeniedPath, loginPath } from '../lib/loginArrival';

/**
 * Sends the visitor to `url` once `shouldRedirect` is true. Use this in place of calling router.push while rendering,
 * which Next.js logs as an error and which cannot work on the server.
 *
 * Call it above every early return, then return null for the same condition:
 *
 *   const needsLogin = !authLoading && !user;
 *   useRedirectWhen(needsLogin, '/login');
 *   if (needsLogin) return null;
 *
 * The bare '/login' and '/access-denied' bring the visitor back to the page after sign-in (loginPath, accessDeniedPath).
 * It replaces the history entry, so the Back button does not land on the page that just sent the visitor away.
 */
export function useRedirectWhen(shouldRedirect: boolean, url: string): void {
  const router = useRouter();

  useEffect(() => {
    if (shouldRedirect) router.replace(url === '/login' ? loginPath() : url === '/access-denied' ? accessDeniedPath() : url);
  }, [shouldRedirect, url, router]);
}
