/**
 * Claiming an unclaimed listing (2026-12-27).
 *
 * WHAT THIS PROVES
 *   - POST /organizers/:id/claim-oauth needs a confirmed address; the listing is marked verified only for an address at the
 *     business's own domain or the very address on file, otherwise the admins are told; an opted-out listing cannot be claimed
 *   - a free mail address never counts as a business domain, even when it is the domain on file
 *   - POST /organizers/:id/claim escapes and caps what the visitor typed, and mails at most 5 times an hour per visitor
 *     and twice a day per recipient
 *
 * Real express + express-rate-limit (in-memory store); Prisma, the mailer and unrelated controllers are mocked.
 */
var mockPrisma: any;
var mockUser: any;
const mockSend = jest.fn();
const mockNotify = jest.fn();
jest.mock('../index', () => {
  mockPrisma = {
    $transaction: jest.fn(),
    organizer: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    user: { update: jest.fn(), findMany: jest.fn() },
    claimRequest: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  };
  return { __esModule: true, prisma: mockPrisma };
});
jest.mock('../lib/prisma', () => ({ __esModule: true, get prisma() { return mockPrisma; } }));

function mockModule() {
  const pass = (_req: any, _res: any, next?: any) => (typeof next === 'function' ? next() : undefined);
  return new Proxy({ __esModule: true } as any, {
    get: (obj, prop) => (typeof prop === 'symbol' ? undefined : prop in obj ? obj[prop] : (obj[prop] = pass)),
  });
}
jest.mock('../middleware/auth', () => {
  const pass = (_req: any, _res: any, next: any) => next();
  return {
    authenticate: (req: any, _res: any, next: any) => { req.user = mockUser; next(); },
    optionalAuthenticate: pass, checkTierLapse: pass, requireOrganizer: pass, requireAdmin: pass,
  };
});
jest.mock('../middleware/requireTier', () => ({ requireTier: () => (_req: any, _res: any, next: any) => next() }));
jest.mock('../controllers/csvExportController', () => mockModule());
jest.mock('../controllers/donationController', () => mockModule());
jest.mock('../controllers/exportController', () => mockModule());
jest.mock('../controllers/extensionController', () => mockModule());
jest.mock('../controllers/facebookRelistController', () => mockModule());
jest.mock('../controllers/labelComposerController', () => mockModule());
jest.mock('../controllers/performanceController', () => mockModule());
jest.mock('../controllers/platformStatsController', () => mockModule());
jest.mock('../controllers/posTiersController', () => mockModule());
jest.mock('../controllers/printKitController', () => mockModule());
jest.mock('../controllers/watermarkController', () => mockModule());
jest.mock('../lib/publicSaleGate', () => mockModule());
jest.mock('../lib/saleLocationPrivacy', () => mockModule());
jest.mock('../lib/saleProFeatures', () => mockModule());
jest.mock('../services/facebookMarketplaceEmailSoldDetection', () => mockModule());
jest.mock('../services/organizerEmailForwardingService', () => mockModule());
jest.mock('../services/organizerFollowService', () => mockModule());
jest.mock('../services/referralService', () => mockModule());
jest.mock('../utils/audienceAccess', () => mockModule());
jest.mock('../services/suppressionService', () => ({ suppressionService: { isSuppressed: jest.fn().mockResolvedValue(false) } }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: unknown[]) => mockSend(...a) } } }));
jest.mock('../lib/notificationService', () => ({ createNotification: (...a: unknown[]) => mockNotify(...a) }));

import http from 'http';
import express from 'express';
import organizersRouter from '../routes/organizers';
import { isFreeMailDomain } from '../lib/freeMailDomains';

let server: http.Server;
let base = '';
let ip = 0;

beforeAll(async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/organizers', organizersRouter);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });

async function post(path: string, body: unknown = {}, from = `192.0.2.${++ip}`) {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': from },
    body: JSON.stringify(body),
  });
  const json: any = await r.json().catch(() => ({}));
  await new Promise((done) => setImmediate(done)); // the mail and the admin notice are not awaited by the handler
  return { status: r.status, json };
}

