import { Request, Response } from 'express';
// Same singleton as '../index' (index.ts re-exports './lib/prisma'); importing it from here keeps this
// controller loadable without booting the Express entry point (tests, scripts).
import { prisma } from '../lib/prisma';
import { effectiveTierForSale, SaleEntitlementFields } from '../lib/saleProFeatures'; // 2026-10-23: $9.99 sale upgrade includes the Virtual Queue
import twilio from 'twilio';
import { AuthRequest } from '../middleware/auth';
import { handleEarlyBirdBadge, handleExplorerBadge } from './userController';
import {
  cleanSmsText,
  sendCompliantSms,
  sendCompliantSmsBatch,
} from '../services/compliantSms';
import type { SmsBatchOptions, SmsBatchResult } from '../services/compliantSms';
import { describeAllowedWindow } from '../services/smsComplianceService';
import { maskPhoneDisplay } from '../utils/logMask';
import {
  LINE_CLOSE_MARKER,
  LINE_TOLD_PREFIX,
  getLineSession,
  joinOpenLine,
  lineJoinBlock,
  loadLineHours,
  nextPosition,
  openLineSession,
  readLineSession,
  saleIsOver,
  withLineLock,
  writeLineMarker,
} from '../lib/lineQueue';
import { normalizePhoneE164 } from '../services/smsComplianceService';
import { isSaleLocked } from '../services/rankService';
import { saleTimeZone } from '../utils/saleTimeZone';
import { organizerTeamUserIds, runsOrganizerSales } from '../utils/saleStaffAccess';
import { sendPushNotification } from '../utils/webpush';

// Initialize Twilio client only if credentials are available
let twilioClient: ReturnType<typeof twilio> | null = null;
const initTwilio = () => {
  if (!twilioClient && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
    try {
      twilioClient = twilio(
        process.env.TWILIO_ACCOUNT_SID,
        process.env.TWILIO_AUTH_TOKEN
      );
      console.info('✅ Twilio client initialized for line controller');
    } catch (error) {
      console.warn('⚠️ Failed to initialize Twilio client for line controller:', error);
      twilioClient = null;
    }
  } else if (!twilioClient) {
    console.warn('Twilio credentials not found - SMS features will be disabled');
  }
};

// initTwilio() is no longer called at load (2026-09-29): every line text now goes through
// services/compliantSms.ts, which owns its own lazy Twilio client. The function stays (nothing removed).
// initTwilio();

/**
 * DEAD / DISABLED (2026-09-29): the old raw sender. It texted any stored number with no consent check,
 * no STOP-list check, no quiet hours, no sender prefix or STOP footer, no daily cap and no SmsSendLog row,
 * and it logged the full phone number. Kept only so nothing that references it breaks; it no longer
 * sends. Use sendCompliantSms / sendCompliantSmsBatch from services/compliantSms.ts.
 */
const sendSMS = async (_to: string, _body: string): Promise<void> => {
  console.warn('[lineController] sendSMS() is disabled: use services/compliantSms.ts (sendCompliantSms).');
  void initTwilio;
  void twilioClient;
};

/**
 * Line texts are transactional messages about a sale the shopper opted in to text updates for, so they
 * follow the same consent rule as organizer updates: SaleSubscriber.smsConsentAt must be set (double
 * opt-in). Decision (2026-09-29): joining the virtual line does NOT count as consent, because the join
 * flow (POST /lines/:saleId/join) takes no phone number; it only looks up the number already stored on the
 * shopper's sale subscription. No confirmed consent means no text (the shopper still sees their place on
 * the sale page). Bulk texts (/start, /notify) respect quiet hours; the one-to-one "you are next" and
 * "you joined" texts do not, because they answer something the shopper is doing at that moment.
 */
// orgTier is the tier that applies to THIS sale: a SIMPLE organizer's own sale with the paid $9.99 a-la-carte upgrade
// includes the Virtual Queue (2026-10-23, lib/saleProFeatures.ts), so its line texts pass the PRO gate. Every other
// sale of that organizer stays SIMPLE and is still blocked by compliantSms's tier gate.
const lineSmsContext = (
  organizer: { id: string; businessName?: string | null; timezone?: string | null; subscriptionTier?: unknown },
  sale: SaleEntitlementFields & { id: string },
  over: Partial<SmsBatchOptions> = {}
): SmsBatchOptions => ({
  organizerId: organizer.id,
  saleId: sale.id,
  orgName: organizer.businessName ?? null,
  orgTimeZone: organizer.timezone ?? null,
  orgTier: effectiveTierForSale(sale, {
    id: organizer.id,
    subscriptionTier: typeof organizer.subscriptionTier === 'string' ? organizer.subscriptionTier : null,
  }),
  minTier: 'PRO',
  ...over,
});

