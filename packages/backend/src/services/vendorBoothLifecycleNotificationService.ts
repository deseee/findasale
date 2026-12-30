/**
 * Vendor Booth Lifecycle Notification Service (2026-07-28)
 *
 * Closes every notification gap in the booth lifecycle AFTER the invite. Before this,
 * services/vendorBoothInviteEmailService.ts was the only thing in the whole lifecycle
 * that told anybody anything: a vendor could claim a booth (vendorBoothController.ts
 * claimVendorBooth :407) and the hub organizer was never told, by any channel. Since
 * claimVendorBooth deliberately sets ONLY userId -- not status, not confirmedAt -- the
 * booth stays PENDING, and addBoothCartItems refuses to sell from a non-CONFIRMED booth
 * (vendorBoothCartController.ts :396, :1417). A real vendor was therefore silently stuck
 * behind a confirmation nobody had been asked to make.
 *
 * Four transitions, four notifications:
 *   1. notifyOrganizerBoothClaimed         vendor claims        -> hub organizer
 *   2. notifyVendorBoothConfirmed          organizer confirms   -> vendor
 *   3. notifyVendorBoothDecision           rejected / cancelled -> vendor
 *   4. notifyOrganizerBoothStripeConnected vendor connects      -> hub organizer
 *   5. notifyBoothRentChargeFailed         rent charge fails    -> vendor AND hub organizer
 *   6. notifyBoothRentCharged              rent charge succeeds -> vendor
 *   7. notifyBoothRentChargeFailedFinal    rent dunning exhausted (2026-09-14, Square design
 *                                          §6.3/§9 item 3)         -> vendor AND hub organizer
 *   8. notifyOrganizerBoothAutopayCancelled tenant cancels auto-pay (2026-09-14, §6.1/§8.2)
 *                                                                  -> hub organizer
 *   9. notifyVendorBoothFeeChanged         organizer changes the rent -> vendor (and the hub organizer, in-app
 *                                          only, when that turned auto-pay off)
 *  10. notifyVendorBoothShareChanged      organizer lowers the share or takes a raise back -> vendor
 *  11. sendShareRaiseNotice               organizer raises the share -> vendor; its 30 days count from this notice
 *  12. notifyOrganizerShareAccepted       vendor accepts a raise -> hub organizer, in-app only
 *  13. notifyBoothRentChargedLater        rent waits for the organizer's Square -> vendor AND hub organizer
 *  14. notifyBoothRentUnpaid              rent that no card is charged for -> vendor AND hub organizer
 *  15. notifyBoothRentUnanswered          a rent payment nobody can look up any more -> hub organizer
 *
 * Each one does TWO things: an in-app notification AND an email.
 *
 * In-app: reuses the existing Notification inbox (schema.prisma model Notification,
 * services/notificationService.ts createNotification, surfaced by
 * frontend/components/NotificationBell.tsx and pages/notifications.tsx). No new
 * notification framework was invented -- one already existed and is used by
 * bountyController, flashDealController, itemController and posController.
 *
 * Email rail: Resend transactional (lib/transactionalEmailService.ts) via buildEmail(),
 * exactly as vendorBoothInviteEmailService does, and reusing that module's escapeHtml.
 * Sender is always "The FindA.Sale Team" (CLAUDE.md brand voice rule), never a person.
 *
 * ISOLATION: nothing here ever throws. Every function returns { sent, reason } for every
 * skip and every failure, and every caller invokes it fire-and-forget with a .catch(),
 * mirroring the invite trigger at vendorBoothController.ts :144-148. A claim, a confirm,
 * a rejection and a Stripe connect must all succeed with email completely down.
 *
 * IDEMPOTENCY: each transition stamps its own nullable DateTime column on VendorBooth
 * (claimNotifiedAt / confirmNotifiedAt / decisionNotifiedAt / stripeNotifiedAt), the same
 * "record that a send happened" pattern inviteSentAt uses. The stamp is checked FIRST and
 * written LAST, and it is written even when the email leg failed. That is deliberate: the
 * Stripe notification is driven by getVendorBoothStripeStatus, which re-reads Stripe on
 * every vendor page load, so a stamp that only advanced on email success would re-fire the
 * in-app alert on every poll. Losing one email is better than a repeating alert; the
 * failure is logged and the state is visible on the page either way.
 */

import { buildEmail } from './emailTemplateService';
import { escapeHtml } from './vendorBoothInviteEmailService';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { suppressionService } from './suppressionService';
import { createNotification } from './notificationService';
import { prisma } from '../lib/prisma';
import { formatRentDate, formatRentDay, formatRentPeriod, partPeriodReason } from './boothRentPeriod';
import { currentRevenueShare, shareNoticeEnd } from './boothRevenueShare';

const FROM_EMAIL = process.env.RESEND_FROM_EMAIL || 'FindA.Sale <noreply@finda.sale>';
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://finda.sale';

/** `undeliverable`: there is no address we may write to, so trying again cannot help. */
export type BoothNotifyResult = { sent: boolean; reason?: string; undeliverable?: true };

/** Rent for the days of the running month used so far (services/boothRentOwed.rentSoFarThisMonth). `to` is the day after the last one. */
export interface RentSoFar {
  from: Date;
  to: Date;
  amountCents: number;
}
const soFarText = (r: RentSoFar | null | undefined): string =>
  r ? ` So far this month that is $${(r.amountCents / 100).toFixed(2)}, for ${formatRentPeriod(r.from, r.to)}. After the month ends we send you the amount left to collect.` : '';

/** Notices that must arrive are tried again by the daily sweep. Within this time a second server leaves a try alone. */
const NOTICE_RETRY_MS = 20 * 60 * 60 * 1000;

/** Which stamp column guards which transition. Each is a real nullable VendorBooth column. */
type StampField = 'claimNotifiedAt' | 'confirmNotifiedAt' | 'decisionNotifiedAt' | 'stripeNotifiedAt' | 'squareNotifiedAt';

/**
 * The one place an email actually leaves this module. Same two gates the invite service
 * uses, in the same order: recipient suppression/blocked-domain first (suppressionService
 * .isHardSuppressed also enforces the finda.sale domain policy), then the RESEND_API_KEY
 * environment gate -- transactionalEmailService returns silently without it, so without
 * this check we would report a send that never left the building.
 * Never throws.
 */
async function deliverEmail(to: string, subject: string, html: string, tag: string): Promise<BoothNotifyResult> {
  try {
    if (await suppressionService.isHardSuppressed(to)) {
      console.log(`[booth-lifecycle] ${tag}: skipping blocked or suppressed address: ${to}`);
      return { sent: false, reason: 'That email address cannot be emailed by FindA.Sale', undeliverable: true };
    }
    if (!process.env.RESEND_API_KEY) {
      console.error(`[booth-lifecycle] ${tag}: RESEND_API_KEY not set, email NOT sent`);
      return { sent: false, reason: 'Email is not configured on this server' };
    }
    const result = await transactionalEmailService.emails.send({ from: FROM_EMAIL, to, subject, html });
    if (result?.sent === false) return { sent: false, reason: 'Could not send the email' };
    console.log(`[booth-lifecycle] ${tag}: email sent to ${to}`);
    return { sent: true };
  } catch (error) {
    console.error(`[booth-lifecycle] ${tag}: email send failed:`, error);
    return { sent: false, reason: 'Could not send the email' };
  }
}

/**
 * Write the idempotency stamp. Never throws -- a stamp failure must not surface.
 * The data object is built from an explicit literal per field rather than a computed key
 * ({ [field]: ... }), which would widen to a string index signature and not match Prisma's
 * generated VendorBoothUpdateInput.
 */
async function stamp(boothId: string, field: StampField): Promise<void> {
  const now = new Date();
  try {
    if (field === 'claimNotifiedAt') {
      await prisma.vendorBooth.update({ where: { id: boothId }, data: { claimNotifiedAt: now } });
    } else if (field === 'confirmNotifiedAt') {
      await prisma.vendorBooth.update({ where: { id: boothId }, data: { confirmNotifiedAt: now } });
    } else if (field === 'decisionNotifiedAt') {
      await prisma.vendorBooth.update({ where: { id: boothId }, data: { decisionNotifiedAt: now } });
    } else if (field === 'stripeNotifiedAt') {
      await prisma.vendorBooth.update({ where: { id: boothId }, data: { stripeNotifiedAt: now } });
    } else {
      await prisma.vendorBooth.update({ where: { id: boothId }, data: { squareNotifiedAt: now } });
    }
  } catch (error) {
    console.error(`[booth-lifecycle] Could not stamp ${field} on booth ${boothId}:`, error);
  }
}

/**
 * Everything every notification below needs, in one read. The select is written inline
 * here (not hoisted to a shared `as const` object) so Prisma infers the payload type the
 * ordinary way -- same shape as vendorBoothInviteEmailService's findUnique.
 */
