/**
 * Organizer activity feed: always the caller's own sales. The optional saleIds filter narrows that set and never adds to it.
 */
const mockSaleFindMany = jest.fn();
const mockEmpty = jest.fn();
jest.mock('../lib/prisma', () => ({
  prisma: {
    sale: { findMany: (...a: any[]) => mockSaleFindMany(...a) },
    favorite: { findMany: (...a: any[]) => mockEmpty(...a) },
    purchase: { findMany: (...a: any[]) => mockEmpty(...a) },
    saleRSVP: { findMany: (...a: any[]) => mockEmpty(...a) },
    message: { findMany: (...a: any[]) => mockEmpty(...a) },
    review: { findMany: (...a: any[]) => mockEmpty(...a) },
    itemReservation: { findMany: (...a: any[]) => mockEmpty(...a) },
  },
}));

import { getOrganizerActivityFeed } from '../services/organizerActivityFeedService';

const OWN = ['s1', 's2'];
beforeEach(() => {
  jest.clearAllMocks();
  mockEmpty.mockResolvedValue([]);
  // A stand-in for the database: applies the organizer and id filters it is given.
  mockSaleFindMany.mockImplementation(async ({ where }: any) =>
    where.organizerId === 'org1' ? OWN.filter((id) => !where.id || where.id.in.includes(id)).map((id) => ({ id })) : []
  );
});

describe('getOrganizerActivityFeed scope', () => {
  it('covers all of the organizer sales without a filter', async () => {
    await getOrganizerActivityFeed('org1');
    expect(mockEmpty.mock.calls[0][0].where.saleId).toEqual({ in: OWN });
  });

  it('narrows to the requested sale', async () => {
    await getOrganizerActivityFeed('org1', ['s2']);
    expect(mockEmpty.mock.calls[0][0].where.saleId).toEqual({ in: ['s2'] });
  });

  it('drops a sale of another organizer, alone or mixed with an own one', async () => {
    expect(await getOrganizerActivityFeed('org1', ['other'])).toEqual([]);
    expect(mockEmpty).not.toHaveBeenCalled();
    await getOrganizerActivityFeed('org1', ['s1', 'other']);
    expect(mockEmpty.mock.calls[0][0].where.saleId).toEqual({ in: ['s1'] });
  });
});
