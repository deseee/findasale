/**
 * claimRequestService.ts: business listings claimed with the form (POST /organizers/:id/claim), and an admin's answer.
 *
 * Approving hands the listing to the account that has the claim's confirmed email address. When there is no such account
 * yet, the claim stays approved for that address, the person is mailed a link, and the listing is handed over the moment
 * a confirmed account with that address exists: on email verification (finishApprovedClaim) or by the signed-in claim
 * route, which asks approvedClaimFor(). Until then nobody else can claim it, for RESERVED_FOR.
 */
import { prisma } from '../lib/prisma';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { isFreeMailDomain } from '../lib/freeMailDomains';
import { SYSTEM_SCRAPER_EMAIL } from '../lib/claimReview';
import { normalizeEmailInput } from '../utils/authSecurity';
import { BUSINESS_NAME_MAX_LENGTH } from '../utils/businessName';
import { escapeHtml, sanitizeHeaderText } from '../utils/htmlEscape';

const RESERVED_FOR = 30 * 24 * 60 * 60 * 1000;
const CLOSED = ['CLAIMED', 'OPTED_OUT'];

export interface ClaimAnswer { status: number; message: string; organizerId?: string; handedOver?: boolean }
interface BusinessContacts { website: string | null; scrapedEmail: string | null; contactEmail: string | null }

/** The domain of an email address or website, without "www.". */
function domainOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const raw = value.includes('@') ? value.split('@').pop()! : value;
    const host = new URL(raw.startsWith('http') ? raw : `http://${raw}`).hostname.toLowerCase();
    return (host.startsWith('www.') ? host.slice(4) : host) || null;
  } catch {
    return null;
  }
}

/**
 * What ties an email address to the business: it is at the business's own domain, or is the very address on file.
 * A free mail domain (lib/freeMailDomains.ts) on its own proves nothing.
 */
export function claimProof(email: string | null | undefined, business: BusinessContacts): 'email_domain_match' | 'email_on_file' | null {
  const address = normalizeEmailInput(email);
  const domain = domainOf(address);
  if (!address || !domain) return null;
  if (!isFreeMailDomain(domain) && [business.website, business.scrapedEmail, business.contactEmail].some((v) => domainOf(v) === domain)) return 'email_domain_match';
  return [business.scrapedEmail, business.contactEmail].some((v) => normalizeEmailInput(v) === address) ? 'email_on_file' : null;
}

/** The address an admin approved for this listing and that has not taken it yet, if any. */
export async function approvedClaimFor(organizerId: string): Promise<string | null> {
  const claim = await prisma.claimRequest.findFirst({
    where: { organizerId, status: 'APPROVED', reviewedAt: { gte: new Date(Date.now() - RESERVED_FOR) } },
    orderBy: { reviewedAt: 'desc' },
    select: { claimantEmail: true },
  });
  return claim ? normalizeEmailInput(claim.claimantEmail) ?? null : null;
}