/** Counts only, never phone numbers. */
const summarizeSms = (r: SmsBatchResult) => ({
  sent: r.sent,
  failed: r.failed,
  blocked: r.blocked,
  skippedNoConsent: r.skippedNoConsent,
  skippedInvalidPhone: r.skippedInvalidPhone,
  skippedOptedOut: r.skippedOptedOut,
  skippedByCap: r.skippedByCap,
  remainingToday: r.remainingToday,
});

/** Browser notification for a shopper who turned notifications on. Best effort: never fails the organizer's action. */
const pushToShopper = async (userId: string, saleId: string, title: string, body: string): Promise<void> => {
  try {
    const subscriptions = await prisma.pushSubscription.findMany({ where: { userId } });
    await Promise.all(
      subscriptions.map((sub) =>
        sendPushNotification(sub, { title, body, url: `/sales/${saleId}` }, { userId, type: 'LINE_QUEUE' }).catch((err) =>
          console.warn('[line] push failed:', (err as Error)?.message)
        )
      )
    );
  } catch (err) {
    console.warn('[line] push lookup failed:', (err as Error)?.message);
  }
};

// Helper: verify the authenticated user is an organizer of the given sale
const getOrganizerForSale = async (userId: string, saleId: string) => {
  const organizer = await prisma.organizer.findUnique({ where: { userId } });
  if (!organizer) return null;
  const sale = await prisma.sale.findUnique({ where: { id: saleId } });
  if (!sale || sale.organizerId !== organizer.id) return null;
  return { organizer, sale };
};

/** Deleted or cancelled by its organizer. The line pages know one word for both: saleDeleted. */
const isCalledOff = (sale: { status: string; deletedAt?: Date | null }): boolean => !!sale.deletedAt || sale.status === 'CANCELLED';
/**
 * A cancelled sale, for reading the line it had: as with a deleted one, the people in it can still look up their place and
 * leave, and the organizer can see who was there. Never for anything that moves the line.
 */
const asBeforeCancel = <T extends { status: string }>(sale: T): T => (sale.status === 'CANCELLED' ? { ...sale, status: 'PUBLISHED' } : sale);

// SmsSendLog.message for the Start Line text.
const LINE_OPENED_LOG = '[line] line opened';
const NOT_WAITING = 'That person is no longer waiting in line';
const RUNS_THIS_SALE = 'You run this sale, so you do not need a place in line';

// "Your turn" texts per person per line: skipping and calling again cannot keep texting them.
const TURN_TEXT_GAP_MS = 10 * 60 * 1000;
const TURN_TEXT_MAX = 2;

// Anything that stops a repeat text is written BEFORE the send. If it cannot be written, nothing is sent; if a
// later clean-up fails, the person counts as texted. Either way nobody is texted twice.

/** A bookkeeping row that can be taken back if the send does not happen. Returns its id; throws if not written. */
const claimRecord = async (organizerId: string, saleId: string, message: string): Promise<string> => {
  const row = await prisma.smsSendLog.create({
    data: {
      organizerId, saleId, message,
      segments: 0, recipientCount: 0, sentCount: 0, status: 'COMPLETE', createdAt: new Date(),
    },
  });
  return row.id;
};

const releaseRecord = async (id: string): Promise<void> => {
  try {
    await prisma.smsSendLog.deleteMany({ where: { id } });
  } catch (err) {
    console.warn('[line] could not release a send record:', (err as Error)?.message);
  }
};

/** Marks shoppers as told before texting them; call the result with those the text did reach. */
const claimTold = async (organizerId: string, saleId: string, userIds: string[]) => {
  const id = await claimRecord(organizerId, saleId, LINE_TOLD_PREFIX + JSON.stringify(userIds));
  return async (reached: string[]): Promise<void> => {
    if (reached.length === userIds.length) return;
    if (reached.length === 0) return releaseRecord(id);
    await prisma.smsSendLog.update({ where: { id }, data: { message: LINE_TOLD_PREFIX + JSON.stringify(reached) } });
  };
};

const toldSince = async (organizerId: string, saleId: string, since: Date): Promise<Set<string>> => {
  const rows = await prisma.smsSendLog.findMany({
    where: { organizerId, saleId, message: { startsWith: LINE_TOLD_PREFIX }, createdAt: { gte: since } },
    select: { message: true },
  });
  return new Set(rows.flatMap((r) => JSON.parse(r.message.slice(LINE_TOLD_PREFIX.length)) as string[]));
};

