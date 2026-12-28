/**
 * A team member whose access ended with the plan (WorkspaceMember.graceRemovedAt) is out everywhere until it is
 * restored (2026-12-27): workspace routes, the booth register, the register-access list and the POS.
 *
 * The Prisma stand-in filters its one member row with the query's own where clause, so each gate is tested by outcome.
 */
export {};

let mockMember: any;
/** Just enough of Prisma's where: equality, null, { not: null }, relation isNot/is-equal, OR, AND. */
const mockMatches = (row: any, where: any): boolean =>
  Object.entries(where).every(([key, want]: [string, any]) => {
    if (key === 'OR') return want.some((w: any) => mockMatches(row, w));
    if (key === 'AND') return want.every((w: any) => mockMatches(row, w));
    if (want === null) return row[key] === null || row[key] === undefined;
    if (typeof want === 'object') {
      if ('not' in want) return row[key] !== null && row[key] !== undefined;
      if ('isNot' in want) return !!row[key];
      return !!row[key] && mockMatches(row[key], want);
    }
    return row[key] === want;
  });
const mockPrisma: any = {
  workspaceMember: { findFirst: jest.fn(async ({ where }: any) => (mockMatches(mockMember, where) ? mockMember : null)), findMany: jest.fn(async () => []) },
  organizerWorkspace: { findUnique: jest.fn(async () => ({ id: 'ws-1', ownerId: 'org-owner' })) },
  saleHub: { findUnique: jest.fn(async () => ({ id: 'hub-1', organizerId: 'org-owner' })) },
  organizer: {
    findUnique: jest.fn(async ({ where }: any) => (where.id === 'org-owner' ? { id: 'org-owner', userId: 'u-owner', workspace: { id: 'ws-1' } } : null)),
  },
};
const mockRegisterList = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn() } } }));
jest.mock('../services/squareBillingService', () => ({ chargeStoredCard: jest.fn(), computeSeatQuote: jest.fn(), friendlyChargeFailureMessage: jest.fn() }));
jest.mock('../services/organizerBillingLedger', () => ({ claimBillingCharge: jest.fn(), completeBillingCharge: jest.fn(), failBillingCharge: jest.fn() }));
jest.mock('../services/staffService', () =>
  new Proxy({ __esModule: true } as any, { get: (o, p) => (typeof p === 'symbol' ? undefined : p in o ? o[p] : (o[p] = (...a: unknown[]) => mockRegisterList(...a))) })
);

import { requireWorkspaceMember } from '../middleware/workspaceAuth';
import { requireBoothTokenOrTeamMember } from '../middleware/requireBoothAuth';
import { getRegisterAccess } from '../controllers/staffController';
import { resolveOrganizerOrTeamMember } from '../utils/posAuth';
import { getMyWorkspace, listMembers } from '../controllers/workspaceController';

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  return res;
};
const staff = { id: 'u-staff', role: 'USER', roles: ['USER'] };
const request = (user: any = staff) => ({ user, params: { workspaceId: 'ws-1', hubId: 'hub-1' }, query: {}, body: {}, headers: {}, header: () => undefined, cookies: {} }) as any;

const gates: Array<[string, (req: any) => Promise<boolean>]> = [
  ['workspace routes', async (req) => { const next = jest.fn(); await requireWorkspaceMember()(req, makeRes(), next); return next.mock.calls.length === 1; }],
  ['the booth register', async (req) => { const next = jest.fn(); await requireBoothTokenOrTeamMember()(req, makeRes(), next); return next.mock.calls.length === 1; }],
  ['the register-access list', async (req) => { const res = makeRes(); await getRegisterAccess(req, res); return res.statusCode === 200; }],
  ['my workspace', async (req) => { const res = makeRes(); await getMyWorkspace(req, res); return res.statusCode === 200; }],
  ['the member list', async (req) => { const res = makeRes(); await listMembers(req, res); return res.statusCode === 200; }],
  ['the POS', async (req) => (await resolveOrganizerOrTeamMember(req, makeRes(), { requireStripe: false })) !== null],
];

beforeEach(() => {
  mockMember = {
    id: 'm-1', workspaceId: 'ws-1', userId: 'u-staff', organizerId: null, role: 'MEMBER', acceptedAt: new Date(), graceRemovedAt: null,
    teamMember: { id: 'tm-1' }, workspace: { ownerId: 'org-owner', owner: { id: 'org-owner', userId: 'u-owner' } },
  };
  mockRegisterList.mockReset().mockResolvedValue({ members: [] });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe.each(gates)('%s', (_name, allowed) => {
  it('lets an active member in', async () => {
    expect(await allowed(request())).toBe(true);
  });
  it('keeps a removed member out', async () => {
    mockMember.graceRemovedAt = new Date();
    expect(await allowed(request())).toBe(false);
  });
});

it("the workspace's own owner is not kept out of workspace routes by the marker", async () => {
  mockMember = { ...mockMember, userId: null, organizerId: 'org-owner', role: 'OWNER', graceRemovedAt: new Date() };
  const ownerUser = { id: 'u-owner', organizerProfile: { id: 'org-owner', subscriptionTier: 'TEAMS' } };
  expect(await gates[0][1](request(ownerUser))).toBe(true);
});