export async function listClaims(status?: string) {
  const claims = await prisma.claimRequest.findMany({
    where: status ? { status } : {},
    select: {
      id: true, claimantName: true, claimantEmail: true, message: true, status: true, createdAt: true, emailVerifiedAt: true, reviewedAt: true,
      organizer: { select: { id: true, businessName: true, isClaimed: true, website: true, scrapedEmail: true, contactEmail: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 300,
  });
  return claims.map(({ organizer, ...claim }) => ({
    ...claim,
    proof: claimProof(claim.claimantEmail, organizer),
    organizer: { id: organizer.id, businessName: organizer.businessName, isClaimed: organizer.isClaimed },
  }));
}

const handOver = (organizerId: string, user: { id: string; roles: string[] }) => [
  prisma.organizer.update({
    where: { id: organizerId, isClaimed: false, claimStatus: { notIn: ['CLAIMED', 'OPTED_OUT'] } },
    data: {
      isClaimed: true, isUnmanagedListing: false, isHiddenFromDirectory: false, claimStatus: 'CLAIMED', userId: user.id,
      verificationStatus: 'VERIFIED', verificationSource: 'admin_approved', verifiedAt: new Date(),
    },
  }),
  prisma.user.update({ where: { id: user.id }, data: { roles: [...new Set([...(user.roles.length ? user.roles : ['USER']), 'ORGANIZER'])] } }),
];

async function mailApproval(claim: { claimantEmail: string; claimantName: string }, organizer: { id: string; businessName: string }, handedOver: boolean): Promise<void> {
  const site = process.env.FRONTEND_URL || 'https://finda.sale';
  const name = sanitizeHeaderText(organizer.businessName, BUSINESS_NAME_MAX_LENGTH);
  const link = handedOver ? `${site}/organizer/dashboard` : `${site}/register?claim=${encodeURIComponent(organizer.id)}`;
  const next = handedOver
    ? 'It is in your account now. Sign in to manage it:'
    : 'Create your free account with this same email address, or sign in if you have one, and verify the address. The listing is then yours:';
  try {
    const result = await transactionalEmailService.emails.send({
      from: process.env.RESEND_FROM_EMAIL || 'FindA.Sale <noreply@finda.sale>',
      to: claim.claimantEmail,
      subject: `Your claim for ${name} is approved`,
      jobName: 'organizerClaimApproved',
      html: `
        <p>Hi ${escapeHtml(sanitizeHeaderText(claim.claimantName, 100))},</p>
        <p>We approved your claim for <strong>${escapeHtml(name)}</strong>. ${next}</p>
        <p><a href="${link}">${link}</a></p>
        <p>Questions? Write to support@finda.sale.</p>
      `,
    });
    if (result && !result.sent) console.warn(`[claims] approval mail not sent (${result.reason})`);
  } catch (err) {
    console.error('[claims] approval mail failed:', err);
  }
}

export async function approveClaim(claimId: string, adminId: string): Promise<ClaimAnswer> {
  const claim = await prisma.claimRequest.findUnique({
    where: { id: claimId },
    include: { organizer: { select: { id: true, businessName: true, isClaimed: true, claimStatus: true, user: { select: { email: true } } } } },
  });
  if (!claim) return { status: 404, message: 'Claim not found' };
  const { organizer } = claim;
  if (claim.status !== 'PENDING') return { status: 409, message: 'This claim was already answered.' };
  if (!claim.emailVerifiedAt) return { status: 409, message: 'This person has not confirmed their email address yet.' };
  if (organizer.isClaimed || CLOSED.includes(organizer.claimStatus) || organizer.user?.email?.toLowerCase() === SYSTEM_SCRAPER_EMAIL) {
    return { status: 409, message: 'This listing was already claimed, or its owner asked us not to list it.' };
  }

  const user = await prisma.user.findFirst({
    where: { email: { equals: claim.claimantEmail, mode: 'insensitive' }, deletedAt: null },
    select: { id: true, roles: true, emailVerified: true, suspendedAt: true, organizer: { select: { id: true } } },
  });
  if (user?.suspendedAt) return { status: 409, message: 'The account with this address is suspended.' };
  if (user?.organizer) return { status: 409, message: 'The account with this address already has a business profile. The two have to be joined by hand.' };

  const owner = user?.emailVerified ? user : null;
  try {
    await prisma.$transaction([
      prisma.claimRequest.update({ where: { id: claim.id, status: 'PENDING' }, data: { status: 'APPROVED', reviewedAt: new Date(), reviewedBy: adminId } }),
      ...(owner ? handOver(organizer.id, owner) : []),
    ]);
  } catch (err: any) {
    if (err?.code === 'P2025' || err?.code === 'P2002') return { status: 409, message: 'This claim or listing changed in the meantime. Reload the page.' };
    throw err;
  }
  void mailApproval(claim, organizer, Boolean(owner));
  return {
    status: 200, organizerId: organizer.id, handedOver: Boolean(owner),
    message: owner ? 'Approved. The listing is in their account now, and we emailed them.' : 'Approved. We emailed them a link to create an account; the listing is theirs once they do.',
  };
}

export async function rejectClaim(claimId: string, adminId: string): Promise<ClaimAnswer> {
  const { count } = await prisma.claimRequest.updateMany({
    where: { id: claimId, status: 'PENDING' },
    data: { status: 'REJECTED', reviewedAt: new Date(), reviewedBy: adminId },
  });
  return count ? { status: 200, message: 'Claim rejected' } : { status: 409, message: 'This claim was already answered.' };
}

/** Called once an account's email address is confirmed: hands it the listing an admin approved for that address. Never throws. */
export async function finishApprovedClaim(userId: string): Promise<string | null> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, roles: true, emailVerified: true, suspendedAt: true, organizer: { select: { id: true } } },
    });
    if (!user?.emailVerified || user.suspendedAt || user.organizer) return null;
    const claim = await prisma.claimRequest.findFirst({
      where: {
        claimantEmail: user.email.toLowerCase(), status: 'APPROVED', reviewedAt: { gte: new Date(Date.now() - RESERVED_FOR) },
        organizer: { isClaimed: false, claimStatus: { notIn: CLOSED } },
      },
      orderBy: { reviewedAt: 'desc' },
      select: { organizerId: true },
    });
    if (!claim) return null;
    await prisma.$transaction(handOver(claim.organizerId, user));
    return claim.organizerId;
  } catch (err) {
    console.error('[claims] could not finish an approved claim:', err);
    return null;
  }
}