// ─── ORGANIZER: Start the line for a sale ────────────────────
export const startLine = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const ctx = await getOrganizerForSale(req.user.id, saleId);
    if (!ctx) {
      return res.status(403).json({ message: 'Not authorized to manage this sale' });
    }
    if (ctx.sale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    const blocked = lineJoinBlock(ctx.sale, ctx.organizer);
    if (blocked) return res.status(blocked.status).json({ message: blocked.message });

    // Opening the line never drops anyone who is in it or checked in for this day. Running it again keeps every
    // current entry's position and status and only appends the people who are missing.
    const subscribers = await prisma.saleSubscriber.findMany({
      where: { saleId, phone: { not: null }, userId: { not: null } },
      take: 1000,
    });

    // The organizer and their team never take a place in their own line, checked in or subscribed.
    const team = await organizerTeamUserIds(ctx.organizer.id);
    const hours = await loadLineHours(ctx.sale);
    const confirmEndPrevious = req.body?.confirmEndPrevious === true;
    const opened = await withLineLock(saleId, async (tx) => {
      const result = await openLineSession(tx, ctx.sale, ctx.organizer.timezone, hours, confirmEndPrevious);
      if (!result || 'peopleStillWaiting' in result) return result;
      const { line, checkinsSince } = result;
      const checkins = await tx.saleCheckin.findMany({
        where: { saleId, checkinAt: { gte: checkinsSince } },
        orderBy: { checkinAt: 'asc' },
      });

      // Entries from before the line opened are not part of it. They are reused (not deleted) if that shopper
      // is added again.
      const existing = await tx.lineEntry.findMany({ where: { saleId } });
      const kept = line.current(existing);
      const oldByUser = new Map(existing.map((e) => [e.userId, e]));

      // Append the missing: shoppers already at the sale first, then subscribers.
      const have = new Set(kept.map((e) => e.userId));
      const added: string[] = [];
      for (const userId of [...checkins.map((c) => c.userId), ...subscribers.map((sub) => sub.userId as string)]) {
        if (have.has(userId) || team.has(userId)) continue;
        have.add(userId);
        added.push(userId);
      }
      let position = kept.reduce((max, e) => Math.max(max, e.position), 0);
      for (const userId of added) {
        position += 1;
        const old = oldByUser.get(userId);
        if (old) {
          await tx.lineEntry.update({ where: { id: old.id }, data: { position, status: 'WAITING' } });
        } else {
          await tx.lineEntry.create({ data: { saleId, userId, position, status: 'WAITING' } });
        }
      }

      const all = await tx.lineEntry.findMany({ where: { saleId }, orderBy: { position: 'asc' } });
      return { line, lineEntries: line.current(all).filter((e) => e.status !== 'CANCELLED'), addedCount: added.length };
    });
    if (!opened) {
      return res.status(400).json({ message: 'The line can be opened from 24 hours before the sale opens.' });
    }
    if ('peopleStillWaiting' in opened) {
      const n = opened.peopleStillWaiting;
      return res.status(409).json({
        code: 'PREVIOUS_LINE_ACTIVE',
        waiting: n,
        message: `${n} ${n === 1 ? 'person is' : 'people are'} still in the earlier line. Starting the next day's line ends it.`,
      });
    }
    const { line, lineEntries, addedCount } = opened;

    // Notify subscribers of their position (compliant path: consent, STOP list, quiet hours, prefix +
    // STOP footer, daily cap with partial send, SmsSendLog). Only subscribers with confirmed consent are texted.
    // Each shopper gets it once per line: running Start Line again reaches only those not reached yet.
    const told = await toldSince(ctx.organizer.id, saleId, line.openedAt);
    const positionByUser = new Map(
      lineEntries.filter((e) => e.status === 'WAITING').map((e) => [e.userId, e.position])
    );
    const due = subscribers.filter((subscriber) => {
      const userId = subscriber.userId as string;
      return !!subscriber.phone && positionByUser.has(userId) && !told.has(userId);
    });
    // Two accounts can hold the same number; it gets one text, which covers both.
    const usersByPhone = new Map<string, string[]>();
    for (const sub of due) {
      const phone = normalizePhoneE164(sub.phone as string);
      if (phone) usersByPhone.set(phone, [...(usersByPhone.get(phone) ?? []), sub.userId as string]);
    }
    const lineTitle = cleanSmsText(ctx.sale.title, 40);
    const smsResult = await sendCompliantSmsBatch(
      due.map((subscriber) => {
          const position = positionByUser.get(subscriber.userId as string);
          return {
            to: subscriber.phone as string,
            consentAt: subscriber.smsConsentAt,
            message: `The virtual line for "${lineTitle}" is now open! You are #${position} in line. We'll text you when it's your turn.`,
            altMessage: `The line is open! You are #${position} in line. We'll text you when it's your turn.`,
          };
        }),
      lineSmsContext(ctx.organizer, ctx.sale, {
        exclusive: true,
        logMessage: LINE_OPENED_LOG,
        beforeSend: async (phones) => {
          const idsFor = (list: string[]) => list.flatMap((phone) => usersByPhone.get(phone) ?? []);
          const settle = await claimTold(ctx.organizer.id, saleId, idsFor(phones));
          return (accepted: string[]) => settle(idsFor(accepted));
        },
      })
    );

    const smsNote =
      smsResult.blocked === 'quiet_hours'
        ? `Texts were not sent because they can only go out between ${describeAllowedWindow()} (${smsResult.timeZone}). Run Start Line again then.`
        : smsResult.blocked === 'cap_reached' || smsResult.skippedByCap > 0
        ? `Today's text limit was reached${smsResult.sent ? ` after ${smsResult.sent}` : ''}. Run Start Line again after it resets to text the rest.`
        : null;

    res.json({
      message: 'Line started successfully',
      lineCount: lineEntries.length,
      addedCount,
      entries: lineEntries,
      sms: summarizeSms(smsResult),
      ...(smsNote ? { smsNote } : {}),
    });
  } catch (error) {
    console.error('Error starting line:', error);
    res.status(500).json({ message: 'Failed to start line' });
  }
};

