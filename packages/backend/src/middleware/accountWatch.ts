/**
 * accountWatch: watches every request for the patterns in lib/accountWatch/rules.ts and has services/quarantineService.ts
 * act on them by itself. It also refuses scripts from an address that is blocked, holds sign-ups from one for review
 * whatever they look like (authController.register), and refuses it the addresses nobody is ever sent to, whatever browser
 * it names. People behind the same address use /api from a browser and notice nothing. A fault in here never affects a request.
 *
 * An address is only judged when it is the visitor's own: either our frontend signed it, or the request came straight to
 * this server from an address that is not one of our proxies. Our frontend's platform headers only count on the paths it
 * does not sign.
 */
import type { NextFunction, Request, Response } from 'express';
import * as Sentry from '@sentry/node';
import {
  ACT_AT, DAY_WINDOW_MS, cleanPath, countsForAccount, countsForAccountDay, countsForSource, countsForSourceDay, isStrayAddress,
  scoreAccount, scoreAccountDay, scoreSource, scoreSourceDay, type Verdict, type WatchEvent,
} from '../lib/accountWatch/rules';
import { WatchWindows } from '../lib/accountWatch/windows';
import { hasQaBypass } from '../lib/signupEmailPolicy';
import { forwardedBy, isScriptedRequest } from '../lib/visitorIp';
import { blockSource, isKnownOwnAddress, isSourceBlocked, quarantineAccount, rememberOwnAddress } from '../services/quarantineService';
import type { AuthRequest } from './auth';
import { getVerifiedSessionUserId, isTrustedServerRequest } from './rateLimitShared';

// Callers that prove themselves another way: the extension, session renewal, payment and marketplace notices.
const NOT_WATCHED = /^\/api\/(extension|crawler-log|auth\/refresh|video\/footage-ingest)(\/|$)/;
const NOTICES = new Set([
  '/api/stripe/webhook', '/api/billing/webhook', '/api/square/webhook', '/api/etsy/webhook', '/api/snooze/webhook',
  '/api/outreach/resend-webhook', '/api/notifications/sms-webhook', '/api/ebay/account-deletion', '/api/ebay/notifications',
]);
/**
 * Paths our frontend always signs, in any case, written as in config.matcher of packages/frontend/middleware.ts (a test
 * compares them): the first whoever asks, the second when the request has no Sec-Fetch-Site header.
 */
export const SIGNED_FOR_ALL = /^\/api\/auth\/(register|login|oauth|forgot-password|reset-password|verify-email|resend-verification)$/;
export const SIGNED_FOR_SCRIPTS = /^\/api\/(admin|internal|debug|disputes|users|square-connect|workspace)\/(.*)$/;
// Our own jobs call these with a key: refusals count, but nothing is refused here for its address.
const OUR_JOBS = /^\/api\/internal\//;
const CALLS_ITSELF_A_BOT = /bot\b|crawler|spider|compatible;/i;
// Search engines, link previewers and uptime checks, by the name they give. blockSource checks a search engine's own address as well.
const KNOWN_FETCHER = /google|bingbot|bingpreview|msnbot|adidxbot|duckduck|applebot|yandex|baiduspider|slurp|petalbot|seznambot|qwant|facebookexternalhit|facebookcatalog|facebot|meta-(webindexer|external)|twitterbot|linkedinbot|slackbot|slack-imgproxy|discordbot|telegrambot|whatsapp|pinterest|redditbot|skypeuripreview|snapchat|bluesky|mastodon|embedly|iframely|gptbot|oai-searchbot|chatgpt-user|claude|perplexity|amazonbot|bytespider|ccbot|exasearchbot|archive\.org_bot|uptimerobot|pingdom|betteruptime|statuscake/i;
// A good answer here means the caller is an admin or holds one of our own keys.
const OWN_TOOLS = /^\/api\/(admin|video\/footage-ingest)(\/|$)/;

const accounts = new WatchWindows(scoreAccount);
const accountDays = new WatchWindows(scoreAccountDay, DAY_WINDOW_MS);
const sources = new WatchWindows(scoreSource);
const sourceDays = new WatchWindows(scoreSourceDay, DAY_WINDOW_MS);
export const watchedNow = (): number => accounts.size + accountDays.size + sources.size + sourceDays.size;

const failed = (err: unknown): void => {
  console.error('[accountWatch] failed:', err);
  Sentry.captureException(err, { tags: { component: 'accountWatch' } });
};

/** Adds the event to the short count, and to the day's when it belongs there. Returns the verdict to act on, if any. */
function judge(subject: string, event: WatchEvent, short: WatchWindows, day: WatchWindows, inDay: boolean): Verdict | null {
  const verdicts = [short.add(subject, event), ...(inDay ? [day.add(subject, event)] : [])];
  const verdict = verdicts.find((v) => v.score >= ACT_AT) ?? null;
  if (verdict) [short, day].forEach((windows) => windows.forget(subject));
  return verdict;
}

function record(req: Request, event: WatchEvent, address: string | null): void {
  // Whom authenticate() let in, when it ran; else whoever the session says it is.
  const userId = countsForAccount(event) ? ((req as AuthRequest).user?.id ?? getVerifiedSessionUserId(req)) : null;
  if (userId) {
    const verdict = judge(userId, event, accounts, accountDays, countsForAccountDay(event));
    if (verdict) {
      quarantineAccount(userId, verdict)
        // The address goes too, unless the account turned out to be one of ours.
        .then((outcome) => (address && event.scripted && outcome === 'acted' ? blockSource(address, verdict) : undefined))
        .catch(failed);
    }
  }
  if (address && countsForSource(event)) {
    const verdict = judge(address, event, sources, sourceDays, countsForSourceDay(event));
    if (verdict) blockSource(address, verdict).catch(failed);
  }
}

/** Whether an unsigned request is for a path our frontend always signs, or never passes on at all: it only forwards /api. */
function lacksSignature(req: Request, path: string): boolean {
  return !/^\/api(\/|$)/.test(path) || SIGNED_FOR_ALL.test(path) || (!req.headers['sec-fetch-site'] && SIGNED_FOR_SCRIPTS.test(path));
}

export function accountWatch(req: Request, res: Response, next: NextFunction): void {
  const path = cleanPath(req.path); // the path the router matches, however the request line was written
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
  if (NOT_WATCHED.test(path) || NOTICES.has(path) || hasQaBypass(req)) return next();

  const cameThroughFrontend = Object.keys(req.headers).some((name) => name.startsWith('x-vercel-')) && !lacksSignature(req, path);
  const address = ip && (proxy !== null || !(cameThroughFrontend || isKnownOwnAddress(ip))) ? ip : null;
  const userAgent = req.get('user-agent') || '';
  const scripted = isScriptedRequest(req) || CALLS_ITSELF_A_BOT.test(userAgent);
  const blocked = address !== null && isSourceBlocked(address);
  if (blocked && ((scripted && !OUR_JOBS.test(path)) || isStrayAddress(path))) {
    res.status(403).json({ message: 'Automated requests from this address are paused.' });
    return;
  }
  res.locals.fromBlockedAddress = blocked; // read by authController.register
  res.on('finish', () => {
    try {
      const event: WatchEvent = {
        at: Date.now(), method: req.method, path, status: res.statusCode, scripted, distrusted: blocked,
        heldSignup: res.locals.heldSignup === true, noRoute: res.locals.noRoute === true,
        knownFetcher: KNOWN_FETCHER.test(userAgent),
      };
      record(req, event, address);
    } catch (err) {
      failed(err);
    }
  });
  next();
}
