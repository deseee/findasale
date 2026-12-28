/**
 * signInWatch.ts: tells the admins when an account that the automatic quarantine leaves alone is signed in to in an
 * unusual way. Those accounts are never locked by the site, so a person has to look.
 *
 * Unusual means: from a network the account has no session from in the last 30 days (how long sessions are kept), by a
 * script, or with a password on an account that signs in with Google or Facebook. It only reports; the sign-in itself is not affected.
 */
import type { Request } from 'express';
import { prisma } from '../lib/prisma';
import { forwardedBy, isScriptedRequest } from '../lib/visitorIp';
import { redisGetValue, redisSetValue } from '../middleware/rateLimitShared';
import { isExempt, reportExempt } from './quarantineService';

const QUIET_SECONDS = 6 * 60 * 60; // the same thing about the same account is said once in this time

/** The network an address belongs to: people's addresses move around inside it. IPv4 /24, IPv6 /48. */
export function networkOf(ip: string): string {
  const v4 = /(\d+\.\d+\.\d+)\.\d+$/.exec(ip);
  if (v4) return `${v4[1]}.`;
  const [head, tail] = ip.toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) while (groups.length < 3) groups.push('0');
  return `${groups.slice(0, 3).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}:`;
}

/** Call it for a new session, before that session's own row is stored. Never throws. */
export async function watchSignIn(userId: string, req: Request | undefined): Promise<void> {
  try {
    if (!req?.ip) return;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, emailVerified: true, role: true, roles: true, oauthProvider: true },
    });
    if (!user || !isExempt(userId, user)) return;
    const network = networkOf(req.ip);
    // A request our frontend passed on without vouching for it carries our proxy's address, not the visitor's.
    const isVisitors = forwardedBy(req) !== null || !Object.keys(req.headers).some((name) => name.startsWith('x-vercel-'));
    const sessions = await prisma.refreshToken.findMany({ where: { userId, ip: { not: null } }, distinct: ['ip'], select: { ip: true }, take: 500 });
    const reasons = [
      ...(isVisitors && !sessions.some((s) => networkOf(s.ip!) === network) ? [`from an address not seen in the last 30 days (${req.ip})`] : []),
      ...(isScriptedRequest(req) ? ['by a script, not a browser'] : []),
      ...(user.oauthProvider && /\/login\/?$/.test((req.originalUrl || '').split('?')[0]) ? ['with a password, though it normally uses a linked account'] : []),
    ];
    if (!reasons.length) return;
    const key = `watch:signin:${userId}:${network}:${reasons.map((r) => r.slice(0, 7)).join()}`;
    if (await redisGetValue(key)) return;
    await redisSetValue(key, '1', QUIET_SECONDS);
    await reportExempt('A protected account was signed in to in an unusual way', userId, reasons);
  } catch (err) {
    console.error('[signInWatch] failed:', err);
  }
}