// ─── ORGANIZER: Call the next person in line ──────────────────
export const callNext = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const ctx = await getOrganizerForSale(req.user.id, saleId);
    if (!ctx) {
      return res.status(403).json({ message: 'Not authorized to manage this sale' });
    }
    if (ctx.sale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    // One caller at a time, and only someone still waiting is moved to NOTIFIED.
    const line = await getLineSession(ctx.sale, ctx.organizer.timezone);
    const nextEntry = !line
      ? null
      : await withLineLock(saleId, async (tx) => {
          const next = line.current(
            await tx.lineEntry.findMany({ where: { saleId, status: 'WAITING' }, orderBy: { position: 'asc' } })
          )[0];
          if (!next) return null;
          const data = { status: 'NOTIFIED', notifiedAt: new Date() };
          const changed = await tx.lineEntry.updateMany({ where: { id: next.id, status: 'WAITING' }, data });
          return changed.count ? { ...next, ...data } : null;
        });

    if (!nextEntry) {
      return res.status(404).json({ message: 'No one is waiting in line' });
    }

    // Look up the subscriber's phone
    const subscriber = await prisma.saleSubscriber.findUnique({
      where: { saleId_userId: { userId: nextEntry.userId, saleId } },
    });

    // One-to-one, real time: not held back by quiet hours (see lineSmsContext). Still needs confirmed consent.
    let smsOutcome: string = 'skipped_no_phone';
    // The claim that limits repeats; released again if no text goes out.
    let turnClaim: string | null = null;
    if (subscriber?.phone) {
      try {
        const turnKey = `[line] turn claim ${nextEntry.id}`;
        const earlier = await prisma.smsSendLog.findMany({
          where: { organizerId: ctx.organizer.id, saleId, message: turnKey, createdAt: { gte: line!.openedAt } },
          select: { createdAt: true },
        });
        const textedRecently =
          earlier.length >= TURN_TEXT_MAX || earlier.some((r) => Date.now() - r.createdAt.getTime() < TURN_TEXT_GAP_MS);
        if (textedRecently) smsOutcome = 'skipped_already_sent';
        else turnClaim = await claimRecord(ctx.organizer.id, saleId, turnKey);
      } catch (err) {
        console.warn('[line] not texting: the send could not be recorded:', (err as Error)?.message);
        smsOutcome = 'skipped_not_recorded';
      }
    }
    if (subscriber?.phone && turnClaim) {
      const turnTitle = cleanSmsText(ctx.sale.title, 40);
      const sent = await sendCompliantSms(
        {
          to: subscriber.phone,
          consentAt: subscriber.smsConsentAt,
          message: `It's your turn at "${turnTitle}"! Please proceed to the entrance now.`,
          altMessage: `It's your turn! Please proceed to the entrance now.`,
        },
        lineSmsContext(ctx.organizer, ctx.sale, { enforceQuietHours: false, logMessage: '[line] your turn' })
      );
      smsOutcome = sent.outcome;
      if (sent.outcome !== 'sent') await releaseRecord(turnClaim);
    }
    await pushToShopper(nextEntry.userId, saleId, "You're up", `Head to the entrance now: ${ctx.sale.title}`);

    res.json({ message: 'Next person notified', entry: nextEntry, smsOutcome });
  } catch (error) {
    console.error('Error calling next person:', error);
    res.status(500).json({ message: 'Failed to call next person' });
  }
};

// ─── ORGANIZER: Close the line to new people ──────────
export const closeLine = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const ctx = await getOrganizerForSale(req.user.id, saleId);
    if (!ctx) {
      return res.status(403).json({ message: 'Not authorized to manage this sale' });
    }

    if (ctx.sale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    const hours = await loadLineHours(ctx.sale);
    const timeZone = saleTimeZone(ctx.sale.state ?? null, ctx.organizer.timezone);
    const closed = ctx.sale.status === 'PUBLISHED' && await withLineLock(saleId, async (tx) => {
      const line = await readLineSession(tx, ctx.sale, timeZone, hours);
      if (!line?.acceptingJoins) return false;
      await writeLineMarker(tx, ctx.organizer.id, saleId, LINE_CLOSE_MARKER);
      return true;
    });
    if (!closed) return res.status(409).json({ message: 'The line is not open to new people.' });

    res.json({ message: 'The line is closed to new people' });
  } catch (error) {
    console.error('Error closing line:', error);
    res.status(500).json({ message: 'Failed to close the line' });
  }
};

