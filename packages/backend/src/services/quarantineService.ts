/**
 * quarantineService.ts: what happens when lib/accountWatch decides an account or an address is misbehaving, and how to
 * undo it. Nothing is ever deleted. Every action is one QuarantineAction row holding its reasons and what to put back.
 *
 *  ACCOUNT   suspended, signed out everywhere, its organizer page hidden and its live sales moved to draft.
 *  SESSIONS  an established account's first strike: signed out everywhere, nothing hidden. A second one within a week
 *            suspends it, with its listings left up.
 *  SOURCE    for a day, longer each time it repeats, requests from that address made by a SCRIPT are refused. People
 *            behind the same address use a browser and notice nothing. Addresses outside /api that don't exist are refused
 *            to it whatever browser it names (middleware/accountWatch).
 *
 * Never acted on: admins, INTERNAL_EMAILS_CSV accounts (once their address is verified), ACCOUNT_WATCH_EXEMPT_USER_IDS,
 * our own proxies, addresses our own tools use, and search engines. An account that is never acted on is still watched: the admins are
 * told when it reaches the limit, and services/signInWatch.ts tells them about unusual sign-ins to it. Until the QuarantineAction table exists, or with ACCOUNT_WATCH_OBSERVE_ONLY=1, it only reports.
 */
import * as Sentry from '@sentry/node';
import { prisma } from '../lib/prisma';
import { createNotification } from '../lib/notificationService';
import { isMissingTableError } from '../lib/prismaErrors';
import { isSearchEngineAddress } from '../lib/searchEngineAddress';
import { redisGetValue, redisSetValue } from '../middleware/rateLimitShared';
import { triggerRevalidation } from './revalidationService';
import type { Verdict } from '../lib/accountWatch/rules';

export const QUARANTINE_REASON = 'AUTO_QUARANTINE';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ESTABLISHED_AFTER = 30 * DAY;
const MAX_BLOCK = 7 * DAY;
// More than this in an hour means the rules are wrong, not that this many intruders turned up: stop acting and say so.
// Established accounts have the lowest limit; new accounts and addresses are counted apart from them.
const HOURLY_CAP = { established: 5, account: 30, source: 300 };
const STRIKES_COUNT_FOR = 7 * DAY;

interface Undo { organizerId?: string; hidOrganizer?: boolean; saleIds?: string[] }
type Outcome = 'acted' | 'exempt' | 'already' | 'observed';