async function loadBooth(boothId: string) {
  return prisma.vendorBooth.findUnique({
    where: { id: boothId },
    select: {
      id: true,
      hubId: true,
      boothNumber: true,
      vendorName: true,
      vendorEmail: true,
      boothFee: true,
      revenueSharePercent: true,
      pendingRevenueSharePercent: true,
      pendingRevenueShareSetAt: true,
      pendingRevenueShareStartsAt: true,
      pendingRevenueShareTriedAt: true,
      confirmedAt: true,
      status: true,
      userId: true,
      boothToken: true,
      deletedAt: true,
      inviteSentAt: true,
      claimNotifiedAt: true,
      confirmNotifiedAt: true,
      decisionNotifiedAt: true,
      stripeNotifiedAt: true,
      squareNotifiedAt: true,
      user: { select: { email: true } },
      hub: {
        select: {
          name: true,
          organizer: { select: { businessName: true, userId: true, user: { select: { email: true } } } },
        },
      },
    },
  });
}

/**
 * 1. Vendor claimed the booth -> tell the hub organizer.
 *
 * This is the gap that bit us: booth E1 at Maple Lake Mall was claimed successfully and
 * the organizer had no signal of any kind. The email states plainly that the booth cannot
 * be sold from until they confirm, because that is literally true (vendorBoothCartController
 * .ts :396 filters to status 'CONFIRMED').
 */
export async function notifyOrganizerBoothClaimed(boothId: string): Promise<BoothNotifyResult> {
  try {
    const booth = await loadBooth(boothId);
    if (!booth) return { sent: false, reason: 'Booth not found' };
    if (booth.deletedAt) return { sent: false, reason: 'Booth has been removed' };
    if (booth.claimNotifiedAt) return { sent: false, reason: 'Organizer was already notified of this claim' };
    if (!booth.userId) return { sent: false, reason: 'Booth is not claimed' };

    const organizerUserId = booth.hub?.organizer?.userId;
    const organizerEmail = booth.hub?.organizer?.user?.email;
    if (!organizerUserId) return { sent: false, reason: 'This hub has no organizer account' };

    const vendorName = escapeHtml(booth.vendorName);
    const boothNumber = escapeHtml(booth.boothNumber);
    const hubName = escapeHtml(booth.hub?.name || 'your market');
    const organizerName = escapeHtml(booth.hub?.organizer?.businessName || 'there');
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;

    // Booth is still PENDING at this point by design -- claimVendorBooth sets only userId.
    const needsConfirm = booth.status === 'PENDING';

    // In-app first, so the organizer gets the alert even if the email leg is skipped.
    await createNotification(
      organizerUserId,
      'vendor_booth',
      needsConfirm ? `Booth ${booth.boothNumber} claimed, confirm it` : `Booth ${booth.boothNumber} claimed`,
      needsConfirm
        ? `${booth.vendorName} claimed Booth ${booth.boothNumber} at ${booth.hub?.name || 'your market'}. Nothing can be sold from it until you confirm the booth.`
        : `${booth.vendorName} claimed Booth ${booth.boothNumber} at ${booth.hub?.name || 'your market'}.`,
      boothsPath,
      'OPERATIONAL'
    );

    let result: BoothNotifyResult = { sent: false, reason: 'No organizer email on file' };
    if (organizerEmail) {
      const confirmBlock = needsConfirm
        ? `<p><strong>One step is left, and it is yours.</strong> The booth is still marked pending. Nothing can be rung up or sold at Booth ${boothNumber} until you confirm it.</p>
        <p>Open your Vendor Booths page and press Confirm on Booth ${boothNumber}.</p>
        <p><strong>Once you confirm:</strong></p>
        <ul>
          <li>Items can be rung up and sold at Booth ${boothNumber}</li>
          <li>${vendorName} can connect a payment processor (Stripe or Square) so card payments reach them</li>
          <li>The booth appears in your checkout and settlement screens</li>
        </ul>`
        : `<p>Booth ${boothNumber} is already confirmed, so there is nothing you need to do.</p>`;

      const html = buildEmail({
        preheader: `${booth.vendorName} claimed Booth ${booth.boothNumber} at ${booth.hub?.name || 'your market'}.`,
        headline: needsConfirm ? `Booth ${booth.boothNumber} was claimed` : `Booth ${booth.boothNumber} was claimed`,
        body: `<p>Hi ${organizerName},</p>
        <p>${vendorName} just claimed Booth ${boothNumber} at ${hubName}.</p>
        ${confirmBlock}
        <p>If you do not recognize this vendor, do not confirm the booth. Reply to this email and we will help you sort it out.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
        <p>The FindA.Sale Team</p>`,
        ctaText: needsConfirm ? `Confirm Booth ${boothNumber}` : 'View Vendor Booths',
        ctaUrl: boothsUrl,
      });

      result = await deliverEmail(
        organizerEmail,
        `${booth.vendorName} claimed Booth ${booth.boothNumber} at ${booth.hub?.name || 'your market'}`,
        html,
        'claim'
      );
    }

    await stamp(booth.id, 'claimNotifiedAt');
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyOrganizerBoothClaimed failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the claim notification' };
  }
}

/**
 * 2. Organizer confirmed the booth -> tell the vendor.
 *
 * The vendor claimed and then heard nothing at all. This tells them they are live and
 * what the one remaining step is (Stripe, so card payments can actually reach them).
 */
export async function notifyVendorBoothConfirmed(boothId: string): Promise<BoothNotifyResult> {
  try {
    const booth = await loadBooth(boothId);
    if (!booth) return { sent: false, reason: 'Booth not found' };
    if (booth.deletedAt) return { sent: false, reason: 'Booth has been removed' };
    if (booth.status !== 'CONFIRMED') return { sent: false, reason: `Booth is ${booth.status}, not CONFIRMED` };
    if (booth.confirmNotifiedAt) return { sent: false, reason: 'Vendor was already notified of this confirmation' };

    // Prefer the claiming account's own address over the organizer-typed vendorEmail.
    const vendorEmail = booth.user?.email || booth.vendorEmail;

    const vendorName = escapeHtml(booth.vendorName);
    const boothNumber = escapeHtml(booth.boothNumber);
    const hubName = escapeHtml(booth.hub?.name || 'the market');
    const organizerName = escapeHtml(booth.hub?.organizer?.businessName || 'The market organizer');
    const boothPath = `/vendor-booth/${booth.boothToken}`;
    const boothUrl = `${FRONTEND_URL}${boothPath}`;

    if (booth.userId) {
      await createNotification(
        booth.userId,
        'vendor_booth',
        `Booth ${booth.boothNumber} is confirmed`,
        `${booth.hub?.organizer?.businessName || 'The market organizer'} confirmed Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'}. Connect your payment processor (Stripe or Square) so card payments reach you.`,
        boothPath,
        'OPERATIONAL'
      );
    }

    let result: BoothNotifyResult = { sent: false, reason: 'No vendor email on file' };
    if (vendorEmail) {
      const boothFee = Number(booth.boothFee) || 0;
      const revenueShare = Number(currentRevenueShare(booth)) || 0;
      const termsHtml =
        boothFee > 0 || revenueShare > 0
          ? `<p><strong>Your terms for this booth</strong></p>
        <ul>
          ${boothFee > 0 ? `<li>Booth rent: $${boothFee.toFixed(2)}</li>` : ''}
          ${revenueShare > 0 ? `<li>Revenue share: ${revenueShare}% of what sells at your booth</li>` : ''}
        </ul>`
          : '';

      const html = buildEmail({
        preheader: `Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'} is confirmed and ready to sell.`,
        headline: `Your booth is confirmed`,
        body: `<p>Hi ${vendorName},</p>
        <p>${organizerName} confirmed Booth ${boothNumber} at ${hubName}. Your booth is live, and items can now be rung up and sold at it.</p>
        <p><strong>One thing is left to do: connect your Square account.</strong> Until you do, card payments taken at your booth cannot be paid out to you. It takes a few minutes and you only do it once.</p>
        ${termsHtml}
        <p>Open your booth page to connect Square and to see what has sold at your booth.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>
        <p>If anything about this booth looks wrong, contact ${organizerName} at ${hubName}.</p>
        <p>The FindA.Sale Team</p>`,
        ctaText: 'Connect Square',
        ctaUrl: boothUrl,
      });

      result = await deliverEmail(
        vendorEmail,
        `Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'} is confirmed`,
        html,
        'confirm'
      );
    }

    await stamp(booth.id, 'confirmNotifiedAt');
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyVendorBoothConfirmed failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the confirmation notification' };
  }
}

/**
 * 3. Organizer rejected or cancelled the booth -> tell the vendor.
 *
 * Wording is deliberately neutral and non-accusatory: FindA.Sale does not know why the
 * organizer decided this, and must not imply the vendor did anything wrong. It points
 * them at the hub organizer, who is the only party who can reinstate the booth.
 *
 * Unlike the other three, this one does NOT bail on deletedAt: deleteVendorBooth
 * (vendorBoothController.ts :264) sets deletedAt AND status CANCELLED in one write, and a
 * vendor whose booth was just deleted is exactly the person who must not be left
 * wondering. It only skips when nobody was ever reachable -- no claim and no invite sent.
 */
