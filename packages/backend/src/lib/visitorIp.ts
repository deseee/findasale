/**
 * visitorIp.ts: the address of the person making the request, for the sign-up, login and password limits.
 *
 * Why (2026-12-27): requests made on finda.sale reach this server through Vercel's proxy, so the address we saw was the
 * proxy's, shared by many visitors. Per-address limits then counted strangers together, and real people could be refused
 * because of someone else's requests.
 *
 * The frontend middleware (packages/frontend/lib/visitorIpHeader.ts) now sends the visitor's address in a header
 * signed with REVALIDATE_SECRET, the secret both sides already share. Only a valid, fresh signature is believed:
 * an unsigned or altered header is ignored and req.ip stays exactly what Express worked out.
 *
 * Header format, kept in step with the frontend file: v1.<unix seconds>.<base64url ip>.<b browser | s script>.<base64url hmac-sha256>
 */
import crypto from 'crypto';
import net from 'net';
import type { NextFunction, Request, Response } from 'express';
import { isScriptedClient } from './signupClient';

export const VISITOR_IP_HEADER = 'x-fas-visitor-ip';
const CONTEXT = 'fas-visitor-ip:v1';
const MAX_SKEW_SECONDS = 5 * 60;

function sign(secret: string, ts: string, encodedIp: string, client: string): Buffer {
  return crypto.createHmac('sha256', secret).update(`${CONTEXT}:${ts}:${encodedIp}:${client}`).digest();
}

export interface SignedVisitor { ip: string; scripted: boolean }

/** The signed visitor address and client kind, or null when the header is missing, forged, stale or not an address. */
export function readSignedVisitor(
  header: unknown,
  secret: string | undefined = process.env.REVALIDATE_SECRET,
  nowMs: number = Date.now()
): SignedVisitor | null {
  if (!secret || typeof header !== 'string' || header.length > 300) return null;
  const parts = header.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') return null;
  const [, ts, encodedIp, client, providedSig] = parts;
  if (!/^\d{1,12}$/.test(ts) || (client !== 'b' && client !== 's')) return null;

  const expected = sign(secret, ts, encodedIp, client);
  const provided = Buffer.from(providedSig, 'base64url');
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return null;

  if (Math.abs(nowMs / 1000 - Number(ts)) > MAX_SKEW_SECONDS) return null;
  const ip = Buffer.from(encodedIp, 'base64url').toString('utf8');
  return net.isIP(ip) ? { ip, scripted: client === 's' } : null;
}

const scriptedByRequest = new WeakMap<object, boolean>();
const forwarderByRequest = new WeakMap<object, string>();

/** The address of our own proxy that passed this request on, or null when the frontend did not vouch for it. */
export const forwardedBy = (req: Request): string | null => forwarderByRequest.get(req) ?? null;

/** Whether a sign-up came from a script: what the frontend saw when it vouched for the request, else its own headers. */
export function isScriptedRequest(req: Request): boolean {
  return scriptedByRequest.get(req) ?? isScriptedClient((name) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  });
}

/**
 * Makes req.ip the visitor's own address when the frontend vouched for it, so every limiter and audit line that
 * already reads req.ip is right without being changed one by one. Mount it before any rate limiter.
 */
export function useSignedVisitorIp(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers[VISITOR_IP_HEADER];
  if (header !== undefined) {
    const visitor = readSignedVisitor(header);
    delete req.headers[VISITOR_IP_HEADER];
    if (visitor) {
      forwarderByRequest.set(req, req.ip || '');
      Object.defineProperty(req, 'ip', { value: visitor.ip, configurable: true, enumerable: true });
      scriptedByRequest.set(req, visitor.scripted);
    }
  }
  next();
}

const seenShapes = new Set<string>();

/**
 * Logs, once per shape, how many proxy hops a request came through and whether the address we settled on is the one the
 * platform reports as the caller. No address is logged. If 'caller=no' shows up, TRUST_PROXY_HOPS needs changing.
 */
export function reportProxyShape(req: Request, _res: Response, next: NextFunction): void {
  if (seenShapes.size < 6) {
    const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').filter((h) => h.trim()).length;
    const real = req.headers['x-real-ip'];
    const shape = `hops=${hops} caller=${typeof real === 'string' ? (real.trim() === req.ip ? 'yes' : 'no') : 'unknown'}`;
    if (!seenShapes.has(shape)) {
      seenShapes.add(shape);
      console.log(`[visitorIp] proxy shape ${shape}`);
    }
  }
  next();
}