// ─── ORGANIZER: Get full line status ────────────────────
export const getLineStatus = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const ctx = await getOrganizerForSale(req.user.id, saleId);
    if (!ctx) {
      return res.status(403).json({ message: 'Not authorized to view this sale' });
    }

    const entries = await prisma.lineEntry.findMany({
      where: { saleId },
      include: {
        user: { select: { name: true, phone: true } },
      },
      orderBy: { position: 'asc' },
    });
    const line = await getLineSession(asBeforeCancel(ctx.sale), ctx.organizer.timezone);

    // Never send shoppers' phone numbers to the organizer's browser (2026-09-29): masked form only.
    const visible = (line ? line.current(entries) : []).slice(0, 500).map((entry) => ({
        ...entry,
      // When they got their place in this line: first join, or the later reuse of an older row.
      waitingSince: line!.isCurrent({ updatedAt: entry.createdAt }) ? entry.createdAt : entry.updatedAt,
      user: entry.user ? { ...entry.user, phone: maskPhoneDisplay(entry.user.phone) } : entry.user,
    }));
    // ?detail=1 also says whether the line is open and whether the sale was called off. Without it the answer stays a plain list.
    res.json(
      req.query?.detail
        ? {
            saleTitle: ctx.sale.title,
            saleDeleted: isCalledOff(ctx.sale),
            open: !!line,
            acceptingJoins: !!line?.acceptingJoins && !isCalledOff(ctx.sale),
            closesAt: line?.window.endsAt ?? null,
            entries: visible,
          }
        : visible
    );
  } catch (error) {
    console.error('Error fetching line status:', error);
    res.status(500).json({ message: 'Failed to fetch line status' });
  }
};

// ─── ORGANIZER: Mark a person as entered ───────────────────
export const markAsEntered = async (req: AuthRequest, res: Response) => {
  try {
    const { lineEntryId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const entry = await prisma.lineEntry.findUnique({
      where: { id: lineEntryId },
      include: {
        sale: true,
        user: { select: { id: true } },
      },
    });

    if (!entry) return res.status(404).json({ message: 'Line entry not found' });

    const organizer = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
    if (!organizer || entry.sale.organizerId !== organizer.id) {
      return res.status(403).json({ message: 'Not authorized to manage this sale' });
    }
    if (entry.sale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    // Only someone still waiting in the open line. A row from an earlier day is never touched.
    const line = await getLineSession(entry.sale, organizer.timezone);
    const data = { status: 'ENTERED', enteredAt: new Date() };
    const changed = !line
      ? 0
      : await withLineLock(entry.sale.id, async (tx) => {
          const row = await tx.lineEntry.findUnique({ where: { id: lineEntryId } });
          if (!row || !line.isCurrent(row)) return 0;
          return (await tx.lineEntry.updateMany({
            where: { id: lineEntryId, status: { in: ['WAITING', 'NOTIFIED'] } },
            data,
          })).count;
        });
    if (!changed) return res.status(409).json({ message: NOT_WAITING });
    const updatedEntry = { id: entry.id, saleId: entry.saleId, userId: entry.userId, position: entry.position, ...data };

    // Award badges
    if (entry.user) {
      await handleEarlyBirdBadge(entry.user.id, new Date());
      await handleExplorerBadge(entry.user.id);
    }

    const waitingCount = line!.current(
      await prisma.lineEntry.findMany({ where: { saleId: entry.sale.id, status: 'WAITING' } })
    ).length;

    res.json({
      message: 'Person marked as entered',
      entry: updatedEntry,
      waitingCount,
    });
  } catch (error) {
    console.error('Error marking person as entered:', error);
    res.status(500).json({ message: 'Failed to mark person as entered' });
  }
};

// ─── ORGANIZER: Broadcast SMS position updates to all waiting people ──────
export const broadcastPositionUpdates = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const ctx = await getOrganizerForSale(req.user.id, saleId);
    if (!ctx) {
      return res.status(403).json({ message: 'Not authorized to manage this sale' });
    }
    if (ctx.sale.deletedAt) return res.status(404).json({ message: 'Sale not found' });

    const line = await getLineSession(ctx.sale, ctx.organizer.timezone);
    const waitingEntries = (
      line
        ? line.current(
            await prisma.lineEntry.findMany({ where: { saleId, status: 'WAITING' }, orderBy: { position: 'asc' } })
          )
        : []
    ).slice(0, 500);

    // One query for every waiting shopper's subscription instead of one per entry.
    const subscribers = await prisma.saleSubscriber.findMany({
      where: { saleId, userId: { in: waitingEntries.map((e) => e.userId) } },
      select: { userId: true, phone: true, smsConsentAt: true },
    });
    const subscriberByUser = new Map<string, { phone: string | null; smsConsentAt: Date | null }>(subscribers.filter((s) => !!s.userId).map((s) => [s.userId as string, s] as const));
    const updateTitle = cleanSmsText(ctx.sale.title, 40);
    const smsResult = await sendCompliantSmsBatch(
      waitingEntries.flatMap((entry) => {
        const subscriber = subscriberByUser.get(entry.userId);
        if (!subscriber?.phone) return [];
        return [
          {
            to: subscriber.phone,
            consentAt: subscriber.smsConsentAt,
            message: `Update for "${updateTitle}": You are now #${entry.position} in line. We'll notify you when it's your turn.`,
            altMessage: `You are now #${entry.position} in line. We'll notify you when it's your turn.`,
          },
        ];
      }),
      lineSmsContext(ctx.organizer, ctx.sale, { exclusive: true, logMessage: '[line] position update' })
    );

    if (smsResult.blocked) {
      const blocked: Record<string, { status: number; message: string }> = {
        tier: { status: 403, message: 'Line texts require the PRO plan or higher.' },
        no_organizer: { status: 403, message: 'Organizer profile not found.' },
        not_configured: { status: 503, message: 'SMS service not configured.' },
        quiet_hours: { status: 422, message: `Texts can only be sent between ${describeAllowedWindow()} (${smsResult.timeZone}).` },
        opt_out_lookup_failed: { status: 503, message: 'Could not verify the text opt-out list. Nothing was sent. Try again shortly.' },
        in_progress: { status: 409, message: 'A text update is already being sent. Wait for it to finish.' },
        cap_reached: { status: 429, message: `You have reached today's limit of ${smsResult.dailyCap} text messages. It resets on a rolling 24 hour basis.` },
        reservation_failed: { status: 503, message: 'Could not reserve text allowance. Nothing was sent. Try again shortly.' },
      };
      const b = blocked[smsResult.blocked];
      return res.status(b.status).json({
        message: b.message,
        code: smsResult.blocked.toUpperCase(),
        smsSent: 0,
        totalWaiting: waitingEntries.length,
        sms: summarizeSms(smsResult),
      });
    }

    res.json({
      message: 'Position updates sent',
      smsSent: smsResult.sent,
      totalWaiting: waitingEntries.length,
      sms: summarizeSms(smsResult),
    });
  } catch (error) {
    console.error('Error broadcasting position updates:', error);
    res.status(500).json({ message: 'Failed to broadcast position updates' });
  }
};