export async function notifyVendorBoothDecision(boothId: string, decision: string): Promise<BoothNotifyResult> {
  try {
    if (decision !== 'REJECTED' && decision !== 'CANCELLED') {
      return { sent: false, reason: `No decision notification for status ${decision}` };
    }

    const booth = await loadBooth(boothId);
    if (!booth) return { sent: false, reason: 'Booth not found' };
    if (booth.decisionNotifiedAt) return { sent: false, reason: 'Vendor was already notified of this decision' };
    if (!booth.userId && !booth.inviteSentAt) {
      return { sent: false, reason: 'This booth was never claimed and never invited, so there is nobody to tell' };
    }

    const vendorEmail = booth.user?.email || booth.vendorEmail;

    const vendorName = escapeHtml(booth.vendorName);
    const boothNumber = escapeHtml(booth.boothNumber);
    const hubName = escapeHtml(booth.hub?.name || 'the market');
    const organizerName = escapeHtml(booth.hub?.organizer?.businessName || 'the market organizer');
    const wasRejected = decision === 'REJECTED';
    const headline = wasRejected ? `Booth ${booth.boothNumber} was not confirmed` : `Booth ${booth.boothNumber} has been cancelled`;

    if (booth.userId) {
      await createNotification(
        booth.userId,
        'vendor_booth',
        wasRejected
          ? `Booth ${booth.boothNumber} was not confirmed`
          : `Booth ${booth.boothNumber} has been cancelled`,
        `Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'} is not active. Contact ${booth.hub?.organizer?.businessName || 'the market organizer'} if you were expecting this booth.`,
        undefined,
        'OPERATIONAL'
      );
    }

    let result: BoothNotifyResult = { sent: false, reason: 'No vendor email on file' };
    if (vendorEmail) {
      const html = buildEmail({
        preheader: `Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'} is no longer active.`,
        headline,
        body: `<p>Hi ${vendorName},</p>
        <p>Booth ${boothNumber} at ${hubName} ${wasRejected ? 'was not confirmed' : 'has been cancelled'}, so it is not active. Nothing can be rung up or sold at it.</p>
        <p>This is the market organizer's decision to make, and we do not know the reason for it. If you were expecting to have this booth, contact ${organizerName} at ${hubName} directly. They can set it back up.</p>
        <p>${
          booth.confirmedAt && Number(booth.boothFee) > 0
            ? 'No card is charged for this booth any more. If rent for days you already had it is unpaid, we send you a separate message.'
            : 'Booth rent is only billed for confirmed booths, so no rent will be charged for this one.'
        }</p>
        <p>Any sales that were already rung up at this booth are unchanged, and you can still see them when you sign in.</p>
        <p>The FindA.Sale Team</p>`,
      });

      result = await deliverEmail(
        vendorEmail,
        wasRejected
          ? `Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'} was not confirmed`
          : `Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'} has been cancelled`,
        html,
        'decision'
      );
    }

    await stamp(booth.id, 'decisionNotifiedAt');
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyVendorBoothDecision failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the decision notification' };
  }
}

/**
 * 4. Vendor finished Stripe onboarding -> tell the hub organizer.
 *
 * Last gate before real money can move: until stripeOnboarded is true, the vendor's leg
 * of a booth cart cannot be charged. The organizer should know without having to check.
 */
export async function notifyOrganizerBoothStripeConnected(boothId: string): Promise<BoothNotifyResult> {
  try {
    const booth = await loadBooth(boothId);
    if (!booth) return { sent: false, reason: 'Booth not found' };
    if (booth.deletedAt) return { sent: false, reason: 'Booth has been removed' };
    if (booth.stripeNotifiedAt) return { sent: false, reason: 'Organizer was already notified about this Stripe connection' };

    const organizerUserId = booth.hub?.organizer?.userId;
    const organizerEmail = booth.hub?.organizer?.user?.email;
    if (!organizerUserId) return { sent: false, reason: 'This hub has no organizer account' };

    const vendorName = escapeHtml(booth.vendorName);
    const boothNumber = escapeHtml(booth.boothNumber);
    const hubName = escapeHtml(booth.hub?.name || 'your market');
    const organizerName = escapeHtml(booth.hub?.organizer?.businessName || 'there');
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;

    // A booth can be Stripe-connected while still PENDING, so say so rather than
    // implying the booth is ready when the organizer still has to confirm it.
    const stillPending = booth.status !== 'CONFIRMED';

    await createNotification(
      organizerUserId,
      'vendor_booth',
      `Booth ${booth.boothNumber} connected Stripe`,
      stillPending
        ? `${booth.vendorName} connected Stripe for Booth ${booth.boothNumber} at ${booth.hub?.name || 'your market'}. The booth still needs your confirmation before anything can be sold from it.`
        : `${booth.vendorName} connected Stripe for Booth ${booth.boothNumber} at ${booth.hub?.name || 'your market'}. Card payments at that booth can now reach them.`,
      boothsPath,
      'OPERATIONAL'
    );

    let result: BoothNotifyResult = { sent: false, reason: 'No organizer email on file' };
    if (organizerEmail) {
      const pendingBlock = stillPending
        ? `<p><strong>Booth ${boothNumber} still needs your confirmation.</strong> It is marked ${escapeHtml(booth.status)}, and nothing can be rung up or sold at it until you confirm it on your Vendor Booths page.</p>`
        : `<p>That was the last setup step for this booth. Nothing else is needed from you.</p>`;

      const html = buildEmail({
        preheader: `${booth.vendorName} finished Stripe setup for Booth ${booth.boothNumber}.`,
        headline: `Booth ${booth.boothNumber} can now take card payments`,
        body: `<p>Hi ${organizerName},</p>
        <p>${vendorName} finished connecting their Stripe account for Booth ${boothNumber} at ${hubName}.</p>
        <p>Card payments rung up at Booth ${boothNumber} now go to ${vendorName}. Your revenue share and the platform fee come off at the time of sale, so you do not have to collect anything after the fact.</p>
        ${pendingBlock}
        <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
        <p>The FindA.Sale Team</p>`,
        ctaText: 'View Vendor Booths',
        ctaUrl: boothsUrl,
      });

      result = await deliverEmail(
        organizerEmail,
        `${booth.vendorName} connected Stripe for Booth ${booth.boothNumber}`,
        html,
        'stripe'
      );
    }

    await stamp(booth.id, 'stripeNotifiedAt');
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyOrganizerBoothStripeConnected failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the Stripe notification' };
  }
}

/**
 * 4b. Vendor finished Square onboarding -> tell the hub organizer.
 *
 * Square's twin of notifyOrganizerBoothStripeConnected above (2026-09-09, Square changeover).
 * Structurally identical -- same recipient resolution, same stillPending guard, same
 * in-app-then-email order, same idempotency stamp pattern -- just Square-flavored copy and
 * its own stamp column (squareNotifiedAt) so a booth that has gone through BOTH a legacy
 * Stripe connection and a later Square connection can report each independently rather than
 * one send suppressing the other.
 */
export async function notifyOrganizerBoothSquareConnected(boothId: string): Promise<BoothNotifyResult> {
  try {
    const booth = await loadBooth(boothId);
    if (!booth) return { sent: false, reason: 'Booth not found' };
    if (booth.deletedAt) return { sent: false, reason: 'Booth has been removed' };
    if (booth.squareNotifiedAt) return { sent: false, reason: 'Organizer was already notified about this Square connection' };

    const organizerUserId = booth.hub?.organizer?.userId;
    const organizerEmail = booth.hub?.organizer?.user?.email;
    if (!organizerUserId) return { sent: false, reason: 'This hub has no organizer account' };

    const vendorName = escapeHtml(booth.vendorName);
    const boothNumber = escapeHtml(booth.boothNumber);
    const hubName = escapeHtml(booth.hub?.name || 'your market');
    const organizerName = escapeHtml(booth.hub?.organizer?.businessName || 'there');
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;

    // A booth can be Square-connected while still PENDING, so say so rather than
    // implying the booth is ready when the organizer still has to confirm it.
    const stillPending = booth.status !== 'CONFIRMED';

    await createNotification(
      organizerUserId,
      'vendor_booth',
      `Booth ${booth.boothNumber} connected Square`,
      stillPending
        ? `${booth.vendorName} connected Square for Booth ${booth.boothNumber} at ${booth.hub?.name || 'your market'}. The booth still needs your confirmation before anything can be sold from it.`
        : `${booth.vendorName} connected Square for Booth ${booth.boothNumber} at ${booth.hub?.name || 'your market'}. Card payments at that booth can now reach them.`,
      boothsPath,
      'OPERATIONAL'
    );

    let result: BoothNotifyResult = { sent: false, reason: 'No organizer email on file' };
    if (organizerEmail) {
      const pendingBlock = stillPending
        ? `<p><strong>Booth ${boothNumber} still needs your confirmation.</strong> It is marked ${escapeHtml(booth.status)}, and nothing can be rung up or sold at it until you confirm it on your Vendor Booths page.</p>`
        : `<p>That was the last setup step for this booth. Nothing else is needed from you.</p>`;

      const html = buildEmail({
        preheader: `${booth.vendorName} finished Square setup for Booth ${booth.boothNumber}.`,
        headline: `Booth ${booth.boothNumber} can now take card payments`,
        body: `<p>Hi ${organizerName},</p>
        <p>${vendorName} finished connecting their Square account for Booth ${boothNumber} at ${hubName}.</p>
        <p>Card payments rung up at Booth ${boothNumber} now go to ${vendorName}. Your revenue share and the platform fee come off at the time of sale, so you do not have to collect anything after the fact.</p>
        ${pendingBlock}
        <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
        <p>The FindA.Sale Team</p>`,
        ctaText: 'View Vendor Booths',
        ctaUrl: boothsUrl,
      });

      result = await deliverEmail(
        organizerEmail,
        `${booth.vendorName} connected Square for Booth ${booth.boothNumber}`,
        html,
        'square'
      );
    }

    await stamp(booth.id, 'squareNotifiedAt');
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyOrganizerBoothSquareConnected failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the Square notification' };
  }
}

