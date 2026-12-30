/** services/quarantineService: what an automatic quarantine changes, whom it never touches, and that it can be undone. */
var mockPrisma: any;
jest.mock('../lib/prisma', () => {
  mockPrisma = {
    user: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
    organizer: { update: jest.fn(), updateMany: jest.fn() },
    sale: { findMany: jest.fn(), updateMany: jest.fn() },
    purchase: { count: jest.fn() },
    quarantineAction: { create: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
  };
  return { prisma: mockPrisma };
});
jest.mock('../lib/notificationService', () => ({ createNotification: jest.fn() }));
jest.mock('../middleware/rateLimitShared', () => ({ redisGetValue: jest.fn().mockResolvedValue(null), redisSetValue: jest.fn() }));
const mockSearchEngine = jest.fn();
jest.mock('../lib/searchEngineAddress', () => ({ isSearchEngineAddress: (ip: string) => mockSearchEngine(ip) }));
jest.mock('../services/revalidationService', () => ({ triggerRevalidation: jest.fn() }));
jest.mock('../services/refreshTokenService', () => ({
  revokeAllRefreshTokensForUser: jest.fn().mockResolvedValue(1),
}));

import {
  blockSource, isSourceBlocked, loadSourceBlocks, quarantineAccount, releaseQuarantineAction, rememberOwnAddress,
} from '../services/quarantineService';
import { revokeAllRefreshTokensForUser } from '../services/refreshTokenService';
import { createNotification } from '../lib/notificationService';

const VERDICT = { score: 120, reasons: ['4 admin routes refused to a script'] };
const DAY = 24 * 60 * 60 * 1000;
const account = (over: Record<string, unknown> = {}) => ({
  email: 'someone@example.com', emailVerified: true, role: 'USER', roles: ['USER'], createdAt: new Date(), suspendedAt: null, deletedAt: null, organizer: null, ...over,
});
const ENV = ['ACCOUNT_WATCH_OBSERVE_ONLY', 'ACCOUNT_WATCH_EXEMPT_USER_IDS', 'INTERNAL_EMAILS_CSV', 'RATE_LIMIT_WHITELIST_IPS'];

beforeEach(() => {
  jest.clearAllMocks();
  ENV.forEach((name) => delete process.env[name]);
  mockPrisma.$transaction.mockImplementation((fn: any) => fn(mockPrisma));
  mockPrisma.user.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.user.findMany.mockResolvedValue([{ id: 'admin-1' }]);
  mockPrisma.sale.findMany.mockResolvedValue([]);
  mockPrisma.purchase.count.mockResolvedValue(0);
  mockPrisma.quarantineAction.create.mockResolvedValue({});
  mockPrisma.quarantineAction.findFirst.mockResolvedValue(null);
  mockPrisma.quarantineAction.count.mockResolvedValue(0);
  mockSearchEngine.mockResolvedValue(false);
});

describe('quarantineAccount', () => {
  it('suspends a new account, ends its sessions, hides what it published and writes down how to put it back', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(account({ organizer: { id: 'org-1', isHiddenFromDirectory: false, squareMerchantId: null } }));
    mockPrisma.sale.findMany.mockResolvedValue([{ id: 'sale-1' }, { id: 'sale-2' }]);
    expect(await quarantineAccount('user-1', VERDICT)).toBe('acted');
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', suspendedAt: null },
      data: { tokenVersion: { increment: 1 }, suspendedAt: expect.any(Date), suspendReason: 'AUTO_QUARANTINE' },
    });
    expect(revokeAllRefreshTokensForUser).toHaveBeenCalledWith('user-1', 'auto_quarantine');
    expect(mockPrisma.organizer.update).toHaveBeenCalledWith({ where: { id: 'org-1' }, data: { isHiddenFromDirectory: true } });
    expect(mockPrisma.sale.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['sale-1', 'sale-2'] } }, data: { status: 'DRAFT' } });
    expect(mockPrisma.quarantineAction.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      kind: 'ACCOUNT', userId: 'user-1', reasons: VERDICT.reasons, undo: { organizerId: 'org-1', hidOrganizer: true, saleIds: ['sale-1', 'sale-2'] },
    }) });
    expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'admin-1' }));
  });

  it('signs an established account out the first time, and suspends it the second time with its listings left up', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(account({ createdAt: new Date(Date.now() - 90 * DAY), organizer: { id: 'org-1', isHiddenFromDirectory: false, squareMerchantId: 'm' } }));
    await quarantineAccount('user-1', VERDICT);
    expect(mockPrisma.user.updateMany.mock.calls[0][0].data).toEqual({ tokenVersion: { increment: 1 } });
    expect(mockPrisma.quarantineAction.create.mock.calls[0][0].data.kind).toBe('SESSIONS');
    mockPrisma.quarantineAction.findFirst.mockResolvedValue({ id: 'q-1' });
    await quarantineAccount('user-1', VERDICT);
    expect(mockPrisma.user.updateMany.mock.calls[1][0].data.suspendReason).toBe('AUTO_QUARANTINE');
    expect(mockPrisma.sale.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.organizer.update).not.toHaveBeenCalled();
  });

  it('never touches an admin, one of our own accounts or a listed one', async () => {
    process.env.INTERNAL_EMAILS_CSV = 'Ours@example.com';
    process.env.ACCOUNT_WATCH_EXEMPT_USER_IDS = 'user-9';
    for (const [id, over] of [['a', { role: 'ADMIN' }], ['b', { roles: ['USER', 'ADMIN'] }], ['c', { email: 'ours@example.com' }], ['user-9', {}]] as const) {
      mockPrisma.user.findUnique.mockResolvedValue(account(over as any));
      expect(await quarantineAccount(id, VERDICT)).toBe('exempt');
    }
    mockPrisma.user.findUnique.mockResolvedValue(account({ suspendedAt: new Date() }));
    expect(await quarantineAccount('d', VERDICT)).toBe('already');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('still tells the admins when one of those reaches the limit, once in a while', async () => {
    process.env.ACCOUNT_WATCH_EXEMPT_USER_IDS = 'user-7';
    mockPrisma.user.findUnique.mockResolvedValue(account());
    await quarantineAccount('user-7', VERDICT);
    await quarantineAccount('user-7', VERDICT);
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'admin-1', title: 'A protected account behaved unusually', body: expect.stringContaining(VERDICT.reasons[0]),
    }));
    expect(mockPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('does not spare an account that only says it has one of our addresses', async () => {
    process.env.INTERNAL_EMAILS_CSV = 'ours@example.com';
    mockPrisma.user.findUnique.mockResolvedValue(account({ email: 'ours@example.com', emailVerified: false }));
    expect(await quarantineAccount('e', VERDICT)).toBe('acted');
  });

  it('stops at established accounts long before new ones, and tells the admins once', async () => {
    const seller = account({ createdAt: new Date(Date.now() - 90 * DAY) });
    mockPrisma.user.findUnique.mockResolvedValue(seller);
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i += 1) outcomes.push(await quarantineAccount(`s${i}`, VERDICT));
    expect(outcomes.slice(-2)).toEqual(['observed', 'observed']);
    await new Promise((r) => setImmediate(r));
    const told = (createNotification as jest.Mock).mock.calls.filter(([n]) => /hourly limit/.test(n.title));
    expect(told).toHaveLength(1);
    mockPrisma.user.findUnique.mockResolvedValue(account());
    expect(await quarantineAccount('new-1', VERDICT)).toBe('acted');
  });

  it('only reports while switched to observing or before its table exists', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(account());
    process.env.ACCOUNT_WATCH_OBSERVE_ONLY = '1';
    expect(await quarantineAccount('user-1', VERDICT)).toBe('observed');
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    delete process.env.ACCOUNT_WATCH_OBSERVE_ONLY;
    mockPrisma.$transaction.mockRejectedValue(Object.assign(new Error('no table'), { code: 'P2021' }));
    expect(await quarantineAccount('user-1', VERDICT)).toBe('observed');
    expect(revokeAllRefreshTokensForUser).not.toHaveBeenCalled();
  });
});

