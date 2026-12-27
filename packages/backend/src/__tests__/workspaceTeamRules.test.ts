/**
 * Workspace invites, members and tasks (2026-12-27).
 *
 * WHAT THIS PROVES
 *   - the public invite answer shows a masked address, and the invite mail escapes the workspace name
 *   - POST /workspace/accept needs a verified email
 *   - the owner can remove a member by membership id or Organizer id, never the owner, and can cancel a pending invite of
 *     their own workspace only
 *   - team tasks and day-of status accept only a sale of the workspace's owner, and a status belongs to the caller
 */
export {};

const mockPrisma: any = {
  workspaceInvite: { findUnique: jest.fn(), create: jest.fn(), count: jest.fn(), deleteMany: jest.fn() },
  organizerWorkspace: { findUnique: jest.fn() },
  workspaceMember: { findFirst: jest.fn(), count: jest.fn(), update: jest.fn(), delete: jest.fn() },
  workspaceSettings: { findUnique: jest.fn() },
  workspaceTask: { create: jest.fn() },
  organizer: { findUnique: jest.fn() },
  user: { findUnique: jest.fn() },
  sale: { findFirst: jest.fn() },
  saleAssignment: { upsert: jest.fn() },
};
const mockSend = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: unknown[]) => mockSend(...a) } } }));
jest.mock('../services/squareBillingService', () => ({ chargeStoredCard: jest.fn(), computeSeatQuote: jest.fn(), friendlyChargeFailureMessage: jest.fn() }));
jest.mock('../services/organizerBillingLedger', () => ({ claimBillingCharge: jest.fn(), completeBillingCharge: jest.fn(), failBillingCharge: jest.fn() }));

import { acceptInvite, cancelInvite, createWorkspaceTask, inviteMember, removeMember, validateInviteToken } from '../controllers/workspaceController';
import { updateStatus } from '../controllers/briefingController';

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: unknown) => { res.body = b; return res; });
  return res;
};
const run = async (handler: any, req: any) => {
  const res = makeRes();
  await handler(req, res);
  return res;
};
const owner = { id: 'u-owner', emailVerified: true, organizerProfile: { id: 'org-owner' } };

beforeEach(() => {
  jest.resetAllMocks();
  mockSend.mockResolvedValue({ sent: true });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('invites', () => {
  it('the public answer does not spell out the invited address', async () => {
    mockPrisma.workspaceInvite.findUnique.mockResolvedValue({
      inviteEmail: 'helper@example.com', role: 'MEMBER', expiresAt: new Date(Date.now() + 86400000), workspace: { id: 'ws-1', name: 'Smith Sales', slug: 'smith-sales' },
    });
    const res = await run(validateInviteToken, { params: { token: 'tok' } });
    expect(res.body).toEqual({ valid: true, workspaceName: 'Smith Sales', workspaceSlug: 'smith-sales', inviteEmail: 'h***@example.com', role: 'MEMBER' });
  });

  it('the mail escapes the workspace name', async () => {
    mockPrisma.organizerWorkspace.findUnique.mockResolvedValue({ id: 'ws-1', ownerId: 'org-owner', name: '<img src="https://example.net/x"> Sales' });
    mockPrisma.organizer.findUnique.mockResolvedValue({ isEnterpriseAccount: true });
    mockPrisma.workspaceInvite.create.mockResolvedValue({ inviteToken: 'tok-1' });
    const res = await run(inviteMember, { user: owner, body: { email: 'helper@example.com', role: 'MEMBER' } });
    expect(res.statusCode).toBe(201);
    const { html } = mockSend.mock.calls[0][0];
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=&quot;https://example.net/x&quot;&gt; Sales');
    expect(html).toContain('/join?token=tok-1');
  });

  it('accepting a waiting membership needs a verified email', async () => {
    mockPrisma.organizer.findUnique.mockResolvedValue(null);
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ id: 'm-1', role: 'MEMBER' });
    mockPrisma.workspaceMember.update.mockResolvedValue({ id: 'm-1' });
    const refused = await run(acceptInvite, { user: { id: 'u-2', emailVerified: false } });
    expect([refused.statusCode, refused.body.code]).toEqual([403, 'EMAIL_NOT_VERIFIED']);
    expect(mockPrisma.workspaceMember.update).not.toHaveBeenCalled();
    expect((await run(acceptInvite, { user: { id: 'u-2', emailVerified: true } })).statusCode).toBe(200);
  });

  it('the owner cancels a pending invite of their own workspace', async () => {
    mockPrisma.organizerWorkspace.findUnique.mockResolvedValue({ id: 'ws-1' });
    mockPrisma.workspaceInvite.deleteMany.mockResolvedValue({ count: 1 });
    expect((await run(cancelInvite, { user: owner, params: { inviteId: 'inv-1' } })).statusCode).toBe(200);
    expect(mockPrisma.workspaceInvite.deleteMany).toHaveBeenCalledWith({ where: { id: 'inv-1', workspaceId: 'ws-1' } });
    mockPrisma.workspaceInvite.deleteMany.mockResolvedValue({ count: 0 }); // another workspace's invite, or already accepted
    expect((await run(cancelInvite, { user: owner, params: { inviteId: 'inv-other' } })).statusCode).toBe(404);
  });

  it('nobody else can cancel one', async () => {
    mockPrisma.organizerWorkspace.findUnique.mockResolvedValue(null);
    const member = { id: 'u-2', organizerProfile: { id: 'org-2' } };
    expect((await run(cancelInvite, { user: member, params: { inviteId: 'inv-1' } })).statusCode).toBe(403);
    expect((await run(cancelInvite, { user: { id: 'u-3' }, params: { inviteId: 'inv-1' } })).statusCode).toBe(401);
    expect(mockPrisma.workspaceInvite.deleteMany).not.toHaveBeenCalled();
  });
});

