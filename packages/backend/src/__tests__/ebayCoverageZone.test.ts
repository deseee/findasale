/** coverageZoneForOrigin: the ZIP decides first, and a ZIP is never kept in memory (the preview takes it from the request). */
jest.mock('../lib/prisma', () => ({ prisma: {} }));

import { coverageZoneForOrigin } from '../services/ebayRateEstimateService';

describe('coverageZoneForOrigin', () => {
  it('uses the first digit of the ZIP, before the profile location', () => {
    expect(coverageZoneForOrigin({ zip: '49079' })).toBe('z8');
    expect(coverageZoneForOrigin({ zip: '60601', lat: 47.6, lng: -122.3 })).toBe('z7');
  });

  it('falls back to the profile location, then to z6', () => {
    expect(coverageZoneForOrigin({ zip: null, lat: 47.6, lng: -122.3 })).toBe('z8');
    expect(coverageZoneForOrigin({ zip: 'none' })).toBe('z6');
  });

  it('does not store the ZIP', () => {
    const set = jest.spyOn(Map.prototype, 'set');
    try {
      coverageZoneForOrigin({ zip: '1'.repeat(1000) });
      expect(set.mock.calls.length).toBe(0);
      coverageZoneForOrigin({ zip: 'x'.repeat(1000), lat: 1, lng: 2 });
      expect(set.mock.calls.every(([key]) => String(key).length < 100)).toBe(true);
    } finally {
      set.mockRestore();
    }
  });
});