// ─── SHOPPER: Join the line for a sale ───────────────────
export const joinLine = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const sale = await prisma.sale.findUnique({ where: { id: saleId } });
    if (!sale || sale.deletedAt) return res.status(404).json({ message: 'Sale not found' });
    const saleOrganizer = await prisma.organizer.findUnique({
      where: { id: sale.organizerId },
      select: { id: true, businessName: true, timezone: true, subscriptionTier: true },
    });
    const blocked = lineJoinBlock(sale, saleOrganizer);
    if (blocked) return res.status(blocked.status).json({ message: blocked.message });
    // The sale page is closed to this rank during early access, so its line is too.
    if (sale.publishedAt && isSaleLocked(sale.publishedAt, req.user.explorerRank || 'INITIATE')) {
      return res.status(403).json({ message: 'This sale is not open to you yet' });
    }

    const userId = req.user.id;
    if (await runsOrganizerSales(userId, sale.organizerId)) return res.status(403).json({ message: RUNS_THIS_SALE });
    const joined = await joinOpenLine(sale, saleOrganizer?.timezone, userId);
    if (!joined) {
      return res.status(400).json({ message: 'The line is not open right now' });
    }
    const { entry, added, leftToday } = joined;
    if (!added) {
      return res.status(409).json({
        message: 'You are already in line',
        position: entry.position,
        status: entry.status,
      });
    }
    const position = entry.position;

    // Send SMS confirmation if subscriber has phone
    const subscriber = await prisma.saleSubscriber.findUnique({
      where: { saleId_userId: { userId: req.user.id, saleId } },
    });
    if (subscriber?.phone && saleOrganizer && !leftToday) {
      // No text for leaving and rejoining the same day, so that loop cannot use up the organizer's daily cap.
      // The shopper just tapped Join, so this confirmation is real time (no quiet hours), but it still
      // needs confirmed consent, the STOP list, the organizer's PRO tier and the daily cap.
      const joinTitle = cleanSmsText(sale.title, 40);
      let settle: ((reached: string[]) => Promise<void>) | null = null;
      try {
        settle = await claimTold(saleOrganizer.id, saleId, [userId]);
      } catch (err) {
        console.warn('[line] not texting: the send could not be recorded:', (err as Error)?.message);
      }
      if (settle) {
      const confirmation = await sendCompliantSms(
        {
          to: subscriber.phone,
          consentAt: subscriber.smsConsentAt,
          message: `You've joined the virtual line for "${joinTitle}"! You are #${position} in line. We'll text you when it's your turn.`,
          altMessage: `You joined the line! You are #${position}. We'll text you when it's your turn.`,
        },
        lineSmsContext(saleOrganizer, sale, { enforceQuietHours: false, logMessage: '[line] joined' })
      );
      if (confirmation.outcome !== 'sent') await settle([]);
      }
    }

    res.status(201).json({
      message: 'Joined line successfully',
      position: entry.position,
      status: entry.status,
    });
  } catch (error) {
    console.error('Error joining line:', error);
    res.status(500).json({ message: 'Failed to join line' });
  }
};