const listing = (over: Record<string, unknown> = {}) => ({
  id: 'org-1', businessName: 'Smith Estate Sales', isClaimed: false, claimStatus: 'UNCLAIMED',
  website: 'https://www.smithsales.example/contact', scrapedEmail: null, contactEmail: null,
  user: { email: 'ghost@system.example' }, ...over,
});

beforeEach(() => {
  mockUser = { id: 'u1', email: 'owner@smithsales.example', name: 'Owner', roles: ['USER'], emailVerified: true };
  mockPrisma.$transaction.mockReset().mockResolvedValue([]);
  mockPrisma.organizer.findUnique.mockReset().mockResolvedValue(listing());
  mockPrisma.organizer.findFirst.mockReset().mockResolvedValue(null);
  mockPrisma.organizer.update.mockReset();
  mockPrisma.user.findMany.mockReset().mockResolvedValue([{ id: 'admin-1' }]);
  mockPrisma.claimRequest.findFirst.mockReset().mockResolvedValue(null);
  mockPrisma.claimRequest.create.mockReset().mockResolvedValue({ id: 'claim-1' });
  mockPrisma.claimRequest.update.mockReset().mockResolvedValue({});
  mockSend.mockReset().mockResolvedValue({ sent: true });
  mockNotify.mockReset().mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('POST /organizers/:id/claim-oauth', () => {
  it('hands the listing to a verified address at the business domain', async () => {
    const res = await post('/organizers/org-1/claim-oauth');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ success: true, organizerId: 'org-1', verified: true });
    expect(mockPrisma.organizer.update.mock.calls[0][0].data).toMatchObject({ userId: 'u1', claimStatus: 'CLAIMED', verificationStatus: 'VERIFIED' });
  });

  it('refuses an unverified address, also at the business domain', async () => {
    mockUser.emailVerified = false;
    const res = await post('/organizers/org-1/claim-oauth');
    expect(res.status).toBe(403);
    expect(res.json.error).toBe('EMAIL_NOT_VERIFIED');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('lets any other confirmed address claim, marks the listing unverified, and tells the admins', async () => {
    mockUser.email = 'Someone@other.example';
    const res = await post('/organizers/org-1/claim-oauth');
    expect([res.status, res.json]).toEqual([200, { success: true, organizerId: 'org-1', verified: false }]);
    expect(mockPrisma.organizer.update.mock.calls[0][0].data).toMatchObject({ userId: 'u1', verificationStatus: 'PENDING', verificationSource: 'self_attested_unverified' });
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'admin-1', type: 'listing_claim_review' }));
  });

  it('a free mail domain on file verifies nobody but the very address on file', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue(listing({ website: null, scrapedEmail: 'Smith@ymail.com' }));
    mockUser.email = 'someone@ymail.com';
    expect((await post('/organizers/org-1/claim-oauth')).json.verified).toBe(false);
    mockUser.email = 'smith@ymail.com';
    expect((await post('/organizers/org-1/claim-oauth')).json.verified).toBe(true);
    expect(mockPrisma.organizer.update.mock.calls[1][0].data).toMatchObject({ verificationStatus: 'VERIFIED', verificationSource: 'email_on_file' });
  });

  it('keeps a listing for the address an admin approved, and hands it to that one verified', async () => {
    mockPrisma.claimRequest.findFirst.mockResolvedValue({ claimantEmail: 'approved@other.example' });
    expect((await post('/organizers/org-1/claim-oauth')).status).toBe(409);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    mockUser.email = 'Approved@other.example';
    expect((await post('/organizers/org-1/claim-oauth')).json).toEqual({ success: true, organizerId: 'org-1', verified: true });
    expect(mockPrisma.organizer.update.mock.calls[0][0].data.verificationSource).toBe('admin_approved');
  });

  it('answers yes when the listing is already theirs', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue(listing({ isClaimed: true, claimStatus: 'CLAIMED', userId: 'u1', verificationStatus: 'VERIFIED' }));
    expect((await post('/organizers/org-1/claim-oauth')).json).toEqual({ success: true, organizerId: 'org-1', verified: true });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a listing whose business opted out', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue(listing({ claimStatus: 'OPTED_OUT' }));
    const res = await post('/organizers/org-1/claim-oauth');
    expect([res.status, res.json.error]).toEqual([403, 'NOT_CLAIMABLE']);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('isFreeMailDomain', () => {
  it.each(['gmail.com', 'ymail.com', 'rocketmail.com', 'proton.me', 'protonmail.com', 'gmx.de', 'sbcglobal.net', 'att.net', 'comcast.net',
    'verizon.net', 'charter.net', 'bellsouth.net', 'cox.net', 'live.com', 'msn.com', 'me.com', 'mac.com', 'mail.com', 'zoho.com', 'fastmail.com',
    'hey.com', 'yandex.ru', 'yahoo.co.uk', 'Outlook.com', 'mail.comcast.net'])('%s is free mail', (d) => {
    expect(isFreeMailDomain(d)).toBe(true);
  });
  it.each(['smithsales.example', 'notgmail.com', 'livesales.com', 'homeestates.net', '', null])('%s is not', (d) => {
    expect(isFreeMailDomain(d as any)).toBe(false);
  });
});

describe('POST /organizers/:id/claim', () => {
  const form = (over: Record<string, unknown> = {}) => ({ claimantEmail: 'claim@example.com', claimantName: 'Pat', ...over });

  it('escapes what the visitor typed and what the listing says', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue(listing({ businessName: 'Smith & <i>Sons</i>\r\nBcc: x' }));
    const res = await post('/organizers/org-1/claim', form({ claimantEmail: 'escape@example.com', claimantName: '<a href="https://example.net">Pat</a>' }));
    expect(res.status).toBe(201);
    const mail = mockSend.mock.calls[0][0];
    expect(mail.html).not.toContain('<a href="https://example.net">');
    expect(mail.html).toContain('&lt;a href=&quot;https://example.net&quot;&gt;Pat&lt;/a&gt;');
    expect(mail.html).toContain('Smith &amp; &lt;i&gt;Sons&lt;/i&gt;');
    expect(mail.subject).not.toMatch(/[\r\n]/);
  });

  it('refuses overlong values and sends nothing', async () => {
    for (const over of [{ claimantName: 'x'.repeat(101) }, { message: 'x'.repeat(1001) }, { claimantEmail: `${'x'.repeat(250)}@example.com` }]) {
      expect((await post('/organizers/org-1/claim', form(over))).status).toBe(400);
    }
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses a listing whose business opted out', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue(listing({ claimStatus: 'OPTED_OUT' }));
    expect((await post('/organizers/org-1/claim', form({ claimantEmail: 'out@example.com' }))).status).toBe(403);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('mails one visitor\'s requests at most 5 times an hour; refused forms do not count', async () => {
    const from = '198.51.100.20';
    expect((await post('/organizers/org-1/claim', form({ claimantName: '' }), from)).status).toBe(400);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await post('/organizers/org-1/claim', form({ claimantEmail: `visitor${i}@example.com` }), from)).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    expect(mockSend).toHaveBeenCalledTimes(5);
    expect((await post('/organizers/org-1/claim', form({ claimantEmail: 'next@example.com' }))).status).toBe(201); // someone else
  });

  it('mails one inbox at most twice a day, whoever asks and however the address is written', async () => {
    const statuses: number[] = [];
    for (const claimantEmail of ['inbox@example.com', ' Inbox@Example.com', 'inbox+again@example.com']) {
      statuses.push((await post('/organizers/org-1/claim', form({ claimantEmail }))).status);
    }
    expect(statuses).toEqual([201, 201, 429]);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});
