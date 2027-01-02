const mockFindMany = jest.fn();
jest.mock('../lib/prisma', () => ({ prisma: { sale: { findMany: (...a: any[]) => mockFindMany(...a) } } }));

import { markDateUnconfirmed } from '../lib/dateUnconfirmed';

beforeEach(() => mockFindMany.mockReset());

describe('markDateUnconfirmed', () => {
  it('flags only the sales whose listing says so, and sends no scraper payload', async () => {
    mockFindMany.mockResolvedValue([{ id: 'a', scrapedMetadata: { dateUnconfirmed: true, emails: ['x@example.com'] } }]);
    expect(await markDateUnconfirmed([{ id: 'a' }, { id: 'b' }])).toEqual([{ id: 'a', dateUnconfirmed: true }, { id: 'b' }]);
  });

  it('asks nothing for an empty list, and leaves the list alone when the lookup fails', async () => {
    expect(await markDateUnconfirmed([])).toEqual([]);
    expect(mockFindMany).not.toHaveBeenCalled();
    mockFindMany.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await markDateUnconfirmed([{ id: 'a' }])).toEqual([{ id: 'a' }]);
  });
});