// ─── SHOPPER: Check position in line ───────────────────
export const getMyPosition = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const sale = await prisma.sale.findUnique({ where: { id: saleId } });
    if (!sale) return res.status(404).json({ message: 'Sale not found' });
    const organizer = await prisma.organizer.findUnique({
      where: { id: sale.organizerId },
      select: { id: true, timezone: true, subscriptionTier: true },
    });
    const line = await getLineSession(asBeforeCancel(sale), organizer?.timezone);
    const canJoin =
      !!line?.acceptingJoins &&
      !lineJoinBlock(sale, organizer) &&
      !(sale.publishedAt && isSaleLocked(sale.publishedAt, req.user.explorerRank || 'INITIATE')) &&
      !(await runsOrganizerSales(req.user.id, sale.organizerId));

    const entry = await prisma.lineEntry.findUnique({
      where: { saleId_userId: { saleId, userId: req.user.id } },
    });

    if (!line || !entry || !line.isCurrent(entry)) {
      // closed: the organizer stopped taking new people, so the sale page can say so.
      return res.status(404).json({
        message: 'You are not in this line',
        canJoin,
        closed: !!line?.closedByOrganizer,
        saleDeleted: isCalledOff(sale),
      });
    }
    // A sale that is over shows no line, even while the organizer finishes it. Of one that was called off, the people in its line
    // are told by name, and can still leave.
    const open = !isCalledOff(sale) && !saleIsOver(sale, organizer?.timezone);

    // Count how many people are ahead in WAITING status
    const ahead = line
      .current(await prisma.lineEntry.findMany({ where: { saleId, status: 'WAITING', position: { lt: entry.position } } }))
      .length;

    res.json({
      position: entry.position,
      aheadOfYou: ahead,
      status: entry.status,
      canJoin,
      open,
      saleDeleted: isCalledOff(sale),
      saleTitle: sale.title,
    });
  } catch (error) {
    console.error('Error fetching position:', error);
    res.status(500).json({ message: 'Failed to fetch position' });
  }
};

// ─── ORGANIZER: Skip (to the end of the line) or remove one person ──────
/** The entry plus its sale, organizer and open line, when the caller runs that sale. Sends the error otherwise. */
const loadOwnedEntry = async (req: AuthRequest, res: Response) => {
  const { lineEntryId } = req.params;
  if (!req.user) {
    res.status(401).json({ message: 'Unauthorized' });
    return null;
  }
  const entry = await prisma.lineEntry.findUnique({ where: { id: lineEntryId }, include: { sale: true } });
  if (!entry) {
    res.status(404).json({ message: 'Line entry not found' });
    return null;
  }
  const organizer = await prisma.organizer.findUnique({ where: { userId: req.user.id } });
  if (!organizer || entry.sale.organizerId !== organizer.id) {
    res.status(403).json({ message: 'Not authorized to manage this sale' });
    return null;
  }
  if (entry.sale.deletedAt) {
    res.status(404).json({ message: 'Sale not found' });
    return null;
  }
  const line = await getLineSession(entry.sale, organizer.timezone);
  if (!line) {
    res.status(409).json({ message: NOT_WAITING });
    return null;
  }
  return { entry, organizer, line };
};

/** The row as it is now, if still waiting or called in this line. Call inside withLineLock. */
const stillInLine = async (tx: Parameters<typeof nextPosition>[0], id: string, line: { isCurrent(e: { updatedAt?: Date | null }): boolean }) => {
  const row = await tx.lineEntry.findUnique({ where: { id } });
  return row && line.isCurrent(row) && (row.status === 'WAITING' || row.status === 'NOTIFIED') ? row : null;
};
const ACTIVE_STATUSES = ['WAITING', 'NOTIFIED'];

