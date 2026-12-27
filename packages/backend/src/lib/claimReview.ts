/**
 * claimReview.ts: a claim on an unclaimed listing that a person has to look at before anything changes hands.
 *
 * Both claim routes (the form and the signed-in claim) leave the same row: ClaimRequest, status PENDING. A row with
 * emailVerifiedAt set is what the admin signup-funnel page counts as waiting for review.
 */
import { prisma } from './prisma';
import { createNotification } from './notificationService';

/** Leaves (or refreshes) the signed-in person's open claim on a listing. Returns true when a new one was created. */
export async function openSignedInClaim(input: {
  organizerId: string;
  userId: string;
  email: string;
  name: string | null | undefined;
}): Promise<boolean> {
  const claimantEmail = input.email.trim().toLowerCase();
  const open = await prisma.claimRequest.findFirst({
    where: { organizerId: input.organizerId, claimantEmail, status: { in: ['PENDING', 'VERIFIED'] } },
    select: { id: true, emailVerifiedAt: true },
  });
  if (open) {
    // They used the form earlier without opening the mailed link; signing in with that address settles it.
    if (!open.emailVerifiedAt) {
      await prisma.claimRequest.update({ where: { id: open.id }, data: { emailVerifiedAt: new Date() } });
    }
    return false;
  }
  await prisma.claimRequest.create({
    data: {
      organizerId: input.organizerId,
      claimantEmail,
      claimantName: (input.name ?? '').trim().slice(0, 100) || claimantEmail,
      message: `Signed-in claim from account ${input.userId}. The email domain does not match the business.`,
      status: 'PENDING',
      emailVerifiedAt: new Date(),
    },
  });
  return true;
}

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
          title: 'A listing claim needs review',
          body: `Someone with a confirmed email address asked to claim "${businessName}".`,
          link: '/admin/signup-funnel',
          channel: 'OPERATIONAL',
        })
      )
    );
  } catch (err) {
    console.error('[claimReview] could not notify admins:', err);
  }
}
