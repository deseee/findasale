import { closedByOurExtension } from '../services/facebookOwnClosures';
import { listingStateForAutoQueue, blocksAutoQueue } from '../services/singleUnitRepost';

const YANKEE_GIRL = 'cmo3ety6b006ljqsu4ugjy79u';

describe('a listing our extension closed is not a sale', () => {
  it('covers the wrongly closed items, including a posting row that predates the closure', () => {
    expect(closedByOurExtension(YANKEE_GIRL, new Date('2026-08-15T00:00:00Z'))).toBe(true);
    expect(closedByOurExtension(YANKEE_GIRL, undefined)).toBe(true);
  });
  it('is sold-checked again once listed again, and other items are untouched', () => {
    expect(closedByOurExtension(YANKEE_GIRL, new Date('2026-12-25T00:00:00Z'))).toBe(false);
    expect(closedByOurExtension('someOtherItem', undefined)).toBe(false);
  });
});

describe('auto queue does not repost a removed Facebook listing', () => {
  const rows = (reason: string | null) => [
    { action: 'POST', status: 'POSTED', createdAt: '2026-01-01T00:00:00Z' },
    { action: 'REMOVE', status: 'REMOVED', createdAt: '2026-01-02T00:00:00Z', lastErrorMessage: reason },
  ];
  it.each([null, 'rejected_by_facebook'])('holds it (%s)', (reason) => {
    expect(blocksAutoQueue(listingStateForAutoQueue(rows(reason), 'FACEBOOK', 1))).toBe(true);
  });
  it('still reposts after a sale with stock left', () => {
    expect(blocksAutoQueue(listingStateForAutoQueue(rows('sold_on_facebook'), 'FACEBOOK', 1))).toBe(false);
  });
});
