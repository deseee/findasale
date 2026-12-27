/** GET /api/users/me: the caller's own row without credentials, internal columns or connected-account keys. */
const mockFindUnique = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: { user: { findUnique: (...a: any[]) => mockFindUnique(...a) } } }));
jest.mock('../middleware/auth', () => ({}));
jest.mock('../services/crewService', () => ({ handOffCrewsBeforeUserDeletion: jest.fn() }));
jest.mock('../utils/posAuth', () => ({ resolveOrganizerOrTeamMember: jest.fn() }));

import { getUserProfile } from '../controllers/userController';

const row = {
  id: 'u1', email: 'sam@example.com', name: 'Sam', streakPoints: 5, notificationPrefs: { emailWeeklyDigest: true }, userBadges: [],
  password: 'x', resetToken: 'x', resetTokenExpiry: new Date(), emailVerificationToken: 'x', emailVerificationTokenExpiry: new Date(),
  deviceFingerprint: 'x', fraudSuspect: false,
  organizer: {
    id: 'org1', businessName: 'Maple Co', squareOnboarded: true, subscriptionTier: 'PRO',
    squareAccessTokenEncrypted: 'x', squareRefreshTokenEncrypted: 'x', shopifyAccessToken: 'x',
  },
};

const call = async (user: any, found: any = row) => {
  mockFindUnique.mockResolvedValue(found);
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  await getUserProfile({ user } as any, res);
  return res;
};

describe('getUserProfile', () => {
  it('keeps what the pages use', async () => {
    const body = (await call({ id: 'u1' })).json.mock.calls[0][0];
    expect(body).toMatchObject({ id: 'u1', email: 'sam@example.com', streakPoints: 5, notificationPrefs: { emailWeeklyDigest: true } });
    expect(body.organizer).toEqual({ id: 'org1', businessName: 'Maple Co', squareOnboarded: true, subscriptionTier: 'PRO' });
  });

  it('leaves out credentials, account tokens and internal columns', async () => {
    const body = (await call({ id: 'u1' })).json.mock.calls[0][0];
    for (const key of ['password', 'resetToken', 'resetTokenExpiry', 'emailVerificationToken', 'emailVerificationTokenExpiry', 'deviceFingerprint', 'fraudSuspect']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it('a shopper without an organizer profile gets null there, and a signed-out caller gets 401', async () => {
    expect((await call({ id: 'u1' }, { ...row, organizer: null })).json.mock.calls[0][0].organizer).toBeNull();
    expect((await call(undefined)).status).toHaveBeenCalledWith(401);
  });
});