describe('removeMember', () => {
  beforeEach(() => mockPrisma.organizerWorkspace.findUnique.mockResolvedValue({ id: 'ws-1', ownerId: 'org-owner' }));

  it('finds the member by membership id or Organizer id, inside this workspace', async () => {
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ id: 'm-1', organizerId: null, userId: 'u-2' });
    const res = await run(removeMember, { user: owner, params: { organizerId: 'm-1' } });
    expect(res.statusCode).toBe(200);
    expect(mockPrisma.workspaceMember.findFirst).toHaveBeenCalledWith({ where: { workspaceId: 'ws-1', OR: [{ id: 'm-1' }, { organizerId: 'm-1' }] } });
    expect(mockPrisma.workspaceMember.delete).toHaveBeenCalledWith({ where: { id: 'm-1' } });
  });

  it("refuses an unknown id, and the owner's own membership under either id", async () => {
    mockPrisma.workspaceMember.findFirst.mockResolvedValue(null);
    expect((await run(removeMember, { user: owner, params: { organizerId: 'm-elsewhere' } })).statusCode).toBe(404);
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ id: 'm-owner', organizerId: 'org-owner' });
    expect((await run(removeMember, { user: owner, params: { organizerId: 'm-owner' } })).statusCode).toBe(400);
    expect((await run(removeMember, { user: owner, params: { organizerId: 'org-owner' } })).statusCode).toBe(400);
    expect(mockPrisma.workspaceMember.delete).not.toHaveBeenCalled();
  });
});

describe('only sales of the workspace owner', () => {
  const task = (saleId: unknown) => run(createWorkspaceTask, { user: owner, params: { workspaceId: 'ws-1' }, body: { title: 'Set up tables', saleId } });
  const status = (saleId: unknown, user: any = { id: 'u-2' }) =>
    run(updateStatus, { user, params: { workspaceId: 'ws-1' }, body: { saleId, status: 'ON_SITE' } });

  beforeEach(() => {
    mockPrisma.organizerWorkspace.findUnique.mockResolvedValue({ id: 'ws-1', ownerId: 'org-owner', members: [] });
    mockPrisma.workspaceMember.findFirst.mockResolvedValue({ teamMember: { id: 'tm-1' } });
    mockPrisma.sale.findFirst.mockImplementation(async ({ where }: any) => (where.id === 'sale-own' && where.organizerId === 'org-owner' ? { id: 'sale-own' } : null));
    mockPrisma.workspaceTask.create.mockResolvedValue({ id: 't-1' });
    mockPrisma.saleAssignment.upsert.mockResolvedValue({ status: 'ON_SITE', eta: null, updatedAt: new Date() });
  });

  it('a team task', async () => {
    expect((await task('sale-foreign')).statusCode).toBe(404);
    expect(mockPrisma.workspaceTask.create).not.toHaveBeenCalled();
    expect((await task('sale-own')).statusCode).toBe(201);
  });

  it('a day-of status', async () => {
    expect((await status('sale-foreign')).statusCode).toBe(404);
    expect((await status({ not: '' })).statusCode).toBe(404);
    expect(mockPrisma.saleAssignment.upsert).not.toHaveBeenCalled();
    expect((await status('sale-own')).statusCode).toBe(200);
    expect(mockPrisma.saleAssignment.upsert.mock.calls[0][0].where).toEqual({ saleId_teamMemberId: { saleId: 'sale-own', teamMemberId: 'tm-1' } });
  });

  it('looks the caller up by the ids they have, never by an empty filter', async () => {
    await status('sale-own');
    expect(mockPrisma.workspaceMember.findFirst.mock.calls[0][0].where.OR).toEqual([{ userId: 'u-2' }]);
  });
});
