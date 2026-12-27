/** PATCH /api/workspaces/:workspaceId/staff/:staffId/availability saves the weekly schedule's time fields and nothing else. */
const mockUpdateAvailability = jest.fn();
const mockBelongs = jest.fn();
const mockWorkspaceFindUnique = jest.fn();

jest.mock('@sentry/node', () => ({ captureException: jest.fn() }));
jest.mock('../lib/prisma', () => ({
  prisma: { organizerWorkspace: { findUnique: (...a: any[]) => mockWorkspaceFindUnique(...a) } },
}));
jest.mock('../services/staffService', () => ({
  updateAvailability: (...a: any[]) => mockUpdateAvailability(...a),
  verifyStaffBelongsToWorkspace: (...a: any[]) => mockBelongs(...a),
}));

import { updateStaffAvailability } from '../controllers/staffController';

function mockRes() {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

async function patch(body: any) {
  const res = mockRes();
  await updateStaffAvailability({
    params: { workspaceId: 'w1', staffId: 't1' }, body, user: { id: 'u1', organizerProfile: { id: 'o1' } },
  } as any, res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockWorkspaceFindUnique.mockResolvedValue({ id: 'w1', ownerId: 'o1' });
  mockBelongs.mockResolvedValue(true);
  mockUpdateAvailability.mockResolvedValue({ id: 'a1' });
});

describe('staff availability', () => {
  it('saves the times it was given, including clearing one', async () => {
    const res = await patch({ monStartTime: '08:00', monEndTime: null });
    expect(res.status).not.toHaveBeenCalled();
    expect(mockUpdateAvailability).toHaveBeenCalledWith('t1', { monStartTime: '08:00', monEndTime: null });
  });

  it('ignores every other field', async () => {
    await patch({ monStartTime: '08:00', teamMember: { update: {} }, teamMemberId: 't2', id: 'x' });
    expect(mockUpdateAvailability).toHaveBeenCalledWith('t1', { monStartTime: '08:00' });
  });

  it('refuses a time that is not HH:MM text', async () => {
    expect((await patch({ tueStartTime: '25:00' })).status).toHaveBeenCalledWith(400);
    expect((await patch({ tueStartTime: { set: '08:00' } })).status).toHaveBeenCalledWith(400);
    expect(mockUpdateAvailability).not.toHaveBeenCalled();
  });
});
