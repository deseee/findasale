/**
 * Rate Limiter Middleware
 *
 * Custom rate limiters for sensitive photo-op endpoints.
 * - photoShareLimiter: 10 requests per user/IP per hour on share POST
 * - shareLikeLimiter: 30 requests per 15 minutes per user/IP
 *
 * validate: false disables all express-rate-limit v8 runtime validations.
 * Trust proxy is correctly set to 1 in index.ts; validations are noise here.
 */

import rateLimit from 'express-rate-limit';
import { Request } from 'express';
import { createRateLimitStore, createBurstAlerter, getVerifiedSessionUserId, isTrustedServerRequest } from './rateLimitShared'; // rate-limit hardening Item 1: Redis-backed store + sustained-429-burst alerting

/**
 * Key generator: use user ID if authenticated, fall back to IP address.
 */
const getKeyGenerator = (req: Request) => {
  const authReq = req as any;
  return authReq.user?.id ?? req.ip ?? '0.0.0.0';
};

/**
 * Photo share limiter: 10 requests per hour per user/IP
 */
export const photoShareLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many photo shares submitted from this IP, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Share like limiter: 30 requests per 15 minutes per user/IP
 */
export const shareLikeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many like requests from this IP, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Address lookup limiter (/api/geocode, /api/geocode/autocomplete): 200 requests per 15 minutes per signed-in user, or
 * per address when signed out. The lookup service behind it is shared by the whole app, so it has its own allowance.
 */
export const geocodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 200,
  keyGenerator: (req: Request) => getVerifiedSessionUserId(req) ?? req.ip ?? '0.0.0.0',
  validate: false,
  message: { message: 'Too many address lookups. Please wait a few minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
  store: createRateLimitStore('rl:geocode:'),
});

/**
 * Item endpoint limiter: 100 requests per minute per user/IP (#111: Bot rate limiting)
 */
export const itemEndpointLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many item requests from this IP, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Bulk item operations limiter: 10 operations per hour per authenticated user (P0-S3)
 * Applied to POST /api/items/bulk and CSV import endpoints
 */
export const bulkItemsLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many bulk item operations. Maximum 10 per hour per user.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * eBay re-push limiter: 6 requests per minute per authenticated user (Wave 2 hacker pass).
 * Each POST /api/items/:id/ebay-repush makes up to six calls against the organizer's eBay account (GET and PUT offer,
 * GET and PUT inventory item, republish, shipping resync). Mounted AFTER authenticate so the key is the user id, not the
 * IP. Redis-backed so the budget is shared across instances; falls back to in-memory like the others.
 */
export const ebayRepushLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 6,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: { message: 'Too many eBay update requests. Wait a minute and try again.' },
  standardHeaders: false,
  legacyHeaders: false,
  store: createRateLimitStore('rl:ebayRepush:'),
});

/**
 * Buying pool limiter: 10 creates, joins and cancels an hour per signed-in user, together. Mounted AFTER authenticate so
 * the key is the user id, not the IP. Redis-backed so the budget is shared across instances.
 */
export const buyingPoolLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: { message: 'Too many buying pool changes. Please try again in an hour.' },
  standardHeaders: false,
  legacyHeaders: false,
  store: createRateLimitStore('rl:buyingPool:'),
});

/**
 * Feed limiter: 100 requests per minute per IP
 */
export const feedLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many feed requests from this IP, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Search limiter: 50 requests per minute per IP
 */
export const searchLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 50,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many search requests from this IP, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
  // Our own site builds the category pages from a few shared addresses
  skip: (req) => isTrustedServerRequest(req),
});

/**
 * Message limiter: 30 requests per hour per user/IP
 */
export const messageLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 30,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many message requests, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Upload limiter: 100 uploads per hour per user/IP
 */
export const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 100,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many uploads. Maximum 100 per hour.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * AI analyze limiter: 50 requests per hour per user/IP (AI inference cost)
 */
export const aiAnalyzeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 50,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many smart-tagging requests. Maximum 50 per hour.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Barcode lookup limiter: 30 per minute per signed-in user. Each lookup is a call to the eBay catalog, whose daily
 * allowance is shared by the whole app. Redis-backed so the budget is shared across instances.
 */
export const barcodeLookupLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: { message: 'Too many barcode lookups. Wait a minute and try again.' },
  standardHeaders: false,
  legacyHeaders: false,
  store: createRateLimitStore('rl:barcodeLookup:'),
});

/**
 * Bid limiter: 60 requests per minute per user/IP
 */
