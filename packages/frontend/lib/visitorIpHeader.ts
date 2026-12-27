/**
 * visitorIpHeader: tells our backend which visitor a proxied request came from (the /api paths in middleware.ts).
 *
 * finda.sale forwards /api/* to the backend, so without this the backend only sees Vercel's shared proxy address
 * and its sign-up and login limits treat every visitor as one. middleware.ts signs the visitor's address (Vercel sets
 * x-real-ip itself and overwrites anything a visitor sends) with REVALIDATE_SECRET, which both sides already hold.
 * It also says whether the request came from a browser or a script (signupClient.ts).
 *
 * Runs in Edge middleware, so it uses Web Crypto rather than node:crypto. The format must match
 * packages/backend/src/lib/visitorIp.ts: v1.<unix seconds>.<base64url ip>.<b browser | s script>.<base64url hmac-sha256>
 */
import { isScriptedClient } from './signupClient';

export const VISITOR_IP_HEADER = 'x-fas-visitor-ip';
const CONTEXT = 'fas-visitor-ip:v1';

function base64Url(bytes: Uint8Array): string {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function signVisitorIp(ip: string, secret: string, scripted: boolean, nowMs: number = Date.now()): Promise<string> {
  const enc = new TextEncoder();
  const ts = String(Math.floor(nowMs / 1000));
  const encodedIp = base64Url(enc.encode(ip));
  const client = scripted ? 's' : 'b';
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${CONTEXT}:${ts}:${encodedIp}:${client}`));
  return `v1.${ts}.${encodedIp}.${client}.${base64Url(new Uint8Array(sig))}`;
}

/**
 * The request headers to forward. A header of this name sent by the visitor is always dropped. When the address or the
 * secret is missing, or signing fails, the request still goes through unsigned, so signing can never block a login.
 */
export async function withSignedVisitorIp(headers: Headers, secret: string | undefined): Promise<Headers> {
  const out = new Headers(headers);
  out.delete(VISITOR_IP_HEADER);
  const ip = (headers.get('x-real-ip') || headers.get('x-forwarded-for') || '').split(',')[0].trim();
  if (ip && secret) {
    try {
      out.set(VISITOR_IP_HEADER, await signVisitorIp(ip, secret, isScriptedClient((name) => headers.get(name))));
    } catch {
      // Unsigned is safe: the backend falls back to the proxy address.
    }
  }
  return out;
}