describe('blockSource', () => {
  const until = () => mockPrisma.quarantineAction.create.mock.calls[0][0].data.expiresAt.getTime() - Date.now();

  it('blocks for a day, and longer when it happens again', async () => {
    expect(await blockSource('198.51.100.1', VERDICT)).toBe('acted');
    expect(isSourceBlocked('198.51.100.1')).toBe(true);
    expect(Math.round(until() / DAY)).toBe(1);
    expect(await blockSource('198.51.100.1', VERDICT)).toBe('already');
    mockPrisma.quarantineAction.create.mockClear();
    mockPrisma.quarantineAction.count.mockResolvedValue(6);
    await blockSource('198.51.100.2', VERDICT);
    expect(Math.round(until() / DAY)).toBe(7);
  });

  it('never blocks our own proxies or addresses we work from', async () => {
    rememberOwnAddress('192.0.2.10');
    process.env.RATE_LIMIT_WHITELIST_IPS = '192.0.2.11';
    expect(await blockSource('192.0.2.10', VERDICT)).toBe('exempt');
    expect(await blockSource('192.0.2.11', VERDICT)).toBe('exempt');
    expect(mockPrisma.quarantineAction.create).not.toHaveBeenCalled();
  });

  it('never blocks a search engine', async () => {
    mockSearchEngine.mockImplementation(async (ip: string) => ip === '192.0.2.66');
    expect(await blockSource('192.0.2.66', VERDICT)).toBe('exempt');
    expect(await blockSource('192.0.2.67', VERDICT)).toBe('acted');
    expect(mockPrisma.quarantineAction.create).toHaveBeenCalledTimes(1);
  });

  it('reads the blocks back after a restart, and drops the ones that were released', async () => {
    mockPrisma.quarantineAction.findMany.mockResolvedValue([{ source: '198.51.100.3', expiresAt: new Date(Date.now() + DAY) }]);
    expect(await loadSourceBlocks()).toBe(true);
    expect(isSourceBlocked('198.51.100.3')).toBe(true);
    expect(isSourceBlocked('198.51.100.1')).toBe(false);
  });
});

