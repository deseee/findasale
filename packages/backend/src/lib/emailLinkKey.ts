/**
 * emailLinkKey.ts: the key behind the links in our emails that work without signing in (confirm, unsubscribe).
 *
 * New links are signed with a key made from JWT_SECRET for this one use. NOTIFY_ME_UNSUB_SECRET is the key that signed
 * links mailed before that. It is read only to let people unsubscribe from a mail they already have, and only until
 * PREVIOUS_KEY_ENDS; after that the setting can go. It never confirms anything and never signs a new link.
 */
import crypto from 'crypto';

/** Unsubscribe links have to keep working for at least 30 days after a mail is sent. */
export const PREVIOUS_KEY_ENDS = Date.UTC(2027, 1, 28);

/** The signing key, or '' when the server has no secret (callers then refuse to send). */
export function emailLinkKey(): string {
  const secret = process.env.JWT_SECRET;
  return secret ? crypto.createHmac('sha256', secret).update('email-links-v1').digest('base64url') : '';
}

const signature = (key: string, purpose: string, payload: string): string =>
  crypto.createHmac('sha256', key).update(`${purpose}:${payload}`).digest('base64url');

/** `<payload>.<signature>`, or null when there is no key. The purpose keeps a link from being used for anything else. */
export function signEmailLink(purpose: string, payload: string): string | null {
  const key = emailLinkKey();
  return key ? `${payload}.${signature(key, purpose, payload)}` : null;
}

/** The payload of a link we signed for this purpose, or null. */
export function readEmailLink(purpose: string, token: unknown, opts: { unsubscribe?: boolean; now?: number } = {}): string | null {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const [payload, given, ...rest] = token.split('.');
  if (!payload || !given || rest.length > 0) return null;
  const keys = [emailLinkKey()];
  if (opts.unsubscribe && (opts.now ?? Date.now()) < PREVIOUS_KEY_ENDS) keys.push(process.env.NOTIFY_ME_UNSUB_SECRET || '');
  const a = Buffer.from(given);
  const good = keys.filter(Boolean).some((key) => {
    const b = Buffer.from(signature(key, purpose, payload));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
  return good ? payload : null;
}
