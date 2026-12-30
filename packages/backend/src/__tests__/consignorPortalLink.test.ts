/**
 * Consignor portal link lifetime (controllers/consignorController.ts): a changed email and the rotate route give a new link
 * and clear inviteEmailSentAt, new consignors get a random 48-character hex token, and delete revokes Square first.
 * Archive is covered in consignorArchiveSquarePurge.test.ts.
 */
export {};

var mockPrisma: any = {
  organizer: { findUnique: jest.fn() },
  organizerWorkspace: { findFirst: jest.fn() },
  consignor: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn(), delete: jest.fn() },
  user: { findMany: jest.fn() },
  item: { count: jest.fn(), updateMany: jest.fn() },
  consignorPayoutAccountChange: { findUnique: jest.fn(async () => null), updateMany: jest.fn() },
  purchase: { count: jest.fn() },
  consignorPayout: { count: jest.fn() },
  consignorPayoutItem: { count: jest.fn() },
  $transaction: jest.fn(),
};
var mockRevoke: any = jest.fn();
var mockRevokeForgotten: any = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../services/consignorSquareDisconnectService', () => ({ revokeConsignorSquareConnection: mockRevoke, revokeForgottenPayoutAccount: mockRevokeForgotten }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: {} }));
jest.mock('../services/consignorEmailService', () => ({}));
jest.mock('../services/consignorAgreementService', () => ({}));

const HEX48 = /^[0-9a-f]{48}$/;

function makeRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
}
const req = (body: any = {}) => ({ user: { id: 'u1' }, params: { id: 'con1' }, query: {}, body });

let ctl: any;
beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  ctl = require('../controllers/consignorController');
});
beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.organizer.findUnique.mockResolvedValue({ id: 'org1', subscriptionTier: 'TEAMS' });
  mockPrisma.organizerWorkspace.findFirst.mockResolvedValue({ id: 'ws1' });
  mockPrisma.consignor.findFirst.mockResolvedValue({ id: 'con1', email: 'Alex@Example.com', portalToken: 'old' });
  mockPrisma.consignor.update.mockImplementation(async ({ data }: any) => ({ id: 'con1', ...data }));
  mockPrisma.user.findMany.mockResolvedValue([]);
  mockPrisma.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(mockPrisma) : Promise.all(arg)));
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const m of ['item', 'purchase', 'consignorPayout', 'consignorPayoutItem']) mockPrisma[m].count.mockResolvedValue(0);
});

describe('updateConsignor', () => {
  const dataFor = async (body: any) => {
    await ctl.updateConsignor(req(body), makeRes());
    return mockPrisma.consignor.update.mock.calls[0][0].data;
  };

  it('a changed email gives a new portal token and clears inviteEmailSentAt', async () => {
    const data = await dataFor({ email: 'new@example.com' });
    expect(data.portalToken).toMatch(HEX48);
    expect(data.inviteEmailSentAt).toBeNull();
  });

  it('a changed email keeps the old address on record and stops a payout account link that was mailed to it', async () => {
    const data = await dataFor({ email: 'new@example.com' });
    expect(data.previousEmail).toBe('Alex@Example.com');
    expect(data.emailChangedAt).toBeInstanceOf(Date);
    expect(mockPrisma.consignorPayoutAccountChange.updateMany).toHaveBeenCalledWith({
      where: { pendingKey: 'con1' },
      data: { codeHash: null, codeSentAt: null, codeExpiresAt: null },
    });
  });

  it('a second change of email within two weeks keeps the first address', async () => {
    mockPrisma.consignor.findFirst.mockResolvedValue({ id: 'con1', email: 'second@example.com', previousEmail: 'first@example.com', emailChangedAt: new Date() });
    expect((await dataFor({ email: 'third@example.com' })).previousEmail).toBe('first@example.com');
    mockPrisma.consignor.update.mockClear();
    mockPrisma.consignor.findFirst.mockResolvedValue({ id: 'con1', email: 'second@example.com', previousEmail: 'first@example.com', emailChangedAt: new Date('2020-01-01') });
    expect((await dataFor({ email: 'third@example.com' })).previousEmail).toBe('second@example.com');
  });

  it.each([
    ['the same email in another case or with spaces', { email: ' alex@example.com ' }],
    ['no email in the body', { name: 'Alex B' }],
  ])('%s keeps the link', async (_n, body) => {
    const data = await dataFor(body);
    expect(data).not.toHaveProperty('portalToken');
    expect(data).not.toHaveProperty('inviteEmailSentAt');
    expect(data).not.toHaveProperty('previousEmail');
    expect(mockPrisma.consignorPayoutAccountChange.updateMany).not.toHaveBeenCalled();
  });
});

