/**
 * Role permissions of a workspace.
 *
 * WHAT THIS PROVES
 *   - the owner role has every permission, whatever is stored for it, and nothing can be stored for it
 *   - only ADMIN, MANAGER, MEMBER and VIEWER can be edited
 *   - a member cannot change the permissions of their own role, directly or through a template; the owner can
 */
export {};

let rows: Array<{ workspaceId: string; role: string; action: string; allowed: boolean }> = [];
const mockPrisma: any = {
  organizerWorkspace: { findUnique: jest.fn(async () => ({ ownerId: 'org-owner' })) },
  workspaceSettings: { upsert: jest.fn(async ({ create }: any) => create) },
  workspaceRoleTemplate: { findUnique: jest.fn(async () => ({ name: 'TEAM', permissions: ['view_inventory'] })) },
  workspacePermission: {
    findUnique: jest.fn(async ({ where: { workspaceId_role_action: k } }: any) => rows.find((r) => r.role === k.role && r.action === k.action) ?? null),
    findMany: jest.fn(async ({ where }: any) => rows.filter((r) => r.role === where.role)),
    deleteMany: jest.fn(async ({ where }: any) => {
      const hit = (r: any) => (where.role === undefined ? true : typeof where.role === 'object' ? r.role !== where.role.not : r.role === where.role);
      rows = rows.filter((r) => !hit(r));
    }),
    createMany: jest.fn(async ({ data }: any) => void rows.push(...data)),
  },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: jest.fn() } } }));
jest.mock('../services/squareBillingService', () => ({ chargeStoredCard: jest.fn(), computeSeatQuote: jest.fn(), friendlyChargeFailureMessage: jest.fn() }));
jest.mock('../services/organizerBillingLedger', () => ({ claimBillingCharge: jest.fn(), completeBillingCharge: jest.fn(), failBillingCharge: jest.fn() }));

import { applyWorkspaceTemplate, updateWorkspacePermissions } from '../controllers/workspaceController';
import { checkPermission, getPermissionsForRole, setPermissionsForRole } from '../services/workspacePermissionService';
import { WORKSPACE_PERMISSIONS } from '../utils/workspacePermissions';

const ALL = Object.values(WORKSPACE_PERMISSIONS);
const stored = (role: string, action: string, allowed: boolean) => ({ workspaceId: 'ws-1', role, action, allowed });
const owner = { user: { id: 'u-owner', organizerProfile: { id: 'org-owner' } }, workspaceMember: { role: 'OWNER' } };
const member = (role: string) => ({ user: { id: 'u-staff' }, workspaceMember: { role } });

async function run(handler: any, who: any, params: any, body: any) {
  const res: any = { statusCode: 200 };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  await handler({ ...who, params: { workspaceId: 'ws-1', ...params }, body }, res);
  return res;
}
const edit = (who: any, role: string, permissions: string[] = ['view_inventory']) => run(updateWorkspacePermissions, who, { role }, { permissions });

beforeEach(() => {
  rows = [];
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('the owner role', () => {
  it('has every permission even when the stored rows say otherwise', async () => {
    rows = ALL.map((a) => stored('OWNER', a, false));
    for (const a of ALL) expect(await checkPermission('ws-1', 'OWNER' as any, a)).toBe(true);
    expect((await getPermissionsForRole('ws-1', 'OWNER' as any)).sort()).toEqual([...ALL].sort());
  });

  it('cannot be edited, not even by the owner, and an unknown role is refused too', async () => {
    for (const role of ['OWNER', 'owner', 'SOMETHING']) expect((await edit(owner, role)).statusCode).toBe(400);
    await expect(setPermissionsForRole('ws-1', 'OWNER' as any, [])).rejects.toThrow();
    expect(rows).toEqual([]);
  });
});

describe('editing a role', () => {
  it('the owner can edit every other role', async () => {
    for (const role of ['ADMIN', 'MANAGER', 'MEMBER', 'VIEWER']) expect((await edit(owner, role)).statusCode).toBe(200);
    expect(await getPermissionsForRole('ws-1', 'ADMIN' as any)).toEqual(['view_inventory']);
  });

  it('a member can edit another role but never their own', async () => {
    expect((await edit(member('ADMIN'), 'MANAGER')).statusCode).toBe(200);
    rows = [];
    expect((await edit(member('ADMIN'), 'ADMIN', [...ALL])).statusCode).toBe(403);
    expect(rows).toEqual([]);
  });
});

describe('applying a template', () => {
  it("leaves the caller's own role as it is when they are not the owner, and resets the others", async () => {
    rows = [stored('ADMIN', 'view_billing', false), stored('MANAGER', 'edit_items', false)];
    expect((await run(applyWorkspaceTemplate, member('ADMIN'), {}, { template: 'TEAM' })).statusCode).toBe(200);
    expect(rows).toContainEqual(stored('ADMIN', 'view_billing', false));
    expect(rows.some((r) => r.role === 'MANAGER')).toBe(false);
    expect(await getPermissionsForRole('ws-1', 'MEMBER' as any)).toEqual(['view_inventory']);
  });

  it('resets every role for the owner', async () => {
    rows = [stored('ADMIN', 'edit_items', false)];
    await run(applyWorkspaceTemplate, owner, {}, { template: 'TEAM' });
    expect(rows.some((r) => r.role === 'ADMIN')).toBe(false);
  });
});
