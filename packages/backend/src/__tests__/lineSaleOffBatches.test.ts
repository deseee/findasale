/**
 * Telling the people in a line that the sale was called off (services/lineSaleOffService.ts): a long line is told in batches,
 * so it never takes every database connection, and one person who cannot be told keeps nobody else from hearing it.
 * Who is told, and that it happens once, is in deletedSaleActions.test.ts.
 */
let mockBusy = 0;
let mockMost = 0;
const mockTold: string[] = [];
jest.mock('../lib/notificationService', () => ({
  createNotification: async ({ userId }: { userId: string }) => {
    mockMost = Math.max(mockMost, ++mockBusy);
    await new Promise((resolve) => setImmediate(resolve));
    mockBusy--;
    if (userId === 'p7') throw new Error('no such user');
    mockTold.push(userId);
  },
}));
jest.mock('../lib/prisma', () => ({ prisma: { pushSubscription: { findMany: async ({ where }: any) => { if (where.userId === 'p8') throw new Error('gone'); return []; } } } }));
jest.mock('../lib/lineQueue', () => ({}));
jest.mock('../utils/webpush', () => ({ sendPushNotification: jest.fn() }));

import { tellPeopleInLine } from '../services/lineSaleOffService';

it('tells 130 people, 20 at a time, first in line first', async () => {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const line = Array.from({ length: 130 }, (_, i) => `p${i}`);
  await tellPeopleInLine(line, { id: 's1', title: 'Yard sale' }, 'deleted');
  expect(mockTold).toEqual(line.filter((id) => id !== 'p7'));
  expect(mockMost).toBe(20);
  quiet.mockRestore();
});