export const bidLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many bid requests, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Payment limiter: 5 requests per minute per user/IP (sensitive operations)
 * Redis-backed (2026-09-06, carding-incident hardening pass) -- this previously used the
 * in-memory default store like every other limiter in this file except
 * shopperReservationsLimiter, meaning the 5/min budget reset on every deploy/restart and
 * was never actually shared across horizontally-scaled instances. Payment-creation
 * endpoints are exactly the ones where that gap matters most. Falls back to in-memory
 * automatically if Redis is unavailable (createRateLimitStore()'s own fail-open behavior
 * — see rateLimitShared.ts), so this is a strict improvement with no new failure mode.
 */
export const paymentLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 5,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many payment requests, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
  store: createRateLimitStore('rl:payment:'),
});

/**
 * Support chat limiter: 10 requests per hour per user/IP
 */
export const supportChatLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: { message: 'That is a lot of questions in one hour. Please try again a little later, or email support@finda.sale.' },
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Widget inventory limiter: 60 requests per minute per IP (public embed endpoint)
 * IP-keyed only — no user auth on this public route.
 */
export const widgetInventoryLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60,
  keyGenerator: (req: Request) => req.ip ?? '0.0.0.0',
  validate: false,
  message: 'Too many widget requests from this IP, please try again later.',
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Send test email limiter: 10 requests per hour per user/IP
 * Guards /admin/send-test-email against quota exhaustion (Gmail 1,500/day cap).
 */
export const sendTestEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many test email requests. Maximum 10 per hour.',
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * ADR-096 hacker-pass finding: /api/stripe-connect/onboard/:consignorId had no
 * rate limit at all. Harmless before this session (it only returned a link to
 * the organizer's own browser) -- now that it can also email a real
 * consignor's inbox (emailConsignor: true), an organizer hammering this route
 * for the same consignor becomes an email-spam vector. 10 requests per hour
 * per user/IP, matching sendTestEmailLimiter's shape -- generous for the
 * legitimate one-time-per-consignor use case, tight enough to stop abuse.
 */
export const consignorOnboardingInviteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: 'Too many onboarding invite requests. Maximum 10 per hour.',
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Consignor Self-Serve Intake (2026-09-25): POST /api/consignor-intake/:token/submit is a
 * fully anonymous write endpoint (no auth, capability-token-gated only) that creates a DB
 * row and fires an email on every call -- an unguarded version is both a spam vector against
 * the organizer's inbox and a cheap way to flood their review queue. Modeled directly on
 * consignorOnboardingInviteLimiter above (same 1-hour window shape); keyed by IP via the
 * shared getKeyGenerator, which already falls back to req.ip for an unauthenticated request.
 * 5/hour is generous for a real prospective consignor (who submits once) and tight enough
 * to blunt a scripted flood against one workspace's link.
 */
export const consignorIntakeSubmitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: { error: 'Too many requests were sent from your connection. Please wait an hour and try again, or contact the organizer directly.' },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Consignor price tag scans (2026-10-06): a cashier verifies one signed tag per scan, so a bag of 20 stickers is 20 calls in under a
 * minute. paymentLimiter (5 per minute) would lock the register mid-bag, so tag verification gets its own cap: 60 per minute per
 * signed-in user, or per IP for a booth-token cashier with no session. Each call is a signature check plus two small reads.
 */
export const consignorTagScanLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: (req: Request) => `consignor-tag-scan:${(req as any).user?.id ?? req.ip ?? '0.0.0.0'}`,
  validate: false,
  handler: (_req: Request, res: any) => {
    res.status(429).json({ error: 'Too many price tag scans. Wait a few seconds and try again.', message: 'Too many price tag scans. Wait a few seconds and try again.', code: 'TAG_SCAN_RATE_LIMITED' });
  },
  standardHeaders: false,
  legacyHeaders: false,
});

/**
 * Consignor invite resend (2026-10-06): POST /api/consignors/:id/send-invite emails a real
 * consignor's inbox, so it is capped like consignorStatementResendLimiter
 * (routes/consignorSettlement.ts): 3 successful sends per consignor per organizer per 24 hours.
 * Keyed by organizer user id AND consignor id so one consignor's quota cannot be burned from another
 * account. skipFailedRequests: the controller answers 422 (NO_EMAIL / SUPPRESSED / BLOCKED_DOMAIN)
 * or 502 (ERROR) when nothing was sent, and those do not count.
 */
