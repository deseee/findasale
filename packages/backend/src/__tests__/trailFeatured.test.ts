/** Featured trails are an editorial placement: only an admin sets isFeatured, on create and on update. */
const mockUpdate = jest.fn();
const mockCreate = jest.fn();
const mockTrail = jest.fn();
const mockOrganizer = jest.fn();
jest.mock('../lib/prisma', () => ({
  prisma: {
    treasureTrail: {
      findUnique: (...a: any[]) => mockTrail(...a),
      update: (...a: any[]) => mockUpdate(...a),
      create: (...a: any[]) => mockCreate(...a),
    },
    organizer: { findUnique: (...a: any[]) => mockOrganizer(...a) },
    user: { findUnique: jest.fn(async () => ({ guildXp: 1000 })) },
  },
}));
jest.mock('../lib/placesService', () => ({ searchNearbyPlaces: jest.fn(), haversineDistance: jest.fn(), completionBonus: jest.fn() }));
jest.mock('../services/xpService', () => ({
  spendXp: jest.fn(async () => true), getSpendableXp: jest.fn(async () => 1000), awardXp: jest.fn(), applyHuntPassMultiplier: jest.fn(),
}));
jest.mock('../services/referralTrancheService', () => ({ referralTrancheService: {} }));
jest.mock('../services/qrScanGuardService', () => ({ qrScanConfig: () => ({}) }));
jest.mock('../lib/publicSaleGate', () => ({ GATE_ORGANIZER_SELECT: {}, gateSalesForViewer: jest.fn() }));
jest.mock('../lib/saleLocationPrivacy', () => ({ redactSaleLocation: jest.fn() }));

import { createTrail, updateTrail } from '../controllers/trailController';

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const update = async (user: any, body: any) => {
  const res = makeRes();
  await updateTrail({ params: { trailId: 't1' }, user, body } as any, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockTrail.mockResolvedValue({ organizerId: 'org1' });
  mockUpdate.mockResolvedValue({ id: 't1' });
  mockCreate.mockResolvedValue({ id: 't2' });
  mockOrganizer.mockImplementation(async ({ where }: any) => (where.userId === 'owner' ? { id: 'org1', sales: [{ id: 's1' }] } : null));
});

describe('trail isFeatured', () => {
  it('an organizer edits their own trail, and isFeatured is ignored', async () => {
    await update({ id: 'owner', role: 'ORGANIZER' }, { name: 'River loop', isFeatured: true });
    expect(mockUpdate.mock.calls[0][0].data).toEqual({ name: 'River loop' });
  });

  it('an admin features any trail, and changes nothing else on a trail that is not theirs', async () => {
    await update({ id: 'admin', role: 'ADMIN' }, { name: 'New name', isFeatured: true });
    expect(mockUpdate.mock.calls[0][0].data).toEqual({ isFeatured: true });
  });

  it('anyone else is refused', async () => {
    const res = await update({ id: 'other', role: 'ORGANIZER' }, { isFeatured: true });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('creating a trail never sets it', async () => {
    await createTrail({ user: { id: 'owner', role: 'ORGANIZER' }, body: { name: 'River loop', saleId: 's1', isFeatured: true } } as any, makeRes());
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].data).not.toHaveProperty('isFeatured');
  });
});
