/**
 * claimReview.ts: tells the admins about a claimed listing whose new owner we could not match to the business.
 */
import { prisma } from './prisma';
import { createNotification } from './notificationService';

/** In-app notice to every admin. Never throws: the claim is already saved. */
export async function notifyAdminsOfClaim(businessName: string): Promise<void> {
  try {
    const admins = await prisma.user.findMany({
      where: { OR: [{ roles: { has: 'ADMIN' } }, { role: 'ADMIN' }], deletedAt: null },
      select: { id: true },
    });
    await Promise.all(
      admins.map((admin) =>
        createNotification({
          userId: admin.id,
          type: 'listing_claim_review',
          title: 'A claimed listing is not verified yet',
          body: `Someone with a confirmed email address claimed "${businessName}", and it does not match the business's own address.`,
          link: '/admin/signup-funnel',
          channel: 'OPERATIONAL',
        })
      )
    );
  } catch (err) {
    console.error('[claimReview] could not notify admins:', err);
  }
}