export const consignorInviteResendLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 3,
  keyGenerator: (req: Request) => `consignor-invite:${(req as any).user?.id ?? req.ip ?? '0.0.0.0'}:${req.params.id}`,
  validate: false,
  skipFailedRequests: true,
  handler: (_req: Request, res: any) => {
    res.status(429).json({
      error: 'This invite has already been sent 3 times in the last 24 hours. Please try again tomorrow.',
      code: 'INVITE_RATE_LIMITED',
    });
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Consignor create/edit (2026-10-06 security pass): both now look up whether the email belongs to an
 * existing FindA.Sale account and report it to the organizer as a boolean ("Existing FindA.Sale
 * account"). That boolean is an account-existence signal, which registration deliberately hides, so
 * POST /api/consignors and PUT /api/consignors/:id are capped per organizer to stop bulk probing.
 * 60 per hour is far above real use (adding or editing a consignor at a drop-off table).
 */
export const consignorWriteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: (req: Request) => `consignor-write:${(req as any).user?.id ?? req.ip ?? '0.0.0.0'}`,
  validate: false,
  handler: (_req: Request, res: any) => {
    res.status(429).json({ error: 'Too many consignor changes in the last hour. Please try again later.', code: 'RATE_LIMITED' });
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Consignor portal Square endpoints (2026-10-06): GET/POST /api/consignors/portal/:token/square*
 * are anonymous, capability-token-gated endpoints that start or complete a Square OAuth connection.
 * Keyed by IP (no user on these requests). 20 per 15 minutes is ample for a real consignor (a status
 * read, a start, a callback and a few "Check again" clicks) and blunts token guessing and scripted
 * start/callback floods. Portal tokens are cuid values, so guessing is already impractical; this is
 * defense in depth.
 */
export const consignorPortalSquareLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: (req: Request) => `consignor-portal-square:${req.ip ?? '0.0.0.0'}`,
  validate: false,
  handler: (_req: Request, res: any) => {
    res.status(429).json({ error: 'Too many requests. Please wait a few minutes and try again.', code: 'RATE_LIMITED' });
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Consignor portal data-removal request: 3 per 24 hours per portal token (2026-10-06). Each accepted
 * request emails the organizer, so the cap stops a leaked or looping link from flooding their inbox.
 * Runs after consignorPortalSquareLimiter (per IP). Failed requests (404, undeliverable 503) do not
 * count, so a consignor can retry after a temporary failure.
 */
export const consignorPortalDataRemovalLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 3,
  keyGenerator: (req: Request) => `consignor-portal-removal:${String(req.params.token ?? '').slice(0, 128)}`,
  validate: false,
  skipFailedRequests: true,
  handler: (_req: Request, res: any) => {
    res.status(429).json({
      error: 'Your request was already sent. Please give your organizer a little time to reply.',
      code: 'RATE_LIMITED',
    });
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Shopper reservations limiter: 40 requests per minute, keyed by req.user.id (rate-limit
 * hardening Item 1, 2026-08-27 -- Architect + Hacker sign-off, incident: a ~17min external
 * 429-storm against /api/reservations/shopper and /api/reservations/my-holds-full, fully
 * contained by the existing global/auth limiters but with no dedicated budget of its own).
 * Applied to both GET /shopper and GET /my-holds-full in routes/reservations.ts -- same
 * handler (getMyHoldsFull), one limiter instance, not split.
 *
 * Keyed by req.user.id, NOT IP: both routes sit behind `router.use(authenticate)` already,
 * so req.user.id is always populated by the time this runs. IP-keying was rejected because
 * (a) it would have let a multi-IP burst like today's evade a tighter limit by rotating
 * source IPs, and (b) it risks a real DoS against a legitimate shopper sharing a NAT'd/
 * campus/corporate IP with anyone else hitting this tight budget. Reuses the existing
 * getKeyGenerator from this file rather than a new one.
 *
 * Redis-backed (createRateLimitStore()) like globalLimiter/authLimiter in index.ts, not the
 * in-memory default -- see rateLimitShared.ts. Custom `handler` (429 JSON + console.warn,
 * mirroring globalLimiter's handler shape in index.ts) doubles as the hook for Item 3's
 * sustained-429-burst Sentry alerting.
 */
const shopperReservationsBurstAlert = createBurstAlerter('shopperReservationsLimiter');
export const shopperReservationsLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 40,
  keyGenerator: getKeyGenerator,
  validate: false,
  standardHeaders: false,
  legacyHeaders: false,
  store: createRateLimitStore('rl:shopperRes:'),
  handler: (req, res) => {
    const authReq = req as any;
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip;
    console.warn(`[rateLimit] 429 ${req.method} ${req.path} userId=${authReq.user?.id ?? 'unknown'} ip=${ip} ua="${req.headers['user-agent'] || ''}"`);
    shopperReservationsBurstAlert(req);
    res.status(429).json({ error: 'Too many requests, please try again later.' });
  },
});

/**
 * Placing a hold: 30 tries per 15 minutes per user. A shopper can have at most a few holds at a time, so this leaves room
 * for refusals and retries. Runs after `authenticate`, so it is keyed by the account. `message` is what the hold window shows.
 */
export const placeHoldLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  keyGenerator: getKeyGenerator,
  validate: false,
  message: { message: 'That was a lot of holds in a short time. Wait a few minutes and try again.' },
  standardHeaders: false,
  legacyHeaders: false,
  store: createRateLimitStore('rl:placeHold:'),
});
