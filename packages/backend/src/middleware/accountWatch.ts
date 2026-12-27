/**
 * accountWatch: watches every request for the patterns in lib/accountWatch/rules.ts and has services/quarantineService.ts
 * act on them by itself. It also refuses scripts from an address that is blocked. A fault in here never affects a request.
 *
 * An address is only judged when it is the visitor's own: either our frontend signed it, or the request came straight to
 * this server, without our frontend's platform headers, from an address that is not one of our proxies.
 */
import type { NextFunction, Request, Response } from 'express';
import * as Sentry from '@sentry/node';
import { ACT_AT, cleanPath, countsForAccount, countsForSource, scoreAccount, scoreSource, type WatchEvent } from '../lib/accountWatch/rules';
import { WatchWindows } from '../lib/accountWatch/windows';
import { hasQaBypass } from '../lib/signupEmailPolicy';
import { forwardedBy, isScriptedRequest } from '../lib/visitorIp';
import { blockSource, isKnownOwnAddress, isSourceBlocked, quarantineAccount, rememberOwnAddress } from '../services/quarantineService';
import { getVerifiedSessionUserId, isTrustedServerRequest } from './rateLimitShared';

// Callers that prove themselves another way: the extension, session renewal, payment and marketplace notices.
const NOT_WATCHED = /^\/api\/(extension|crawler-log|auth\/refresh|video\/footage-ingest)(\/|$)|webhook|^\/api\/ebay\/(account-deletion|notifications)$/;
// Our own jobs call these with a key: refusals count, but nothing is refused here for its address.
const OUR_JOBS = /^\/api\/internal\//;
const CALLS_ITSELF_A_BOT = /bot\b|crawler|spider|compatible;/i;
// A good answer here means the caller is an admin or holds one of our own keys.
const OWN_TOOLS = /^\/api\/(admin|video\/footage-ingest)(\/|$)/;

const accounts = new WatchWindows(scoreAccount);
const sources = new WatchWindows(scoreSource);
export const watchedNow = (): number => accounts.size + sources.size;

const failed = (err: unknown): void => {
  console.error('[accountWatch] failed:', err);
  Sentry.captureException(err, { tags: { component: 'accountWatch' } });
};

function record(req: Request, event: WatchEvent, address: string | null): void {
  const userId = countsForAccount(event) ? getVerifiedSessionUserId(req) : null;
  if (userId) {
    const verdict = accounts.add(userId, event);
    if (verdict.score >= ACT_AT) {
      accounts.forget(userId);
      quarantineAccount(userId, verdict)
        // The address goes too, unless the account turned out to be one of ours.
        .then((outcome) => (address && event.scripted && outcome === 'acted' ? blockSource(address, verdict) : undefined))
        .catch(failed);
    }
  }
  if (address && countsForSource(event)) {
    const verdict = sources.add(address, event);
    if (verdict.score >= ACT_AT) {
      sources.forget(address);
      blockSource(address, verdict).catch(failed);
    }
  }
}

export function accountWatch(req: Request, res: Response, next: NextFunction): void {
  const path = cleanPath(req.originalUrl || req.url);
  const ip = req.ip || '';
  const proxy = forwardedBy(req);
  if (proxy !== null) rememberOwnAddress(proxy);
  if (isTrustedServerRequest(req)) {
    rememberOwnAddress(ip);
    return next();
  }
  res.on('finish', () => {
    if (res.statusCode < 300 && req.method !== 'OPTIONS' && proxy === null && OWN_TOOLS.test(path)) rememberOwnAddress(ip);
  });
  if (NOT_WATCHED.test(path) || hasQaBypass(req)) return next();

  const cameThroughFrontend = Object.keys(req.headers).some((name) => name.startsWith('x-vercel-'));
  const address = ip && (proxy !== null || !(cameThroughFrontend || isKnownOwnAddress(ip))) ? ip : null;
  const scripted = isScriptedRequest(req) || CALLS_ITSELF_A_BOT.test(req.get('user-agent') || '');
  if (scripted && address && isSourceBlocked(address) && !OUR_JOBS.test(path)) {
    res.status(403).json({ message: 'Automated requests from this address are paused.' });
    return;
  }
  res.on('finish', () => {
    try {
      const event: WatchEvent = {
        at: Date.now(), method: req.method, path, status: res.statusCode, scripted,
        heldSignup: res.locals.heldSignup === true, noRoute: res.locals.noRoute === true,
      };
      record(req, event, address);
    } catch (err) {
      failed(err);
    }
  });
  next();
}