/**
 * 5. A booth rent charge failed -> tell the vendor AND the hub organizer.
 *
 * Found while mapping the lifecycle: jobs/vendorBoothFeeBillingCron.ts writes
 * status 'FAILED' on a VendorBoothFeeCharge and moves on, telling nobody. The vendor's
 * card was declined and they had no idea; the hub owner did not get the rent and had no
 * idea either. The only surface was the fee-charges table, which someone had to think to
 * open.
 *
 * Idempotency comes from the cron's own structure rather than a new stamp column: the
 * VendorBoothFeeCharge row is created once per booth per period and a duplicate create
 * throws P2002, which the cron treats as alreadyBilled and skips before reaching any
 * charge attempt (vendorBoothFeeBillingCron.ts, the createErr?.code === 'P2002' branch).
 * A given charge row can therefore only reach FAILED once.
 */
export async function notifyBoothRentChargeFailed(chargeId: string): Promise<BoothNotifyResult> {
  try {
    const charge = await prisma.vendorBoothFeeCharge.findUnique({
      where: { id: chargeId },
      select: {
        id: true,
        amountCents: true,
        periodStart: true,
        periodEnd: true,
        coversFrom: true,
        failureReason: true,
        vendorBooth: {
          select: {
            id: true,
            hubId: true,
            boothNumber: true,
            vendorName: true,
            vendorEmail: true,
            userId: true,
            boothToken: true,
            user: { select: { email: true } },
            hub: {
              select: {
                name: true,
                organizer: { select: { businessName: true, userId: true, user: { select: { email: true } } } },
              },
            },
          },
        },
      },
    });

    if (!charge || !charge.vendorBooth) return { sent: false, reason: 'Charge not found' };

    const booth = charge.vendorBooth;
    const amount = (charge.amountCents / 100).toFixed(2);
    const period = formatRentPeriod(charge.coversFrom ?? charge.periodStart, charge.periodEnd);

    const vendorName = escapeHtml(booth.vendorName);
    const boothNumber = escapeHtml(booth.boothNumber);
    const hubName = escapeHtml(booth.hub?.name || 'the market');
    const organizerName = escapeHtml(booth.hub?.organizer?.businessName || 'the market organizer');
    const boothPath = `/vendor-booth/${booth.boothToken}`;
    const boothUrl = `${FRONTEND_URL}${boothPath}`;
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;

    // --- Vendor side: their card was declined, and they can fix it. ---
    const vendorEmail = booth.user?.email || booth.vendorEmail;
    if (booth.userId) {
      await createNotification(
        booth.userId,
        'vendor_booth',
        `Booth rent payment did not go through`,
        `The $${amount} rent for Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'} could not be charged. Update your card on your booth page.`,
        boothPath,
        'OPERATIONAL'
      );
    }

    let vendorResult: BoothNotifyResult = { sent: false, reason: 'No vendor email on file' };
    if (vendorEmail) {
      const html = buildEmail({
        preheader: `The rent payment for Booth ${booth.boothNumber} did not go through.`,
        headline: `Your booth rent payment did not go through`,
        body: `<p>Hi ${vendorName},</p>
        <p>We tried to charge the $${amount} rent for Booth ${boothNumber} at ${hubName} for ${period}, and the payment did not go through.</p>
        <p>The most common reason is an expired or declined card. Open your booth page and add a working card, and we will try the charge again on the next run.</p>
        <p>Your booth is still active. Nothing has been shut off.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>
        <p>If you think this is a mistake, contact ${organizerName} at ${hubName}.</p>
        <p>The FindA.Sale Team</p>`,
        ctaText: 'Update Your Card',
        ctaUrl: boothUrl,
      });
      vendorResult = await deliverEmail(
        vendorEmail,
        `Booth ${booth.boothNumber} rent payment did not go through`,
        html,
        'rent-failed-vendor'
      );
    }

    // --- Organizer side: they did not receive this rent. ---
    const organizerUserId = booth.hub?.organizer?.userId;
    const organizerEmail = booth.hub?.organizer?.user?.email;
    if (organizerUserId) {
      await createNotification(
        organizerUserId,
        'vendor_booth',
        `Booth ${booth.boothNumber} rent was not collected`,
        `The $${amount} rent from ${booth.vendorName} for Booth ${booth.boothNumber} could not be charged, so it has not reached you.`,
        boothsPath,
        'OPERATIONAL'
      );

      if (organizerEmail) {
        const html = buildEmail({
          preheader: `Booth ${booth.boothNumber} rent for ${period} was not collected.`,
          headline: `Booth ${booth.boothNumber} rent was not collected`,
          body: `<p>Hi ${escapeHtml(booth.hub?.organizer?.businessName || 'there')},</p>
          <p>We tried to charge ${vendorName} the $${amount} rent for Booth ${boothNumber} at ${hubName} for ${period}, and the payment did not go through. That money has not reached you.</p>
          <p>We have emailed ${vendorName} and asked them to add a working card. The charge will be tried again on the next billing run.</p>
          <p>You do not need to do anything right now. If it keeps failing, talk to ${vendorName} directly.</p>
          <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
          <p>The FindA.Sale Team</p>`,
          ctaText: 'View Vendor Booths',
          ctaUrl: boothsUrl,
        });
        await deliverEmail(
          organizerEmail,
          `Booth ${booth.boothNumber} rent was not collected`,
          html,
          'rent-failed-organizer'
        );
      }
    }

    return vendorResult;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyBoothRentChargeFailed failed for charge ${chargeId}:`, error);
    return { sent: false, reason: 'Could not send the rent failure notification' };
  }
}

/**
 * 6. A booth rent charge SUCCEEDED -> tell the vendor. (Gap found 2026-07-28.)
 *
 * The twin of notifyBoothRentChargeFailed above, and the one that was still missing.
 * jobs/vendorBoothFeeBillingCron.ts charges the vendor's saved card off_session with
 * confirm: true and no receipt_email, then Transfers the full amount to the hub owner and
 * writes status COMPLETED. Real money left a real person's card with no message of any kind
 * from anybody: not from us, not from Stripe, not from the organizer. A vendor's first
 * knowledge of a recurring rent charge should not be their bank statement.
 *
 * Vendor only. The hub owner is not emailed on success: rent arriving as agreed is not an
 * event they need a message about, and the failure twin already covers the case where it
 * does not arrive.
 *
 * IDEMPOTENCY without a new column, same reasoning style as the failure twin. The caller
 * fires this from inside the `claim.count === 1` branch of the cron's compare-and-swap on
 * VendorBoothFeeCharge.stripeTransferId (null -> 'CLAIMING'), which can succeed at most once
 * for a given charge row, and the charge row itself is created once per booth per period
 * behind the @@unique([vendorBoothId, periodStart, periodEnd]) constraint. So a charge can
 * reach COMPLETED exactly once and this can be reached exactly once.
 */
export async function notifyBoothRentCharged(chargeId: string): Promise<BoothNotifyResult> {
  try {
    const charge = await prisma.vendorBoothFeeCharge.findUnique({
      where: { id: chargeId },
      select: {
        id: true,
        amountCents: true,
        periodStart: true,
        periodEnd: true,
        coversFrom: true,
        vendorBooth: {
          select: {
            id: true,
            boothNumber: true,
            vendorName: true,
            vendorEmail: true,
            userId: true,
            boothToken: true,
            confirmedAt: true,
            createdAt: true,
            user: { select: { email: true } },
            hub: { select: { name: true, organizer: { select: { businessName: true } } } },
          },
        },
      },
    });

    if (!charge || !charge.vendorBooth) return { sent: false, reason: 'Charge not found' };

    const booth = charge.vendorBooth;
    const amount = (charge.amountCents / 100).toFixed(2);
    const period = formatRentPeriod(charge.coversFrom ?? charge.periodStart, charge.periodEnd);
    const reason = partPeriodReason(charge.coversFrom, booth.confirmedAt ?? booth.createdAt);
    const partMonth =
      charge.coversFrom && reason
        ? `This is for part of the month: ${reason === 'AUTO_PAY' ? 'automatic payment' : 'your booth'} started on ${formatRentDay(charge.coversFrom)}.`
        : '';
    const hubNameRaw = booth.hub?.name || 'the market';
    const organizerNameRaw = booth.hub?.organizer?.businessName || 'the market organizer';
    const boothPath = `/vendor-booth/${booth.boothToken}`;

    if (booth.userId) {
      await createNotification(
        booth.userId,
        'vendor_booth',
        `Booth rent of $${amount} was paid`,
        `The $${amount} rent for Booth ${booth.boothNumber} at ${hubNameRaw} was charged to your card on file for ${period}.${partMonth ? ` ${partMonth}` : ''}`,
        boothPath,
        'OPERATIONAL'
      );
    }

    const vendorEmail = booth.user?.email || booth.vendorEmail;
    if (!vendorEmail) return { sent: false, reason: 'No vendor email on file' };

    const vendorName = escapeHtml(booth.vendorName);
    const boothNumber = escapeHtml(booth.boothNumber);
    const hubName = escapeHtml(hubNameRaw);
    const organizerName = escapeHtml(organizerNameRaw);
    const boothUrl = `${FRONTEND_URL}${boothPath}`;

    const html = buildEmail({
      preheader: `Your $${amount} booth rent for ${period} was paid.`,
      headline: `Your booth rent was paid`,
      body: `<p>Hi ${vendorName},</p>
        <p>We charged the card you have on file $${amount} for Booth ${boothNumber} rent at ${hubName}, covering ${period}. It went through.</p>
        ${partMonth ? `<p>${partMonth}</p>` : ''}
        <p>That money goes to ${organizerName}, who runs ${hubName}. FindA.Sale does not take a cut of booth rent.</p>
        <p>Nothing is needed from you. This is a receipt, not a bill.</p>
        <p>To change the card we charge, open your booth page.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>
        <p>If this charge does not look right, contact ${organizerName} at ${hubName}.</p>
        <p>The FindA.Sale Team</p>`,
      ctaText: 'View Your Booth',
      ctaUrl: boothUrl,
    });

    return await deliverEmail(
      vendorEmail,
      `Booth ${booth.boothNumber} rent of $${amount} was paid`,
      html,
      'rent-charged'
    );
  } catch (error) {
    console.error(`[booth-lifecycle] notifyBoothRentCharged failed for charge ${chargeId}:`, error);
    return { sent: false, reason: 'Could not send the rent receipt notification' };
  }
}

/**
 * 7. Booth rent dunning is EXHAUSTED (FAILED_FINAL) -> tell the vendor AND the hub owner.
 * (2026-09-14, claude_docs/feature-notes/booth-rent-autopay-square-design-2026-09-13.md
 * §6.3/§9 item 3 -- resolved default: both parties are notified, no new UI list view this
 * pass, notification-only for v1.)
 *
 * Fired by jobs/vendorBoothFeeRetryCron.ts the moment a charge's retry budget
 * (MAX_BOOTH_FEE_ATTEMPTS, vendorBoothFeeBillingCron.ts) is exhausted -- this is terminal,
 * the row will never auto-retry again, and a human needs to follow up manually.
 *
 * IDEMPOTENCY without a new stamp column, same reasoning style as notifyBoothRentChargeFailed:
 * a VendorBoothFeeCharge row can only transition INTO FAILED_FINAL once (it is a terminal
 * status the retry sweep only ever writes on the attempt that exhausts the budget), so this
 * can only be reached once per charge row.
 */
export async function notifyBoothRentChargeFailedFinal(chargeId: string): Promise<BoothNotifyResult> {
  try {
    const charge = await prisma.vendorBoothFeeCharge.findUnique({
      where: { id: chargeId },
      select: {
        id: true,
        amountCents: true,
        periodStart: true,
        periodEnd: true,
        coversFrom: true,
        failureReason: true,
        attemptCount: true,
        vendorBooth: {
          select: {
            id: true,
            hubId: true,
            boothNumber: true,
            vendorName: true,
            vendorEmail: true,
            userId: true,
            boothToken: true,
            user: { select: { email: true } },
            hub: {
              select: {
                name: true,
                organizer: { select: { businessName: true, userId: true, user: { select: { email: true } } } },
              },
            },
          },
        },
      },
    });

    if (!charge || !charge.vendorBooth) return { sent: false, reason: 'Charge not found' };

    const booth = charge.vendorBooth;
    const amount = (charge.amountCents / 100).toFixed(2);
    const period = formatRentPeriod(charge.coversFrom ?? charge.periodStart, charge.periodEnd);

    const vendorName = escapeHtml(booth.vendorName);
    const boothNumber = escapeHtml(booth.boothNumber);
    const hubName = escapeHtml(booth.hub?.name || 'the market');
    const organizerName = escapeHtml(booth.hub?.organizer?.businessName || 'the market organizer');
    const boothPath = `/vendor-booth/${booth.boothToken}`;
    const boothUrl = `${FRONTEND_URL}${boothPath}`;
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;

    // --- Vendor side: we have stopped trying, they need to pay some other way. ---
    const vendorEmail = booth.user?.email || booth.vendorEmail;
    if (booth.userId) {
      await createNotification(
        booth.userId,
        'vendor_booth',
        `Booth rent could not be collected after several tries`,
        `We tried ${charge.attemptCount} times to charge the $${amount} rent for Booth ${booth.boothNumber} at ${booth.hub?.name || 'the market'} and could not. We will not try again automatically -- please arrange payment directly with your organizer.`,
        boothPath,
        'OPERATIONAL'
      );
    }

    let vendorResult: BoothNotifyResult = { sent: false, reason: 'No vendor email on file' };
    if (vendorEmail) {
      const html = buildEmail({
        preheader: `We could not collect Booth ${booth.boothNumber}'s rent for ${period} after several tries.`,
        headline: `We've stopped trying to collect your booth rent`,
        body: `<p>Hi ${vendorName},</p>
        <p>We tried ${charge.attemptCount} times to charge the $${amount} rent for Booth ${boothNumber} at ${hubName} for ${period}, and it did not go through any of those times.</p>
        <p>We will not automatically try this charge again. Please contact ${organizerName} at ${hubName} directly to arrange payment.</p>
        <p>Your booth is still active. Nothing has been shut off.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>
        <p>The FindA.Sale Team</p>`,
        ctaText: 'View Your Booth',
        ctaUrl: boothUrl,
      });
      vendorResult = await deliverEmail(
        vendorEmail,
        `Booth ${booth.boothNumber} rent could not be collected`,
        html,
        'rent-failed-final-vendor'
      );
    }

    // --- Organizer side: this rent needs manual follow-up now. ---
    const organizerUserId = booth.hub?.organizer?.userId;
    const organizerEmail = booth.hub?.organizer?.user?.email;
    if (organizerUserId) {
      await createNotification(
        organizerUserId,
        'vendor_booth',
        `Booth ${booth.boothNumber} rent needs manual follow-up`,
        `We tried ${charge.attemptCount} times to charge ${booth.vendorName} the $${amount} rent for Booth ${booth.boothNumber} and could not. We will not try again automatically -- you'll need to collect this rent directly.`,
        boothsPath,
        'OPERATIONAL'
      );

      if (organizerEmail) {
        const html = buildEmail({
          preheader: `Booth ${booth.boothNumber} rent for ${period} needs manual follow-up.`,
          headline: `Booth ${booth.boothNumber} rent needs your follow-up`,
          body: `<p>Hi ${escapeHtml(booth.hub?.organizer?.businessName || 'there')},</p>
          <p>We tried ${charge.attemptCount} times to charge ${vendorName} the $${amount} rent for Booth ${boothNumber} at ${hubName} for ${period}, and it did not go through any of those times. That money has not reached you.</p>
          <p>We have stopped retrying this charge automatically. Please follow up with ${vendorName} directly to collect this rent.</p>
          <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
          <p>The FindA.Sale Team</p>`,
          ctaText: 'View Vendor Booths',
          ctaUrl: boothsUrl,
        });
        await deliverEmail(
          organizerEmail,
          `Booth ${booth.boothNumber} rent needs manual follow-up`,
          html,
          'rent-failed-final-organizer'
        );
      }
    }

    return vendorResult;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyBoothRentChargeFailedFinal failed for charge ${chargeId}:`, error);
    return { sent: false, reason: 'Could not send the final dunning-failure notification' };
  }
}

/**
 * 8. A vendor CANCELLED booth-rent auto-pay -> tell the hub owner. (2026-09-14,
 * §6.1/§8.2 of the Square design doc.) The Stripe-era UI never needed this: auto-pay never
 * actually worked in production, so nobody had ever turned it off. Fired from
 * cancelVendorBoothFeeBillingSetup (vendorBoothController.ts) only when a card was actually
 * on file before the cancel (calling cancel on an already-unconfigured booth is a no-op,
 * not a repeat notification).
 *
 * Vendor is not notified here -- they are the one who took the action, so there is nothing
 * new to tell them (mirrors notifyBoothRentCharged's own "the actor doesn't need telling
 * what they just did" reasoning).
 */
export async function notifyOrganizerBoothAutopayCancelled(boothId: string, soFar: RentSoFar | null = null): Promise<BoothNotifyResult> {
  try {
    const booth = await prisma.vendorBooth.findUnique({
      where: { id: boothId },
      select: {
        id: true,
        hubId: true,
        boothNumber: true,
        vendorName: true,
        hub: {
          select: {
            name: true,
            organizer: { select: { businessName: true, userId: true, user: { select: { email: true } } } },
          },
        },
      },
    });

    if (!booth) return { sent: false, reason: 'Booth not found' };

    const boothNumber = escapeHtml(booth.boothNumber);
    const vendorName = escapeHtml(booth.vendorName);
    const hubName = escapeHtml(booth.hub?.name || 'the market');
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;

    const organizerUserId = booth.hub?.organizer?.userId;
    if (organizerUserId) {
      await createNotification(
        organizerUserId,
        'vendor_booth',
        `Booth ${booth.boothNumber} turned off rent auto-pay`,
        `${booth.vendorName} turned off automatic rent payment for Booth ${booth.boothNumber}. You'll need to collect this booth's rent directly from this month on.${soFarText(soFar)}`,
        boothsPath,
        'OPERATIONAL'
      );
    }

    const organizerEmail = booth.hub?.organizer?.user?.email;
    if (!organizerEmail) return { sent: false, reason: 'No organizer email on file' };

    const html = buildEmail({
      preheader: `${booth.vendorName} turned off rent auto-pay for Booth ${booth.boothNumber}.`,
      headline: `Booth ${booth.boothNumber} turned off rent auto-pay`,
      body: `<p>Hi ${escapeHtml(booth.hub?.organizer?.businessName || 'there')},</p>
        <p>${vendorName} turned off automatic rent payment for Booth ${boothNumber} at ${hubName}.</p>
        <p>From this month on, you'll need to collect this booth's rent directly. It is no longer charged automatically, and that includes the days of this month so far.${soFarText(soFar)} ${vendorName} can turn auto-pay back on from their booth page at any time.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
        <p>The FindA.Sale Team</p>`,
      ctaText: 'View Vendor Booths',
      ctaUrl: boothsUrl,
    });

    return await deliverEmail(
      organizerEmail,
      `Booth ${booth.boothNumber} turned off rent auto-pay`,
      html,
      'rent-autopay-cancelled'
    );
  } catch (error) {
    console.error(`[booth-lifecycle] notifyOrganizerBoothAutopayCancelled failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the auto-pay cancellation notification' };
  }
}

