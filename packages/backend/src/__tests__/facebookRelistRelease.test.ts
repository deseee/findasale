import { listingStateForAutoQueue, blocksAutoQueue, RELIST_ALLOWED } from '../services/singleUnitRepost';

const row = (action: string, at: string, lastErrorMessage: string | null = null) =>
  ({ action, status: action === 'POST' ? 'POSTED' : 'REMOVED', platform: 'FACEBOOK', createdAt: new Date(at), lastErrorMessage }) as any;

describe('releasing a removed Facebook item', () => {
  const removed = [row('POST', '2026-01-01'), row('REMOVE', '2026-01-02')];
  it('holds a plainly removed item and offers it again once released', () => {
    expect(blocksAutoQueue(listingStateForAutoQueue(removed, 'FACEBOOK', 1))).toBe(true);
    expect(listingStateForAutoQueue([...removed, row('REMOVE', '2026-01-03', RELIST_ALLOWED)], 'FACEBOOK', 1)).toBe('not_listed');
  });
  it('holds it again after a later removal', () => {
    const rows = [...removed, row('REMOVE', '2026-01-03', RELIST_ALLOWED), row('POST', '2026-01-04'), row('REMOVE', '2026-01-05')];
    expect(listingStateForAutoQueue(rows, 'FACEBOOK', 1)).toBe('removed_hold');
  });
});
