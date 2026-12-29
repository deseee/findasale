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
import { ensureInLine, lineDay, lineJoinBlock, nextPosition, saleIsOver, withLineLock } from '../lib/lineQueue';
import { isSaleLocked } from '../services/rankService';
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

// SmsSendLog.message for the Start Line text; also how a repeat start knows it already went out today.
const LINE_OPENED_LOG = '[line] line opened';

// ─── ORGANIZER: Start the line for a sale ────────────────────
export const startLine = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.params;
    if (!req.user) return res.status(401).json({ message: 'Unauthorized' });

    const ctx = await getOrganizerForSale(req.user.id, saleId);
    if (!ctx) {
      return res.status(403).json({ message: 'Not authorized to manage this sale' });
    }

    // Opening the line never drops anyone who is in it today or checked in today. Running it again keeps every
    // current entry's position and status and only appends the people who are missing.
    const day = lineDay(ctx.sale, ctx.organizer.timezone);
    const subscribers = await prisma.saleSubscriber.findMany({
      where: { saleId, phone: { not: null }, userId: { not: null } },
      take: 1000,
    });

    const { lineEntries, addedUserIds } = await withLineLock(saleId, async (tx) => {
      const recentCheckins = await tx.saleCheckin.findMany({
        where: { saleId, checkinAt: { gte: new Date(Date.now() - 48 * 60 * 60 * 1000) } },
        orderBy: { checkinAt: 'asc' },
      });
      const checkedInToday = recentCheckins.filter((c) => day.isToday(c.checkinAt)).map((c) => c.userId);

      // Entries from an earlier day are not part of today's line. They are reused (not deleted) if that shopper
      // is added again.
      const existing = await tx.lineEntry.findMany({ where: { saleId } });
      const kept = day.current(existing);
      const oldByUser = new Map(existing.map((e) => [e.userId, e]));

      // Append the missing: shoppers already at the sale first, then subscribers. An entry that exists for
      // today (waiting, called, entered or left) is not touched.
      const have = new Set(kept.map((e) => e.userId));
      const added: string[] = [];
      for (const userId of [...checkedInToday, ...subscribers.map((sub) => sub.userId as string)]) {
        if (have.has(userId)) continue;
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
      return { lineEntries: day.current(all).filter((e) => e.status !== 'CANCELLED'), addedUserIds: new Set(added) };
    });

    // Notify subscribers of their position (compliant path: consent, STOP list, quiet hours, prefix +
    // STOP footer, daily cap with partial send, SmsSendLog). Only subscribers with confirmed consent are texted.
    // Once the "line is open" text has gone out today, running Start Line again texts only the newly added.
    const earlierSends = await prisma.smsSendLog.findMany({
      where: { organizerId: ctx.organizer.id, saleId, message: LINE_OPENED_LOG, sentCount: { gt: 0 } },
      select: { createdAt: true },
    });
    const announcedToday = earlierSends.some((row) => day.isToday(row.createdAt));
    const positionByUser = new Map(
      lineEntries.filter((e) => e.status === 'WAITING').map((e) => [e.userId, e.position])
    );
    const lineTitle = cleanSmsText(ctx.sale.title, 40);
    const smsResult = await sendCompliantSmsBatch(
      subscribers
        .filter((subscriber) => {
          const userId = subscriber.userId as string;
          return !!subscriber.phone && positionByUser.has(userId) && (!announcedToday || addedUserIds.has(userId));
        })
        .map((subscriber) => {
          const position = positionByUser.get(subscriber.userId as string);
          return {
            to: subscriber.phone as string,
            consentAt: subscriber.smsConsentAt,
            message: `The virtual line for "${lineTitle}" is now open! You are #${position} in line. We'll text you when it's your turn.`,
            altMessage: `The line is open! You are #${position} in line. We'll text you when it's your turn.`,
          };
        }),
      lineSmsContext(ctx.organizer, ctx.sale, { exclusive: true, logMessage: LINE_OPENED_LOG })
    );

    res.json({
      message: 'Line started successfully',
      lineCount: lineEntries.length,
      addedCount: addedUserIds.size,
      entries: lineEntries,
      sms: summarizeSms(smsResult),
      ...(smsResult.blocked === 'quiet_hours'
        ? { smsNote: `Texts were not sent because they can only go out between ${describeAllowedWindow()} (${smsResult.timeZone}).` }
        : {}),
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

    // Get next waiting entry in today's line
    const day = lineDay(ctx.sale, ctx.organizer.timezone);
    const nextEntry = day.current(
      await prisma.lineEntry.findMany({ where: { saleId, status: 'WAITING' }, orderBy: { position: 'asc' } })
    )[0];

    if (!nextEntry) {
      return res.status(404).json({ message: 'No one is waiting in line' });
    }

    // Update to NOTIFIED (corrected: was CALLED in previous version)
    const updatedEntry = await prisma.lineEntry.update({
      where: { id: nextEntry.id },
      data: { status: 'NOTIFIED', notifiedAt: new Date() },
    });

    // Look up the subscriber's phone
    const subscriber = await prisma.saleSubscriber.findUnique({
      where: { saleId_userId: { userId: nextEntry.userId, saleId } },
    });

    // One-to-one, real time: not held back by quiet hours (see lineSmsContext). Still needs confirmed consent.
    let smsOutcome: string = 'skipped_no_phone';
    if (subscriber?.phone) {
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
    }
    await pushToShopper(nextEntry.userId, saleId, "You're up", `Head to the entrance now: ${ctx.sale.title}`);

    res.json({ message: 'Next person notified', entry: updatedEntry, smsOutcome });
  } catch (error) {
    console.error('Error calling next person:', error);
    res.status(500).json({ message: 'Failed to call next person' });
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
    const day = lineDay(ctx.sale, ctx.organizer.timezone);

    // Never send shoppers' phone numbers to the organizer's browser (2026-09-29): masked form only.
    res.json(
      day.current(entries).slice(0, 500).map((entry) => ({
        ...entry,
        // When they got their place today: first join, or the later rejoin of a row from an earlier day.
        waitingSince: day.isToday(entry.createdAt) ? entry.createdAt : entry.updatedAt,
        user: entry.user ? { ...entry.user, phone: maskPhoneDisplay(entry.user.phone) } : entry.user,
      }))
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

    // Update to ENTERED (corrected: was SERVED in previous version)
    const updatedEntry = await prisma.lineEntry.update({
      where: { id: lineEntryId },
      data: { status: 'ENTERED', enteredAt: new Date() },
    });

    // Award badges
    if (entry.user) {
      await handleEarlyBirdBadge(entry.user.id, new Date());
      await handleExplorerBadge(entry.user.id);
    }

    const waitingCount = lineDay(entry.sale, organizer.timezone).current(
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

    const waitingEntries = lineDay(ctx.sale, ctx.organizer.timezone)
      .current(await prisma.lineEntry.findMany({ where: { saleId, status: 'WAITING' }, orderBy: { position: 'asc' } }))
      .slice(0, 500);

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
    if (!sale) return res.status(404).json({ message: 'Sale not found' });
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

    const day = lineDay(sale, saleOrganizer?.timezone);
    const userId = req.user.id;
    const { entry, added, leftToday } = await withLineLock(saleId, (tx) => ensureInLine(tx, saleId, userId, day));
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
      await sendCompliantSms(
        {
          to: subscriber.phone,
          consentAt: subscriber.smsConsentAt,
          message: `You've joined the virtual line for "${joinTitle}"! You are #${position} in line. We'll text you when it's your turn.`,
          altMessage: `You joined the line! You are #${position}. We'll text you when it's your turn.`,
        },
        lineSmsContext(saleOrganizer, sale, { enforceQuietHours: false, logMessage: '[line] joined' })
      );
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
    const day = lineDay(sale, organizer?.timezone);
    const canJoin =
      !lineJoinBlock(sale, organizer) &&
      !(sale.publishedAt && isSaleLocked(sale.publishedAt, req.user.explorerRank || 'INITIATE'));
    // A sale that is over, or not public, shows no line even if a row remains.
    const open = sale.status === 'PUBLISHED' && !sale.deletedAt && !saleIsOver(sale, organizer?.timezone);

    const entry = await prisma.lineEntry.findUnique({
      where: { saleId_userId: { saleId, userId: req.user.id } },
    });

    if (!entry || day.isFromEarlierDay(entry.updatedAt)) {
      return res.status(404).json({ message: 'You are not in this line', canJoin });
    }

    // Count how many people are ahead in WAITING status
    const ahead = day
      .current(await prisma.lineEntry.findMany({ where: { saleId, status: 'WAITING', position: { lt: entry.position } } }))
      .length;

    res.json({
      position: entry.position,
      aheadOfYou: ahead,
      status: entry.status,
      canJoin,
      open,
    });
  } catch (error) {
    console.error('Error fetching position:', error);
    res.status(500).json({ message: 'Failed to fetch position' });
  }
};

// ─── ORGANIZER: Skip (to the end of the line) or remove one person ──────
/** The entry plus its sale and organizer, when the caller runs that sale. Sends the error response otherwise. */
const loadOwnedActiveEntry = async (req: AuthRequest, res: Response) => {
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
  const day = lineDay(entry.sale, organizer.timezone);
  if ((entry.status !== 'WAITING' && entry.status !== 'NOTIFIED') || day.isFromEarlierDay(entry.updatedAt)) {
    res.status(409).json({ message: 'That person is no longer waiting in line' });
    return null;
  }
  return { entry, organizer, day };
};

export const skipEntry = async (req: AuthRequest, res: Response) => {
  try {
    const ctx = await loadOwnedActiveEntry(req, res);
    if (!ctx) return;
    const { entry, organizer, day } = ctx;
    const { sale, saleId, userId } = entry;

    const updatedEntry = await withLineLock(saleId, async (tx) => {
      const position = await nextPosition(tx, saleId, day);
      return tx.lineEntry.update({
        where: { id: entry.id },
        data: { position, status: 'WAITING', notifiedAt: null },
      });
    });

    const title = cleanSmsText(sale.title, 40);
    const subscriber = await prisma.saleSubscriber.findUnique({ where: { saleId_userId: { userId, saleId } } });
    let smsOutcome = 'skipped_no_phone';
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

    res.json({ message: 'Moved to the end of the line', entry: updatedEntry, smsOutcome });
  } catch (error) {
    console.error('Error skipping line entry:', error);
    res.status(500).json({ message: 'Failed to skip' });
  }
};

export const removeEntry = async (req: AuthRequest, res: Response) => {
  try {
    const ctx = await loadOwnedActiveEntry(req, res);
    if (!ctx) return;
    const updatedEntry = await prisma.lineEntry.update({ where: { id: ctx.entry.id }, data: { status: 'CANCELLED' } });
    res.json({ message: 'Removed from the line', entry: updatedEntry });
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

    const entry = await prisma.lineEntry.findUnique({
      where: { saleId_userId: { saleId, userId: req.user.id } },
    });

    if (!entry || entry.status === 'CANCELLED') {
      return res.status(404).json({ message: 'You are not in this line' });
    }

    await prisma.lineEntry.update({
      where: { id: entry.id },
      data: { status: 'CANCELLED' },
    });

    res.json({ message: 'Left line successfully' });
  } catch (error) {
    console.error('Error leaving line:', error);
    res.status(500).json({ message: 'Failed to leave line' });
  }
};