/**
 * 9. The organizer changed the booth's rent -> tell the vendor the old and the new amount. When the rent went UP while automatic
 * payment was on, updateVendorBooth turned it off in the same write; this tells the vendor that and how to turn it on again, which is
 * how they accept the new amount. The organizer is told in-app that this booth is no longer charged automatically.
 * No stamp column: every change is news, and the caller only calls this when the amount really changed.
 */
export async function notifyVendorBoothFeeChanged(
  boothId: string,
  change: { oldFeeCents: number; newFeeCents: number; autoPayWasOn: boolean; soFar?: RentSoFar | null }
): Promise<BoothNotifyResult> {
  try {
    const booth = await loadBooth(boothId);
    if (!booth) return { sent: false, reason: 'Booth not found' };
    if (booth.deletedAt) return { sent: false, reason: 'Booth has been removed' };
    if (!booth.userId) return { sent: false, reason: 'Nobody has claimed this booth yet' };

    const oldFee = `$${(change.oldFeeCents / 100).toFixed(2)}`;
    const newFee = `$${(change.newFeeCents / 100).toFixed(2)}`;
    const wentUp = change.newFeeCents > change.oldFeeCents;
    const autoPayStopped = wentUp && change.autoPayWasOn;
    const marketName = booth.hub?.name || 'the market';
    const organizerName = booth.hub?.organizer?.businessName || 'The market organizer';
    const boothPath = `/vendor-booth/${booth.boothToken}`;
    const boothUrl = `${FRONTEND_URL}${boothPath}`;

    const whatNow = autoPayStopped
      ? `Auto-pay is off, so your card will not be charged for the new rent. To accept it, open your booth page and turn on auto-pay again. You will be asked for your card again. Rent for the days before that is not charged, so pay it to the organizer directly.`
      : change.autoPayWasOn
        ? `Auto-pay stays on and charges the new, lower amount from now on.`
        : `Nothing is charged automatically for this booth.`;

    await createNotification(
      booth.userId,
      'vendor_booth',
      `Rent for Booth ${booth.boothNumber} changed to ${newFee}`,
      `${organizerName} changed the monthly rent for Booth ${booth.boothNumber} at ${marketName} from ${oldFee} to ${newFee}. ${whatNow}`,
      boothPath,
      'OPERATIONAL'
    );

    const organizerUserId = booth.hub?.organizer?.userId;
    if (autoPayStopped && organizerUserId) {
      await createNotification(
        organizerUserId,
        'vendor_booth',
        `Rent auto-pay for Booth ${booth.boothNumber} is off`,
        `You raised the rent for Booth ${booth.boothNumber} from ${oldFee} to ${newFee}. ${booth.vendorName} has to turn auto-pay on again to accept it. Until then, collect this booth's rent directly.${soFarText(change.soFar)}`,
        `/organizer/hubs/${booth.hubId}/vendor-booths`,
        'OPERATIONAL'
      );
    }

    const vendorEmail = booth.user?.email || booth.vendorEmail;
    if (!vendorEmail) return { sent: false, reason: 'No vendor email on file' };

    const html = buildEmail({
      preheader: `The rent for Booth ${booth.boothNumber} at ${marketName} changed from ${oldFee} to ${newFee} a month.`,
      headline: `Your booth rent changed`,
      body: `<p>Hi ${escapeHtml(booth.vendorName)},</p>
        <p>${escapeHtml(organizerName)} changed the monthly rent for Booth ${escapeHtml(booth.boothNumber)} at ${escapeHtml(marketName)}.</p>
        <ul>
          <li>Old rent: ${oldFee}</li>
          <li>New rent: ${newFee}</li>
        </ul>
        <p>${whatNow}</p>
        <p>If you did not expect this change, contact ${escapeHtml(organizerName)}.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>
        <p>The FindA.Sale Team</p>`,
      ctaText: 'Open your booth page',
      ctaUrl: boothUrl,
    });
    return await deliverEmail(vendorEmail, `Rent for Booth ${booth.boothNumber} changed from ${oldFee} to ${newFee}`, html, 'rent-changed');
  } catch (error) {
    console.error(`[booth-lifecycle] notifyVendorBoothFeeChanged failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the rent change notification' };
  }
}

const pct = (n: number) => `${Number(n)}%`;

/**
 * 10. The market's share went down (at once), a waiting raise was taken back, or the share of a booth nobody has claimed yet
 * changed -> tell the vendor. Called only for a real change, so no stamp column.
 */
export async function notifyVendorBoothShareChanged(
  boothId: string,
  change: { kind: 'NOW' | 'WITHDRAWN'; from: number; to: number }
): Promise<BoothNotifyResult> {
  try {
    const booth = await loadBooth(boothId);
    if (!booth) return { sent: false, reason: 'Booth not found' };
    if (booth.deletedAt) return { sent: false, reason: 'Booth has been removed' };
    if (!booth.userId && !booth.inviteSentAt) return { sent: false, reason: 'Nobody has been invited to this booth yet' };

    const marketName = booth.hub?.name || 'the market';
    const organizerName = booth.hub?.organizer?.businessName || 'The market organizer';
    const boothPath = `/vendor-booth/${booth.boothToken}`;
    const boothUrl = `${FRONTEND_URL}${boothPath}`;
    const withdrawn = change.kind === 'WITHDRAWN';
    const title = withdrawn ? `The market share for Booth ${booth.boothNumber} stays ${pct(change.to)}` : `The market share for Booth ${booth.boothNumber} is now ${pct(change.to)}`;
    const what = withdrawn
      ? `${organizerName} took back the raise to ${pct(change.from)}. The share of sales at Booth ${booth.boothNumber} at ${marketName} stays ${pct(change.to)}.`
      : `${organizerName} changed the share of sales at Booth ${booth.boothNumber} at ${marketName} from ${pct(change.from)} to ${pct(change.to)}. ${booth.userId ? 'It counts for every sale from now on.' : 'You agree to it only when you claim the booth.'}`;

    if (booth.userId) await createNotification(booth.userId, 'vendor_booth', title, what, boothPath, 'OPERATIONAL');

    const vendorEmail = booth.user?.email || booth.vendorEmail;
    if (!vendorEmail) return { sent: false, reason: 'No vendor email on file', undeliverable: true };
    const html = buildEmail({
      preheader: what,
      headline: withdrawn ? 'The market share stays the same' : 'The market share for your booth changed',
      body: `<p>Hi ${escapeHtml(booth.vendorName)},</p>
        <p>${escapeHtml(what)}</p>
        <p>The share only comes out of sales that someone else checks out for you.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>
        <p>The FindA.Sale Team</p>`,
      ctaText: 'Open your booth page',
      ctaUrl: boothUrl,
    });
    return await deliverEmail(vendorEmail, title, html, 'share-changed');
  } catch (error) {
    console.error(`[booth-lifecycle] notifyVendorBoothShareChanged failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the share change notification' };
  }
}

/**
 * 11. The market's share is to go up -> tell the vendor, by mail and in-app. The raise starts 30 days after this mail went out, or
 * when the vendor accepts it. The start date is written only after the mail was handed over: with no mail, no days count, and the
 * daily sweep tries again. pendingRevenueShareTriedAt is claimed first, so two servers never send the same notice together.
 */
export async function sendShareRaiseNotice(boothId: string): Promise<BoothNotifyResult> {
  try {
    const booth = await loadBooth(boothId);
    if (!booth) return { sent: false, reason: 'Booth not found' };
    if (booth.deletedAt || !booth.userId) return { sent: false, reason: 'This booth has no vendor to tell' };
    const raise = booth.pendingRevenueSharePercent;
    if (raise == null || booth.pendingRevenueShareStartsAt) return { sent: false, reason: 'No raise is waiting for a notice' };

    const now = new Date();
    const thisRaise = { id: booth.id, pendingRevenueShareSetAt: booth.pendingRevenueShareSetAt, pendingRevenueShareStartsAt: null };
    const claim = await prisma.vendorBooth.updateMany({
      where: { ...thisRaise, OR: [{ pendingRevenueShareTriedAt: null }, { pendingRevenueShareTriedAt: { lt: new Date(now.getTime() - NOTICE_RETRY_MS) } }] },
      data: { pendingRevenueShareTriedAt: now },
    });
    if (claim.count !== 1) return { sent: false, reason: 'This notice is already being sent' };

    const startsAt = shareNoticeEnd(now);
    const startDate = formatRentDate(startsAt);
    const from = pct(booth.revenueSharePercent);
    const to = pct(raise);
    const marketName = booth.hub?.name || 'the market';
    const organizerName = booth.hub?.organizer?.businessName || 'The market organizer';
    const boothPath = `/vendor-booth/${booth.boothToken}`;
    const boothUrl = `${FRONTEND_URL}${boothPath}`;
    const title = `The market share for Booth ${booth.boothNumber} is to go up to ${to}`;
    const what = `${organizerName} is raising the share of sales at Booth ${booth.boothNumber} at ${marketName} from ${from} to ${to}.`;

    const vendorEmail = booth.user?.email || booth.vendorEmail;
    const result: BoothNotifyResult = vendorEmail
      ? await deliverEmail(
          vendorEmail,
          `The market share for Booth ${booth.boothNumber} goes from ${from} to ${to} on ${startDate}`,
          buildEmail({
            preheader: `${what} It starts on ${startDate}, or earlier if you accept it.`,
            headline: 'The market share for your booth is to go up',
            body: `<p>Hi ${escapeHtml(booth.vendorName)},</p>
        <p>${escapeHtml(what)}</p>
        <ul>
          <li>Share now: ${from}</li>
          <li>New share: ${to}</li>
          <li>Starts on: ${startDate}, or as soon as you accept it on your booth page</li>
        </ul>
        <p>Until then every sale keeps the ${from} share. The share only comes out of sales that someone else checks out for you.</p>
        <p>If you do not agree with this, talk to ${escapeHtml(organizerName)} before ${startDate}.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>
        <p>The FindA.Sale Team</p>`,
            ctaText: 'Open your booth page',
            ctaUrl: boothUrl,
          }),
          'share-raised'
        )
      : { sent: false, reason: 'No vendor email on file', undeliverable: true };

    if (!result.sent) {
      // In-app once, without a date: the 30 days have not started.
      if (!booth.pendingRevenueShareTriedAt) {
        await createNotification(booth.userId, 'vendor_booth', title, `${what} Nothing changes yet. You can accept it on your booth page.`, boothPath, 'OPERATIONAL');
      }
      return result;
    }

    // No row left to write means the raise was accepted, replaced or taken back while the mail went out.
    await prisma.vendorBooth.updateMany({ where: thisRaise, data: { pendingRevenueShareStartsAt: startsAt } });
    await createNotification(booth.userId, 'vendor_booth', title, `${what} It starts on ${startDate}, or earlier if you accept it on your booth page.`, boothPath, 'OPERATIONAL');
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] sendShareRaiseNotice failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the share notice' };
  }
}

