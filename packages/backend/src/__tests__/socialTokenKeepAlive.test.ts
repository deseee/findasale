import { isDueForKeepAlive } from '../services/social/tokenStore';

jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../utils/tokenCrypto', () => ({ encryptToken: (v: string) => v, decryptToken: (v: string) => v }));

const now = new Date('2026-12-23T12:00:00Z');
const days = (n: number) => new Date(now.getTime() + n * 86400000);
const account = (over: Record<string, unknown>) =>
  ({ platform: 'THREADS', isActive: true, tokenExpiresAt: days(45), lastRefreshedAt: days(-1), ...over }) as any;

describe('isDueForKeepAlive', () => {
  it('renews Instagram and Threads only inside the last 30 days of a live token', () => {
    for (const platform of ['INSTAGRAM', 'THREADS']) {
      expect(isDueForKeepAlive(account({ platform, tokenExpiresAt: days(45) }), now)).toBe(false);
      expect(isDueForKeepAlive(account({ platform, tokenExpiresAt: days(20) }), now)).toBe(true);
      expect(isDueForKeepAlive(account({ platform, tokenExpiresAt: days(-1) }), now)).toBe(false);
    }
  });

  it('renews Bluesky weekly', () => {
    expect(isDueForKeepAlive(account({ platform: 'BLUESKY', lastRefreshedAt: days(-6) }), now)).toBe(false);
    expect(isDueForKeepAlive(account({ platform: 'BLUESKY', lastRefreshedAt: days(-8) }), now)).toBe(true);
  });

  it('skips inactive accounts and other platforms', () => {
    expect(isDueForKeepAlive(account({ platform: 'BLUESKY', isActive: false, lastRefreshedAt: days(-30) }), now)).toBe(false);
    expect(isDueForKeepAlive(account({ platform: 'FACEBOOK_PAGE', tokenExpiresAt: days(1) }), now)).toBe(false);
  });
});
