/**
 * CSRF double-submit header for raw fetch() calls.
 *
 * The api axios instance adds x-csrf-token on every POST/PUT/PATCH/DELETE (lib/api.ts). A raw fetch()
 * does not, and the backend's validateCsrfToken (packages/backend/src/middleware/csrf.ts) only skips the
 * check for a Bearer request that carries NO session cookie. Right after POST /api/auth/oauth the browser
 * holds the new accessToken/refreshToken cookies, so a Bearer-only fetch is rejected with
 * 403 "CSRF token validation failed". That is how every Google/Facebook listing claim failed (Nov 2026).
 * Use the api instance, or csrfFetch() below where a raw fetch is really needed. lib/__tests__/rawWriteCsrf.test.ts
 * fails on a raw write that does neither.
 */

export const CSRF_COOKIE_NAME = 'csrf-token';
export const CSRF_HEADER_NAME = 'x-csrf-token';

/** The csrf-token cookie's value from a document.cookie string, or undefined when it is absent or empty. */
export function readCsrfToken(cookieString: string | null | undefined): string | undefined {
  if (!cookieString) return undefined;
  for (const part of cookieString.split(';')) {
    const row = part.trim();
    if (row.startsWith(`${CSRF_COOKIE_NAME}=`)) {
      const value = row.slice(CSRF_COOKIE_NAME.length + 1);
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

/** { 'x-csrf-token': token } when the cookie is present, otherwise {}. Defaults to the browser's cookies. */
export function csrfHeaders(cookieString?: string | null): Record<string, string> {
  const source = cookieString !== undefined
    ? cookieString
    : (typeof document !== 'undefined' ? document.cookie : undefined);
  const token = readCsrfToken(source);
  return token ? { [CSRF_HEADER_NAME]: token } : {};
}

/** True for the 403 validateCsrfToken answers, never for a 403 about the plan or the account. */
export function isCsrfRejection(status: number | undefined, body: unknown): boolean {
  if (status !== 403 || !body || typeof body !== 'object') return false;
  const { code, message } = body as { code?: unknown; message?: unknown };
  return code === 'CSRF_FAILED' || (typeof message === 'string' && message.startsWith('CSRF token validation failed'));
}

/**
 * fetch() for a state-changing call to our API: adds the header and, if the check still refuses it, sends it once more.
 * The cookie lives an hour, so a page left open longer (or one that has made no call yet) has none. The refusal itself
 * sets a new one, and it comes before any handler runs, so nothing can happen twice. lib/api.ts does the same.
 */
export async function csrfFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const send = () => {
    const headers = new Headers(init.headers); // init.headers can be a Headers object or a list of pairs too
    for (const [name, value] of Object.entries(csrfHeaders())) headers.set(name, value);
    return fetch(url, { credentials: 'include', ...init, headers });
  };
  const res = await send();
  if (res.status !== 403) return res;
  const body = await res.clone().json().catch(() => null);
  return isCsrfRejection(res.status, body) && readCsrfToken(document.cookie) ? send() : res;
}