/** Notices about a raise that did not go out are tried again once a day. */
export async function retryShareRaiseNotices(): Promise<void> {
  const booths = await prisma.vendorBooth.findMany({
    where: { pendingRevenueSharePercent: { not: null }, pendingRevenueShareStartsAt: null, deletedAt: null, userId: { not: null }, status: { in: ['PENDING', 'CONFIRMED'] } },
    select: { id: true },
  });
  for (const booth of booths) await sendShareRaiseNotice(booth.id);
}

/** 12. The vendor accepted a raise -> tell the hub organizer, in-app only. */
export async function notifyOrganizerShareAccepted(boothId: string, percent: number): Promise<BoothNotifyResult> {
  try {
    const booth = await loadBooth(boothId);
    const organizerUserId = booth?.hub?.organizer?.userId;
    if (!booth || !organizerUserId) return { sent: false, reason: 'This hub has no organizer account' };
    await createNotification(
      organizerUserId,
      'vendor_booth',
      `Booth ${booth.boothNumber} accepted the ${pct(percent)} share`,
      `${booth.vendorName} accepted the new share. It counts for every sale at Booth ${booth.boothNumber} from now on.`,
      `/organizer/hubs/${booth.hubId}/vendor-booths`,
      'OPERATIONAL'
    );
    return { sent: true };
  } catch (error) {
    console.error(`[booth-lifecycle] notifyOrganizerShareAccepted failed for booth ${boothId}:`, error);
    return { sent: false, reason: 'Could not send the notification' };
  }
}