const observeOnly = (): boolean => process.env.ACCOUNT_WATCH_OBSERVE_ONLY === '1';
const list = (name: string): string[] => (process.env[name] || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

// ── Addresses that are ours ───────────────────────────────────────────────────
const OWN_TTL_SECONDS = 7 * 24 * 60 * 60;
const ownAddresses = new Map<string, number>();

/** Remembers one of our proxies, or an address our own admin and tools work from, for a week after its last use. */
export function rememberOwnAddress(ip: string): void {
  const now = Date.now();
  if (!ip || now - (ownAddresses.get(ip) ?? 0) < HOUR) return;
  if (ownAddresses.size > 5000) ownAddresses.clear();
  ownAddresses.set(ip, now);
  void redisSetValue(`watch:own:${ip}`, '1', OWN_TTL_SECONDS);
}

export const isKnownOwnAddress = (ip: string): boolean => Date.now() - (ownAddresses.get(ip) ?? 0) < OWN_TTL_SECONDS * 1000;

async function isOwnAddress(ip: string): Promise<boolean> {
  return isKnownOwnAddress(ip) || list('RATE_LIMIT_WHITELIST_IPS').includes(ip.toLowerCase()) || Boolean(await redisGetValue(`watch:own:${ip}`));
}

// ── Reporting ─────────────────────────────────────────────────────────────────
type Kind = keyof typeof HOURLY_CAP;
const recent: Record<Kind, number[]> = { established: [], account: [], source: [] };
const toldAboutCap: Record<Kind, number> = { established: 0, account: 0, source: 0 };

function underCap(kind: Kind): boolean {
  const now = Date.now();
  recent[kind] = recent[kind].filter((at) => now - at < HOUR);
  if (recent[kind].length < HOURLY_CAP[kind]) {
    recent[kind].push(now);
    return true;
  }
  if (now - toldAboutCap[kind] >= HOUR) {
    toldAboutCap[kind] = now;
    void tellAdmins('Automatic quarantine reached its hourly limit', `It stopped at ${HOURLY_CAP[kind]} this hour and only reports for now. Please look at what it acted on.`);
  }
  return false;
}

async function tellAdmins(title: string, body: string): Promise<void> {
  try {
    const admins = await prisma.user.findMany({ where: { OR: [{ roles: { has: 'ADMIN' } }, { role: 'ADMIN' }], deletedAt: null }, select: { id: true } });
    await Promise.all(admins.map(({ id }) => createNotification({ userId: id, type: 'account_quarantined', title, body, link: '/admin/quarantine', channel: 'OPERATIONAL' })));
  } catch (err) {
    console.error('[accountWatch] could not notify admins:', err);
  }
}

function report(what: string, verdict: Verdict, extra: Record<string, unknown>): void {
  console.warn(`[accountWatch] ${what} score=${verdict.score}: ${verdict.reasons.join('; ')}`);
  Sentry.captureMessage(`accountWatch: ${what}`, { level: 'warning', extra: { ...extra, score: verdict.score, reasons: verdict.reasons } });
}

// ── Accounts ──────────────────────────────────────────────────────────────────
/** Accounts the quarantine never acts on: admins, our own (with a confirmed address), and the ones listed by id. */
export const isExempt = (userId: string, user: { email: string; emailVerified: boolean; role: string; roles: string[] }): boolean =>
  user.role === 'ADMIN' || user.roles.includes('ADMIN')
  || (user.emailVerified && list('INTERNAL_EMAILS_CSV').includes(user.email.toLowerCase()))
  || list('ACCOUNT_WATCH_EXEMPT_USER_IDS').includes(userId.toLowerCase());

/** An exempt account did something the admins should look at. Nothing is changed on it. */
export async function reportExempt(title: string, userId: string, reasons: string[]): Promise<void> {
  console.warn(`[accountWatch] ${title}: ${userId}`);
  Sentry.captureMessage(`accountWatch: ${title}`, { level: 'warning', extra: { userId, reasons } });
  const account = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  await tellAdmins(title, `${account?.name || account?.email || userId}: ${reasons.join(', ')}. Nothing was locked. If this was not you, change its password and sign it out everywhere.`);
}

const exemptToldAt = new Map<string, number>();
const EXEMPT_QUIET = 6 * HOUR;

export async function quarantineAccount(userId: string, verdict: Verdict): Promise<Outcome> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true, emailVerified: true, role: true, roles: true, createdAt: true, suspendedAt: true, deletedAt: true,
      organizer: { select: { id: true, isHiddenFromDirectory: true, squareMerchantId: true } },
    },
  });
  if (!user || user.suspendedAt || user.deletedAt) return 'already';
  if (isExempt(userId, user)) {
    if (Date.now() - (exemptToldAt.get(userId) ?? 0) >= EXEMPT_QUIET) {
      exemptToldAt.set(userId, Date.now());
      await reportExempt('A protected account behaved unusually', userId, verdict.reasons);
    }
    return 'exempt';
  }
  const established = Date.now() - user.createdAt.getTime() >= ESTABLISHED_AFTER || Boolean(user.organizer?.squareMerchantId)
    || (await prisma.purchase.count({ where: { userId, status: 'PAID', isTestTransaction: false } })) > 0;
  if (observeOnly() || !underCap(established ? 'established' : 'account')) {
    report('would quarantine an account', verdict, { userId });
    return 'observed';
  }
  const log = { userId, score: verdict.score, reasons: verdict.reasons };
  try {
    const firstStrike = established
      && !(await prisma.quarantineAction.findFirst({ where: { userId, kind: 'SESSIONS', releasedAt: null, createdAt: { gte: new Date(Date.now() - STRIKES_COUNT_FOR) } }, select: { id: true } }));
    const hidden = await prisma.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({
        where: { id: userId, suspendedAt: null },
        data: { tokenVersion: { increment: 1 }, ...(firstStrike ? {} : { suspendedAt: new Date(), suspendReason: QUARANTINE_REASON }) },
      });
      if (count === 0) return null;
      const undo: Undo = {};
      if (!established && user.organizer) {
        undo.organizerId = user.organizer.id;
        undo.hidOrganizer = !user.organizer.isHiddenFromDirectory;
        undo.saleIds = (await tx.sale.findMany({ where: { organizerId: user.organizer.id, status: 'PUBLISHED' }, select: { id: true } })).map((s) => s.id);
        await tx.organizer.update({ where: { id: user.organizer.id }, data: { isHiddenFromDirectory: true } });
        await tx.sale.updateMany({ where: { id: { in: undo.saleIds } }, data: { status: 'DRAFT' } });
      }
      await tx.quarantineAction.create({ data: { ...log, kind: firstStrike ? 'SESSIONS' : 'ACCOUNT', undo: { ...undo } } });
      return undo;
    });
    if (!hidden) return 'already';
    const { revokeAllRefreshTokensForUser } = await import('./refreshTokenService'); // it loads index.ts, so not at the top
    await revokeAllRefreshTokensForUser(userId, 'auto_quarantine');
    await refreshPages(hidden);
    const what = firstStrike ? 'signed an account out everywhere' : 'quarantined an account';
    report(what, verdict, { userId });
    await tellAdmins(firstStrike ? 'An account was signed out for unusual activity' : 'An account was quarantined automatically', `${verdict.reasons.join(', ')}.`);
    return 'acted';
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    report('would quarantine an account (its log table is missing)', verdict, { userId });
    return 'observed';
  }
}