describe('releaseQuarantineAction', () => {
  it('unsuspends the account and puts back only what the quarantine hid', async () => {
    mockPrisma.quarantineAction.findUnique.mockResolvedValue({
      id: 'q-1', kind: 'ACCOUNT', userId: 'user-1', releasedAt: null, undo: { organizerId: 'org-1', hidOrganizer: true, saleIds: ['sale-1'] },
    });
    expect(await releaseQuarantineAction('q-1', 'admin-1')).toBe(true);
    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({ where: { id: 'user-1', suspendReason: 'AUTO_QUARANTINE' }, data: { suspendedAt: null, suspendReason: null } });
    expect(mockPrisma.organizer.updateMany).toHaveBeenCalledWith({ where: { id: 'org-1' }, data: { isHiddenFromDirectory: false } });
    expect(mockPrisma.sale.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['sale-1'] }, status: 'DRAFT', deletedAt: null }, data: { status: 'PUBLISHED' } });
    expect(mockPrisma.quarantineAction.update).toHaveBeenCalledWith({ where: { id: 'q-1' }, data: { releasedAt: expect.any(Date), releasedById: 'admin-1' } });
  });

  it('does nothing twice', async () => {
    mockPrisma.quarantineAction.findUnique.mockResolvedValue({ id: 'q-1', kind: 'ACCOUNT', releasedAt: new Date() });
    expect(await releaseQuarantineAction('q-1')).toBe(false);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});