/** Rent the organizer's missing Square connection holds up is charged at most this long after it was recorded. */
export const LATER_CHARGE_MAX_DAYS = 60;
export const laterChargeUntil = (recordedAt: Date): Date => new Date(recordedAt.getTime() + LATER_CHARGE_MAX_DAYS * 24 * 60 * 60 * 1000);

/** One rent charge with both sides' addresses, for the two notices below. */
async function loadRentCharge(chargeId: string) {
  return prisma.vendorBoothFeeCharge.findUnique({
    where: { id: chargeId },
    select: {
      id: true, amountCents: true, periodStart: true, periodEnd: true, coversFrom: true, status: true, createdAt: true,
      laterChargeNoticeAt: true, unpaidNoticeAt: true,
      vendorBooth: {
        select: {
          hubId: true, boothNumber: true, vendorName: true, vendorEmail: true, userId: true, boothToken: true, status: true, deletedAt: true,
          user: { select: { email: true } },
          hub: { select: { name: true, organizer: { select: { businessName: true, userId: true, user: { select: { email: true } } } } } },
        },
      },
    },
  });
}

/** Takes the one try per day at a rent notice. False when another server has it, or the row has moved on. */
async function claimRentNotice(chargeId: string, status: string, stampField: 'laterChargeNoticeAt' | 'unpaidNoticeAt'): Promise<boolean> {
  const now = new Date();
  const claim = await prisma.vendorBoothFeeCharge.updateMany({
    where: {
      id: chargeId,
      status,
      ...(stampField === 'unpaidNoticeAt' ? { unpaidNoticeAt: null } : { laterChargeNoticeAt: null }),
      OR: [{ noticeTriedAt: null }, { noticeTriedAt: { lt: new Date(now.getTime() - NOTICE_RETRY_MS) } }],
    },
    data: { noticeTriedAt: now },
  });
  return claim.count === 1;
}

/**
 * 13. Rent is due and the vendor's card is on file, but the organizer has not connected Square -> tell the vendor the amount and the
 * days, and that the card is charged for them once Square is connected. The retry sweep charges the row only once this mail went out
 * (laterChargeNoticeAt). The organizer hears that the rent waits for them.
 */
