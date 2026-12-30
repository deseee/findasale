/**
 * claimReview.ts: tells the admins about something that waits for their look, such as a listing claim.
 */
import { prisma } from './prisma';
import { createNotification } from './notificationService';

// Security fix (2026-11-04, #9): the singleton system organizer that every unattributed scraped sale
// hangs off (services/scraper/index.ts getOrCreateSystemOrganizer, this user's email, business name
// "FindA.Sale Directory"). It is isClaimed:false like a ghost listing, but claiming it would hand the
// claimant every one of those sales and break scraper ingestion, so it is never claimable.
export const SYSTEM_SCRAPER_EMAIL = 'system-scraper@finda.sale';

/** In-app notice to every admin. Never throws: what it is about is already saved. */
export async function tellAdmins(notice: { title: string; body: string; link: string; type?: string }): Promise<void> {
  try {
    const admins = await prisma.user.findMany({
      where: { OR: [{ roles: { has: 'ADMIN' } }, { role: 'ADMIN' }], deletedAt: null },
      select: { id: true },
    });
    await Promise.all(
      admins.map((admin) => createNotification({ userId: admin.id, type: 'listing_claim_review', channel: 'OPERATIONAL', ...notice }))
    );
  } catch (err) {
    console.error('[claimReview] could not notify admins:', err);
  }
}

/** A signed-in person took a listing and we could not match them to the business. */
export const notifyAdminsOfClaim = (businessName: string): Promise<void> => tellAdmins({
  title: 'A claimed listing is not verified yet',
  body: `Someone with a confirmed email address claimed "${businessName}", and it does not match the business's own address.`,
  link: '/admin/verification',
});

/** A claim made with the form has a confirmed address and waits for an answer. */
export const notifyAdminsOfClaimRequest = (businessName: string): Promise<void> => tellAdmins({
  title: 'A listing claim is waiting for your answer',
  body: `Someone confirmed their email address and asks for "${businessName}".`,
  link: '/admin/claims',
});
