/**
 * sessionReissue.ts: lifetime and extra claims for an access token that is re-signed inside an existing session, for
 * example after the organizer profile changes and the browser needs fresh claims.
 *
 * The rule: a re-signed token lives no longer than one from a normal login, and a support ("Log in as") session stays
 * marked as one, with its own shorter lifetime.
 */
export const ACCESS_TOKEN_TTL = '1h' as const; // same as login() in authController.ts
export const SUPPORT_SESSION_TTL = '15m' as const; // same as impersonateUser() in adminController.ts

export function reissuedTokenTtl(sessionUser: any): typeof ACCESS_TOKEN_TTL | typeof SUPPORT_SESSION_TTL {
  return sessionUser?.impersonatedBy ? SUPPORT_SESSION_TTL : ACCESS_TOKEN_TTL;
}

/** The support-session claims authenticate() put on req.user, or {} for an ordinary session. */
export function supportSessionClaims(sessionUser: any): Record<string, string | null> {
  if (!sessionUser?.impersonatedBy) return {};
  return {
    impersonatedBy: sessionUser.impersonatedBy,
    impersonatingAdminEmail: sessionUser.impersonatingAdminEmail ?? null,
    impersonatingAdminName: sessionUser.impersonatingAdminName ?? null,
  };
}