describe('createConsignorCore', () => {
  it('sets its own random portal token', async () => {
    mockPrisma.consignor.create.mockImplementation(async ({ data }: any) => ({ id: 'c', ...data }));
    const a = await ctl.createConsignorCore({ workspaceId: 'ws1', name: 'A', commissionRate: 50 });
    const b = await ctl.createConsignorCore({ workspaceId: 'ws1', name: 'B', commissionRate: 50 });
    expect(a.portalToken).toMatch(HEX48);
    expect(b.portalToken).toMatch(HEX48);
    expect(a.portalToken).not.toBe(b.portalToken);
  });
});

describe('rotateConsignorPortalLink', () => {
  it('writes a new token for a consignor in the caller\'s workspace and returns it', async () => {
    const res = makeRes();
    await ctl.rotateConsignorPortalLink(req(), res);
    expect(mockPrisma.consignor.findFirst.mock.calls[0][0].where).toEqual({ id: 'con1', workspaceId: 'ws1' });
    expect(mockPrisma.consignor.update.mock.calls[0][0].data).toEqual({ portalToken: expect.stringMatching(HEX48), inviteEmailSentAt: null });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('401 without a user, 403 without TEAMS, 404 for another workspace, and nothing is written', async () => {
    const r1 = makeRes();
    await ctl.rotateConsignorPortalLink({ params: { id: 'con1' } }, r1);
    expect(r1.status).toHaveBeenCalledWith(401);
    mockPrisma.organizer.findUnique.mockResolvedValueOnce({ id: 'org1', subscriptionTier: 'PRO' });
    const r2 = makeRes();
    await ctl.rotateConsignorPortalLink(req(), r2);
    expect(r2.status).toHaveBeenCalledWith(403);
    mockPrisma.consignor.findFirst.mockResolvedValue(null);
    const r3 = makeRes();
    await ctl.rotateConsignorPortalLink(req(), r3);
    expect(r3.status).toHaveBeenCalledWith(404);
    expect(mockPrisma.consignor.update).not.toHaveBeenCalled();
  });
});

describe('deleteConsignor and Square', () => {
  const connected = { id: 'con1', squareAccountId: 'MERCH1', squareAccessTokenEncrypted: 'enc:v1:abc' };

  it('revokes the connection before the row is deleted', async () => {
    mockPrisma.consignor.findFirst.mockResolvedValue(connected);
    await ctl.deleteConsignor(req(), makeRes());
    expect(mockRevoke).toHaveBeenCalledWith(connected);
    expect(mockRevoke.mock.invocationCallOrder[0]).toBeLessThan(mockPrisma.consignor.delete.mock.invocationCallOrder[0]);
  });

  it('revokes an account that was still waiting once the row is gone', async () => {
    const waiting = { consignorId: 'con1', squareAccountId: 'MERCH2', squareAccessTokenEncrypted: 'enc:v1:xyz' };
    mockPrisma.consignorPayoutAccountChange.findUnique.mockResolvedValueOnce(waiting);
    await ctl.deleteConsignor(req(), makeRes());
    expect(mockRevokeForgotten).toHaveBeenCalledWith(waiting);
    expect(mockPrisma.consignor.delete.mock.invocationCallOrder[0]).toBeLessThan(mockRevokeForgotten.mock.invocationCallOrder[0]);
  });

  it('does not call Square when there is no connection, or when the delete is refused', async () => {
    await ctl.deleteConsignor(req(), makeRes());
    expect(mockPrisma.consignor.delete).toHaveBeenCalledTimes(1);
    mockPrisma.consignor.findFirst.mockResolvedValue(connected);
    mockPrisma.item.count.mockResolvedValue(1);
    await ctl.deleteConsignor(req(), makeRes());
    expect(mockPrisma.consignor.delete).toHaveBeenCalledTimes(1);
    expect(mockRevoke).not.toHaveBeenCalled();
  });
});
