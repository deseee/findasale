/** Expired passes with no billing processor are ended too; Square-billed ones stay with the billing job. */
const mockJobs: Array<() => Promise<void>> = [];
jest.mock('node-cron', () => {
  const schedule = (_expr: string, fn: () => Promise<void>) => { mockJobs.push(fn); return {}; };
  return { __esModule: true, default: { schedule }, schedule };
});
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
const mockUpdateMany = jest.fn();
jest.mock('../../lib/prisma', () => ({ prisma: { user: { updateMany: (...a: any[]) => mockUpdateMany(...a) } } }));

import '../huntPassExpiryCron';

it('names a null processor beside "not square"', async () => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockUpdateMany.mockResolvedValue({ count: 0 });
  await mockJobs[0]();
  const { where, data } = mockUpdateMany.mock.calls[0][0];
  expect(where.huntPassActive).toBe(true);
  expect(where.huntPassExpiry.lt).toBeInstanceOf(Date);
  expect(where.OR).toEqual([{ huntPassBillingProcessor: null }, { huntPassBillingProcessor: { not: 'square' } }]);
  expect(data).toEqual({ huntPassActive: false });
});