async function refreshPages(undo: Undo): Promise<void> {
  if (!undo.organizerId) return;
  await triggerRevalidation([`/organizers/${undo.organizerId}`, ...(undo.saleIds ?? []).map((id) => `/sales/${id}`)]);
}

// ── Addresses ─────────────────────────────────────────────────────────────────
let blocked = new Map<string, number>();

export const isSourceBlocked = (ip: string): boolean => (blocked.get(ip) ?? 0) > Date.now();
export const blockedSourceCount = (): number => blocked.size;

/** Reads the current blocks, so they survive a restart and a release by an admin takes hold. False while the table is missing. */
export async function loadSourceBlocks(): Promise<boolean> {
  try {
    const rows = await prisma.quarantineAction.findMany({
      where: { kind: 'SOURCE', releasedAt: null, expiresAt: { gt: new Date() } },
      select: { source: true, expiresAt: true },
    });
    blocked = new Map(rows.map((r) => [r.source as string, (r.expiresAt as Date).getTime()]));
    return true;
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    return false;
  }
}

export async function blockSource(ip: string, verdict: Verdict): Promise<Outcome> {
  if (isSourceBlocked(ip)) return 'already';
  if ((await isOwnAddress(ip)) || (await isSearchEngineAddress(ip))) return 'exempt';
  if (isSourceBlocked(ip)) return 'already'; // while those were being looked up
  if (observeOnly() || !underCap('source')) {
    report('would block scripts from an address', verdict, {});
    return 'observed';
  }
  try {
    const before = await prisma.quarantineAction.count({ where: { source: ip, kind: 'SOURCE', releasedAt: null } });
    const expiresAt = new Date(Date.now() + Math.min(DAY * 2 ** before, MAX_BLOCK));
    await prisma.quarantineAction.create({ data: { kind: 'SOURCE', source: ip, score: verdict.score, reasons: verdict.reasons, expiresAt } });
    blocked.set(ip, expiresAt.getTime());
    report('blocked scripts from an address', verdict, { until: expiresAt.toISOString() });
    return 'acted';
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    report('would block scripts from an address (its log table is missing)', verdict, {});
    return 'observed';
  }
}

// ── Undo ──────────────────────────────────────────────────────────────────────
/** Puts back what one action changed. Listings the owner or an admin has touched since are left as they are. */
export async function releaseQuarantineAction(id: string, adminId?: string): Promise<boolean> {
  const action = await prisma.quarantineAction.findUnique({ where: { id } });
  if (!action || action.releasedAt) return false;
  const undo = (action.undo ?? {}) as Undo;
  await prisma.$transaction(async (tx) => {
    if (action.kind === 'ACCOUNT' && action.userId) {
      await tx.user.updateMany({ where: { id: action.userId, suspendReason: QUARANTINE_REASON }, data: { suspendedAt: null, suspendReason: null } });
      if (undo.organizerId && undo.hidOrganizer) await tx.organizer.updateMany({ where: { id: undo.organizerId }, data: { isHiddenFromDirectory: false } });
      if (undo.saleIds?.length) await tx.sale.updateMany({ where: { id: { in: undo.saleIds }, status: 'DRAFT', deletedAt: null }, data: { status: 'PUBLISHED' } });
    }
    await tx.quarantineAction.update({ where: { id }, data: { releasedAt: new Date(), releasedById: adminId ?? null } });
  });
  if (action.source) blocked.delete(action.source);
  await refreshPages(undo);
  return true;
}

/** For the existing "unsuspend" button. Never throws: the account is already unsuspended when this runs. */
export async function releaseAccountQuarantine(userId: string, adminId?: string): Promise<void> {
  try {
    const actions = await prisma.quarantineAction.findMany({ where: { userId, kind: 'ACCOUNT', releasedAt: null }, select: { id: true } });
    for (const { id } of actions) await releaseQuarantineAction(id, adminId);
  } catch (err) {
    if (!isMissingTableError(err)) console.error('[accountWatch] could not put listings back:', err);
  }
}