export async function notifyBoothRentChargedLater(chargeId: string): Promise<BoothNotifyResult> {
  try {
    const charge = await loadRentCharge(chargeId);
    if (!charge || charge.status !== 'PENDING_SQUARE_ONBOARDING' || charge.laterChargeNoticeAt) return { sent: false, reason: 'Nothing to tell' };
    if (!(await claimRentNotice(chargeId, charge.status, 'laterChargeNoticeAt'))) return { sent: false, reason: 'This notice is already being sent' };

    const booth = charge.vendorBooth;
    const amount = `$${(charge.amountCents / 100).toFixed(2)}`;
    const period = formatRentPeriod(charge.coversFrom ?? charge.periodStart, charge.periodEnd);
    const until = formatRentDate(laterChargeUntil(charge.createdAt));
    const marketName = booth.hub?.name || 'the market';
    const organizerName = booth.hub?.organizer?.businessName || 'The market organizer';
    const boothPath = `/vendor-booth/${booth.boothToken}`;
    const boothUrl = `${FRONTEND_URL}${boothPath}`;
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;

    const vendorEmail = booth.user?.email || booth.vendorEmail;
    if (!vendorEmail) return { sent: false, reason: 'No vendor email on file', undeliverable: true };
    const what = `The ${amount} rent for Booth ${booth.boothNumber} at ${marketName}, for ${period}, was not charged yet because ${organizerName} has not finished connecting Square.`;
    const next = `Once that is done we charge ${amount} for these days to the card you have on file, on ${until} at the latest.`;
    const result = await deliverEmail(
      vendorEmail,
      `Booth ${booth.boothNumber} rent of ${amount} will be charged later`,
      buildEmail({
        preheader: `${amount} for ${period} was not charged yet.`,
        headline: 'Your booth rent will be charged later',
        body: `<p>Hi ${escapeHtml(booth.vendorName)},</p>
        <p>${escapeHtml(what)}</p>
        <p>${next}</p>
        <p>If you do not want that, turn off auto-pay on your booth page and pay ${escapeHtml(organizerName)} directly.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>
        <p>The FindA.Sale Team</p>`,
        ctaText: 'Open your booth page',
        ctaUrl: boothUrl,
      }),
      'rent-later-vendor'
    );
    if (!result.sent) return result;

    await prisma.vendorBoothFeeCharge.update({ where: { id: chargeId }, data: { laterChargeNoticeAt: new Date() } });
    if (booth.userId) {
      await createNotification(booth.userId, 'vendor_booth', `Booth rent of ${amount} will be charged later`, `${what} ${next}`, boothPath, 'OPERATIONAL');
    }

    const organizerUserId = booth.hub?.organizer?.userId;
    const organizerEmail = booth.hub?.organizer?.user?.email;
    const waiting = `The ${amount} rent from ${booth.vendorName} for Booth ${booth.boothNumber}, for ${period}, could not be charged because your Square account is not connected.`;
    const todo = `Connect Square by ${until} and we charge it to the vendor's card. After that date, collect it directly.`;
    if (organizerUserId) {
      await createNotification(organizerUserId, 'vendor_booth', `Booth ${booth.boothNumber} rent waits for your Square account`, `${waiting} ${todo}`, boothsPath, 'OPERATIONAL');
    }
    if (organizerEmail) {
      await deliverEmail(
        organizerEmail,
        `Booth ${booth.boothNumber} rent waits for your Square account`,
        buildEmail({
          preheader: `${amount} for ${period} could not be charged.`,
          headline: `Booth ${booth.boothNumber} rent waits for your Square account`,
          body: `<p>Hi ${escapeHtml(booth.hub?.organizer?.businessName || 'there')},</p>
        <p>${escapeHtml(waiting)}</p>
        <p>${todo}</p>
        <p>If the vendor has already paid you, mark the rent as paid on your Vendor Booths page.</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
        <p>The FindA.Sale Team</p>`,
          ctaText: 'View Vendor Booths',
          ctaUrl: boothsUrl,
        }),
        'rent-later-organizer'
      );
    }
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyBoothRentChargedLater failed for charge ${chargeId}:`, error);
    return { sent: false, reason: 'Could not send the rent notice' };
  }
}

/**
 * 14. Rent that no card is charged for: no automatic payment that month, or automatic payment ended before it was charged -> tell
 * the vendor and the organizer once which days and how much are unpaid. The organizer marks it as paid by hand.
 */
export async function notifyBoothRentUnpaid(chargeId: string): Promise<BoothNotifyResult> {
  try {
    const charge = await loadRentCharge(chargeId);
    if (!charge || !['UNPAID', 'PENDING_PAYMENT_METHOD'].includes(charge.status) || charge.unpaidNoticeAt) return { sent: false, reason: 'Nothing to tell' };
    if (!(await claimRentNotice(chargeId, charge.status, 'unpaidNoticeAt'))) return { sent: false, reason: 'This notice is already being sent' };

    const booth = charge.vendorBooth;
    const amount = `$${(charge.amountCents / 100).toFixed(2)}`;
    const period = formatRentPeriod(charge.coversFrom ?? charge.periodStart, charge.periodEnd);
    const marketName = booth.hub?.name || 'the market';
    const organizerName = booth.hub?.organizer?.businessName || 'the market organizer';
    const boothPath = `/vendor-booth/${booth.boothToken}`;
    const boothUrl = `${FRONTEND_URL}${boothPath}`;
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;

    // An ended booth has no page to open any more.
    const running = booth.status === 'CONFIRMED' && !booth.deletedAt;
    const toVendor = `The ${amount} rent for Booth ${booth.boothNumber} at ${marketName}, for ${period}, has not been paid through FindA.Sale. We will not charge a card for it. Please pay ${organizerName} directly.`;
    const vendorEmail = booth.user?.email || booth.vendorEmail;
    const result: BoothNotifyResult = vendorEmail
      ? await deliverEmail(
          vendorEmail,
          `Booth ${booth.boothNumber} rent of ${amount} is unpaid`,
          buildEmail({
            preheader: `${amount} for ${period} is unpaid.`,
            headline: 'Booth rent to pay directly',
            body: `<p>Hi ${escapeHtml(booth.vendorName)},</p>
        <p>${escapeHtml(toVendor)}</p>
        <p>If you already paid, ask ${escapeHtml(organizerName)} to mark it as paid.</p>
        ${running ? `<p>If the button does not work, copy this link into your browser:<br />${boothUrl}</p>` : ''}
        <p>The FindA.Sale Team</p>`,
            ...(running ? { ctaText: 'Open your booth page', ctaUrl: boothUrl } : {}),
          }),
          'rent-unpaid-vendor'
        )
      : { sent: false, reason: 'No vendor email on file', undeliverable: true };
    // Nothing is stamped, so the daily sweep tries again. An address we may never write to is not worth waiting for.
    if (!result.sent && !result.undeliverable) return result;

    await prisma.vendorBoothFeeCharge.update({ where: { id: chargeId }, data: { unpaidNoticeAt: new Date() } });
    if (booth.userId) await createNotification(booth.userId, 'vendor_booth', `Booth rent of ${amount} is unpaid`, toVendor, running ? boothPath : undefined, 'OPERATIONAL');

    const organizerUserId = booth.hub?.organizer?.userId;
    const organizerEmail = booth.hub?.organizer?.user?.email;
    const toOrganizer = `The ${amount} rent from ${booth.vendorName} for Booth ${booth.boothNumber}, for ${period}, was not paid automatically, and no card will be charged for it. Collect it directly, then mark it as paid on your Vendor Booths page.`;
    if (organizerUserId) {
      await createNotification(organizerUserId, 'vendor_booth', `Booth ${booth.boothNumber} rent of ${amount} is unpaid`, toOrganizer, boothsPath, 'OPERATIONAL');
    }
    if (organizerEmail) {
      await deliverEmail(
        organizerEmail,
        `Booth ${booth.boothNumber} rent of ${amount} is unpaid`,
        buildEmail({
          preheader: `${amount} for ${period} was not paid automatically.`,
          headline: `Booth ${booth.boothNumber} rent to collect directly`,
          body: `<p>Hi ${escapeHtml(booth.hub?.organizer?.businessName || 'there')},</p>
        <p>${escapeHtml(toOrganizer)}</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
        <p>The FindA.Sale Team</p>`,
          ctaText: 'View Vendor Booths',
          ctaUrl: boothsUrl,
        }),
        'rent-unpaid-organizer'
      );
    }
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyBoothRentUnpaid failed for charge ${chargeId}:`, error);
    return { sent: false, reason: 'Could not send the rent notice' };
  }
}

/**
 * 15. A rent payment got no answer from Square, and Square cannot be asked about it any more because the organizer's Square account is
 * disconnected or another one now -> tell the organizer once, so the row does not stay open unnoticed. Nothing is charged meanwhile.
 * noticeTriedAt is the "told" mark while the row is PROCESSING; every change to another status clears or replaces it.
 */
export async function notifyBoothRentUnanswered(chargeId: string): Promise<BoothNotifyResult> {
  try {
    const charge = await loadRentCharge(chargeId);
    if (!charge || charge.status !== 'PROCESSING') return { sent: false, reason: 'Nothing to tell' };
    const triedAt = new Date();
    const claim = await prisma.vendorBoothFeeCharge.updateMany({ where: { id: chargeId, status: 'PROCESSING', noticeTriedAt: null }, data: { noticeTriedAt: triedAt } });
    if (claim.count !== 1) return { sent: false, reason: 'Already told' };

    const booth = charge.vendorBooth;
    const amount = `$${(charge.amountCents / 100).toFixed(2)}`;
    const period = formatRentPeriod(charge.coversFrom ?? charge.periodStart, charge.periodEnd);
    const boothsPath = `/organizer/hubs/${booth.hubId}/vendor-booths`;
    const boothsUrl = `${FRONTEND_URL}${boothsPath}`;
    const what = `We sent a ${amount} charge to the card of ${booth.vendorName} for the rent of Booth ${booth.boothNumber}, for ${period}. Square never told us whether it went through, and we cannot ask any more because your Square account changed or is not connected.`;
    const todo = `Connect the Square account you had then and we look it up ourselves. Or look for it in that account's payments: if it is there, or once ${booth.vendorName} has paid you directly, mark the rent as paid on your Vendor Booths page.`;

    const organizerUserId = booth.hub?.organizer?.userId;
    const organizerEmail = booth.hub?.organizer?.user?.email;
    const result: BoothNotifyResult = organizerEmail
      ? await deliverEmail(
          organizerEmail,
          `Please check the ${amount} rent payment for Booth ${booth.boothNumber}`,
          buildEmail({
            preheader: `Square did not tell us whether ${amount} for ${period} went through.`,
            headline: 'A rent payment to check',
            body: `<p>Hi ${escapeHtml(booth.hub?.organizer?.businessName || 'there')},</p>
        <p>${escapeHtml(what)}</p>
        <p>${escapeHtml(todo)}</p>
        <p>If the button does not work, copy this link into your browser:<br />${boothsUrl}</p>
        <p>The FindA.Sale Team</p>`,
            ctaText: 'View Vendor Booths',
            ctaUrl: boothsUrl,
          }),
          'rent-unanswered-organizer'
        )
      : { sent: false, reason: 'No organizer email on file', undeliverable: true };
    if (!result.sent && !result.undeliverable) {
      // The next daily sweep tries again.
      await prisma.vendorBoothFeeCharge.updateMany({ where: { id: chargeId, status: 'PROCESSING', noticeTriedAt: triedAt }, data: { noticeTriedAt: null } });
      return result;
    }
    if (organizerUserId) {
      await createNotification(organizerUserId, 'vendor_booth', `Please check the ${amount} rent payment for Booth ${booth.boothNumber}`, `${what} ${todo}`, boothsPath, 'OPERATIONAL');
    }
    return result;
  } catch (error) {
    console.error(`[booth-lifecycle] notifyBoothRentUnanswered failed for charge ${chargeId}:`, error);
    return { sent: false, reason: 'Could not send the rent notice' };
  }
}