export const skipEntry = async (req: AuthRequest, res: Response) => {
  try {
    const ctx = await loadOwnedEntry(req, res);
    if (!ctx) return;
    const { entry, organizer, line } = ctx;
    const { sale, saleId, userId } = entry;

    const result = await withLineLock(saleId, async (tx) => {
      const row = await stillInLine(tx, entry.id, line);
      if (!row) return { error: NOT_WAITING };
      const behind = line
        .current(await tx.lineEntry.findMany({ where: { saleId, status: 'WAITING' } }))
        .filter((e) => e.id !== row.id && e.position > row.position);
      // With nobody behind them there is nowhere to move them: no new number and no text.
      if (behind.length === 0) return { error: 'Nobody is waiting behind them, so there is nowhere to move them.' };
      const position = await nextPosition(tx, saleId, line);
      const data = { position, status: 'WAITING', notifiedAt: null };
      const changed = await tx.lineEntry.updateMany({ where: { id: row.id, status: { in: ACTIVE_STATUSES } }, data });
      return changed.count ? { entry: { ...row, ...data } } : { error: NOT_WAITING };
    });
    if (!result.entry) return res.status(409).json({ message: result.error });
    const updatedEntry = result.entry;

    // At most one "moved back" text and notification per person per line, recorded before either goes out.
    const movedLog = `[line] moved back ${entry.id}`;
    let smsOutcome = 'skipped_already_sent';
    let tell = false;
    try {
      tell = !(await prisma.smsSendLog.count({
        where: { organizerId: organizer.id, saleId, message: movedLog, createdAt: { gte: line.openedAt } },
      }));
      if (tell) await claimRecord(organizer.id, saleId, movedLog);
    } catch (err) {
      console.warn('[line] not telling them: it could not be recorded:', (err as Error)?.message);
      smsOutcome = 'skipped_not_recorded';
      tell = false;
    }
    if (tell) {
      const title = cleanSmsText(sale.title, 40);
      const subscriber = await prisma.saleSubscriber.findUnique({ where: { saleId_userId: { userId, saleId } } });
      smsOutcome = 'skipped_no_phone';
      if (subscriber?.phone) {
        const sent = await sendCompliantSms(
          {
            to: subscriber.phone,
            consentAt: subscriber.smsConsentAt,
            message: `You've been moved back in the line for "${title}". You are now #${updatedEntry.position}.`,
            altMessage: `You've been moved back in line. You are now #${updatedEntry.position}.`,
          },
          lineSmsContext(organizer, sale, { enforceQuietHours: false, logMessage: '[line] moved back' })
        );
        smsOutcome = sent.outcome;
      }
      await pushToShopper(userId, saleId, "You've been moved back", `You are now #${updatedEntry.position} in line: ${sale.title}`);
    }

    res.json({ message: 'Moved to the end of the line', entry: updatedEntry, smsOutcome });
  } catch (error) {
    console.error('Error skipping line entry:', error);
    res.status(500).json({ message: 'Failed to skip' });
  }
};

export const removeEntry = async (req: AuthRequest, res: Response) => {
  try {
    const ctx = await loadOwnedEntry(req, res);
    if (!ctx) return;
    const { entry, line } = ctx;
    const changed = await withLineLock(entry.saleId, async (tx) => {
      if (!(await stillInLine(tx, entry.id, line))) return 0;
      return (await tx.lineEntry.updateMany({
        where: { id: entry.id, status: { in: ACTIVE_STATUSES } },
        data: { status: 'CANCELLED' },
      })).count;
    });
    if (!changed) return res.status(409).json({ message: NOT_WAITING });
    res.json({ message: 'Removed from the line', entry: { id: entry.id, status: 'CANCELLED' } });
  } catch (error) {
    console.error('Error removing line entry:', error);
    res.status(500).json({ message: 'Failed to remove' });
  }
};

// ─── SHOPPER: Leave the line ─────────────────────
export const leaveLine = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const sale = await prisma.sale.findUnique({ where: { id: saleId } });
    const organizer = sale
      ? await prisma.organizer.findUnique({ where: { id: sale.organizerId }, select: { timezone: true } })
      : null;
    const line = sale ? await getLineSession(asBeforeCancel(sale), organizer?.timezone) : null;
    const userId = req.user.id;
    // Only a place in the open line can be given up. A row from an earlier day is never touched.
    const changed = !line
      ? 0
      : await withLineLock(saleId, async (tx) => {
          const row = await tx.lineEntry.findUnique({ where: { saleId_userId: { saleId, userId } } });
          if (!row || !(await stillInLine(tx, row.id, line))) return 0;
          return (await tx.lineEntry.updateMany({
            where: { id: row.id, status: { in: ACTIVE_STATUSES } },
            data: { status: 'CANCELLED' },
          })).count;
        });
    if (!changed) return res.status(404).json({ message: 'You are not in this line' });

    res.json({ message: 'Left line successfully' });
  } catch (error) {
    console.error('Error leaving line:', error);
    res.status(500).json({ message: 'Failed to leave line' });
  }
};
