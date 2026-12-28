/** Listing claims made with the form: what an admin's answer does (services/claimRequestService.ts). */
var mockPrisma: any;
jest.mock('../lib/prisma', () => {
  mockPrisma = {
    claimRequest: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn((a: any) => ['claim', a]), updateMany: jest.fn() },
    user: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn((a: any) => ['user', a]) },
    organizer: { update: jest.fn((a: any) => ['organizer', a]) },
    $transaction: jest.fn(),
  };
  return { prisma: mockPrisma };
});
const mockSend = jest.fn();
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: unknown[]) => mockSend(...a) } } }));
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn() }));

import { approveClaim, claimProof, finishApprovedClaim, listClaims, rejectClaim } from '../services/claimRequestService';

const claim = (over: Record<string, unknown> = {}, organizer: Record<string, unknown> = {}) => ({
  id: 'claim-1', status: 'PENDING', claimantEmail: 'pat@example.com', claimantName: 'Pat', emailVerifiedAt: new Date(), ...over,
  organizer: { id: 'org-1', businessName: 'Smith <b>Sales</b>', isClaimed: false, claimStatus: 'UNCLAIMED', user: { email: 'ghost@system.example' }, ...organizer },
});
const account = (over: Record<string, unknown> = {}) => ({
  id: 'user-1', email: 'pat@example.com', roles: ['USER'], emailVerified: true, suspendedAt: null, organizer: null, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockSend.mockResolvedValue({ sent: true });
  mockPrisma.$transaction.mockResolvedValue([]);
  mockPrisma.claimRequest.findUnique.mockResolvedValue(claim());
  mockPrisma.user.findFirst.mockResolvedValue(account());
});

it('hands the listing to the confirmed account with that address and mails it', async () => {
  expect(await approveClaim('claim-1', 'admin-1')).toMatchObject({ status: 200, handedOver: true, organizerId: 'org-1' });
  expect(mockPrisma.$transaction.mock.calls[0][0]).toHaveLength(3);
  expect(mockPrisma.claimRequest.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'claim-1', status: 'PENDING' } }));
  expect(mockPrisma.organizer.update.mock.calls[0][0]).toMatchObject({ where: { id: 'org-1', isClaimed: false }, data: { userId: 'user-1', claimStatus: 'CLAIMED', verificationStatus: 'VERIFIED' } });
  expect(mockPrisma.user.update.mock.calls[0][0].data.roles).toEqual(['USER', 'ORGANIZER']);
  expect(mockSend.mock.calls[0][0]).toMatchObject({ to: 'pat@example.com', html: expect.stringContaining('/organizer/dashboard') });
  expect(mockSend.mock.calls[0][0].html).not.toContain('<b>Sales');
});

it.each([['no account', null], ['an unconfirmed account', account({ emailVerified: false })]])('with %s, only approves and mails the link', async (_what, user) => {
  mockPrisma.user.findFirst.mockResolvedValue(user);
  expect(await approveClaim('claim-1', 'admin-1')).toMatchObject({ status: 200, handedOver: false });
  expect(mockPrisma.organizer.update).not.toHaveBeenCalled();
  expect(mockSend.mock.calls[0][0].html).toContain('/register?claim=org-1');
});

it.each([
  ['answered before', claim({ status: 'APPROVED' }), account()],
  ['address not confirmed', claim({ emailVerifiedAt: null }), account()],
  ['listing claimed', claim({}, { isClaimed: true }), account()],
  ['listing opted out', claim({}, { claimStatus: 'OPTED_OUT' }), account()],
  ['the directory account', claim({}, { user: { email: 'system-scraper@finda.sale' } }), account()],
  ['account suspended', claim(), account({ suspendedAt: new Date() })],
  ['account has a profile', claim(), account({ organizer: { id: 'org-2' } })],
])('refuses and writes nothing: %s', async (_what, c, user) => {
  mockPrisma.claimRequest.findUnique.mockResolvedValue(c);
  mockPrisma.user.findFirst.mockResolvedValue(user);
  expect((await approveClaim('claim-1', 'admin-1')).status).toBe(409);
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  expect(mockSend).not.toHaveBeenCalled();
});

it('rejects a waiting claim once', async () => {
  mockPrisma.claimRequest.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
  expect((await rejectClaim('claim-1', 'admin-1')).status).toBe(200);
  expect((await rejectClaim('claim-1', 'admin-1')).status).toBe(409);
});

it('finishes an approved claim when the address is confirmed, and only then', async () => {
  mockPrisma.claimRequest.findFirst.mockResolvedValue({ organizerId: 'org-1' });
  mockPrisma.user.findUnique.mockResolvedValue(account({ emailVerified: false }));
  expect(await finishApprovedClaim('user-1')).toBeNull();
  mockPrisma.user.findUnique.mockResolvedValue(account({ organizer: { id: 'org-2' } }));
  expect(await finishApprovedClaim('user-1')).toBeNull();
  mockPrisma.user.findUnique.mockResolvedValue(account());
  expect(await finishApprovedClaim('user-1')).toBe('org-1');
  mockPrisma.claimRequest.findFirst.mockRejectedValue(new Error('down'));
  expect(await finishApprovedClaim('user-1')).toBeNull();
});

it('lists claims without their link tokens or the contact details used for the proof', async () => {
  const { organizer, ...row } = claim({ verificationToken: undefined });
  mockPrisma.claimRequest.findMany.mockResolvedValue([{ ...row, organizer: { ...organizer, website: 'https://www.example.com', scrapedEmail: 'x@example.net', contactEmail: null } }]);
  const [first] = await listClaims('PENDING');
  expect(first.proof).toBe('email_domain_match');
  expect(first.organizer).toEqual({ id: 'org-1', businessName: 'Smith <b>Sales</b>', isClaimed: false });
  expect(mockPrisma.claimRequest.findMany.mock.calls[0][0].select).not.toHaveProperty('verificationToken');
});

it.each([
  ['owner@smithsales.example', 'email_domain_match'], ['Smith@Gmail.com', 'email_on_file'], ['other@gmail.com', null], [undefined, null],
])('claimProof %s', (email, proof) => {
  expect(claimProof(email, { website: 'www.smithsales.example', scrapedEmail: 'smith@gmail.com', contactEmail: null })).toBe(proof);
});
