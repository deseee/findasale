import { deleteOldCrawlerVisits } from '../deleteOldCrawlerVisits';

it('deletes in pieces until one comes back short, and adds them up', async () => {
  const pieces = [1000, 1000, 40];
  const $executeRaw = jest.fn(async (..._args: any[]) => pieces.shift() ?? 0);
  await expect(deleteOldCrawlerVisits({ $executeRaw } as any, new Date('2026-10-31'))).resolves.toEqual({ count: 2040 });
  expect($executeRaw).toHaveBeenCalledTimes(3);
  expect($executeRaw.mock.calls[0].slice(1)).toEqual([new Date('2026-10-31'), 1000]);
});
