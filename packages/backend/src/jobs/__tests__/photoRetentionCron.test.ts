/** A photo that another item or a sale still shows is not deleted. */
const mockJobs: Array<() => Promise<void>> = [];
jest.mock('node-cron', () => {
  const schedule = (_expr: string, fn: () => Promise<void>) => { mockJobs.push(fn); return {}; };
  return { __esModule: true, default: { schedule }, schedule };
});
jest.mock('../../utils/cronGuard', () => ({ cronGuard: (_o: any, fn: any) => fn }));
const mockFindMany = jest.fn();
const mockUpdateMany = jest.fn();
const mockQueryRaw = jest.fn();
const mockPost = jest.fn();
jest.mock('../../index', () => ({
  prisma: {
    item: { findMany: (...a: any[]) => mockFindMany(...a), updateMany: (...a: any[]) => mockUpdateMany(...a) },
    $queryRaw: (...a: any[]) => mockQueryRaw(...a),
  },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: any[]) => mockPost(...a) } }));

const savedEnv = { ...process.env };
let schedule: () => void;
beforeAll(() => {
  Object.assign(process.env, { CLOUDINARY_NAME: 'demo', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's' });
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  schedule = require('../photoRetentionCron').schedulePhotoRetentionCron;
  for (const m of ['error', 'warn', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  schedule();
});
afterAll(() => { process.env = savedEnv; });

const url = (id: string) => `https://res.cloudinary.com/demo/image/upload/v1/findasale/${id}.jpg`;

beforeEach(() => {
  mockPost.mockReset();
  mockUpdateMany.mockReset();
  mockQueryRaw.mockReset();
  mockPost.mockResolvedValue({ status: 200, data: { result: 'ok' } });
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockFindMany.mockReset();
  mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'i1', photoUrls: [url('own'), url('shared')] }]);
});

it('keeps the shared photo and does not mark the item as cleared', async () => {
  mockQueryRaw.mockResolvedValueOnce([{ used: false }]).mockResolvedValueOnce([{ used: true }]);
  await mockJobs[0]();
  expect(mockPost.mock.calls.map((c: any[]) => c[1].public_id)).toEqual(['findasale/own']);
  expect(mockUpdateMany).not.toHaveBeenCalled();
});

it('still deletes photos nothing else shows', async () => {
  mockQueryRaw.mockResolvedValue([{ used: false }]);
  await mockJobs[0]();
  expect(mockPost).toHaveBeenCalledTimes(2);
  expect(mockUpdateMany.mock.calls[0][0].data).toEqual({ deletedFromCloudinary: true, photoUrls: [] });
});
