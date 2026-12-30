/**
 * One camera photo makes one item (POST /upload/rapidfire with a captureId): repeats, two at once, deleted items, and
 * photos taken back before, during and after their upload. The database here refuses a second row with the same id, as
 * the real one does.
 */
const items = new Map<string, any>();
const mockDeleted = new Set<string>();
const mockDestroy = jest.fn().mockResolvedValue(undefined);
const mockDebounceJob = jest.fn();
let uploads = 0;
let mockUploading: Promise<void> | null = null;

const SALES: Record<string, any> = {
  s1: { id: 's1', organizerId: 'o1', organizer: { id: 'o1', userId: 'u1', subscriptionTier: 'SIMPLE' } },
  s2: { id: 's2', organizerId: 'o2', organizer: { id: 'o2', userId: 'u2', subscriptionTier: 'SIMPLE' } },
};
const mockPrisma: any = {
  sale: { findUnique: jest.fn(async ({ where }: any) => SALES[where.id] ?? null) },
  item: {
    findUnique: jest.fn(async ({ where }: any) => items.get(where.id) ?? null),
    create: jest.fn(async ({ data }: any) => {
      const id = data.id ?? `generated-${items.size}`;
      if (items.has(id)) throw Object.assign(new Error('unique'), { code: 'P2002', meta: { target: ['id'] } });
      items.set(id, { ...data, id });
      return items.get(id);
    }),
    delete: jest.fn(async ({ where }: any) => items.delete(where.id)),
  },
  itemDeletionLog: { findFirst: jest.fn(async ({ where }: any) => (mockDeleted.has(where.itemId) ? { id: 'log' } : null)) },
  photo: { create: jest.fn().mockResolvedValue({}) },
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));
const mockMarks = new Map<string, string>();
jest.mock('../lib/redis', () => ({
  redis: {
    get: async (key: string) => mockMarks.get(key) ?? null,
    setex: async (key: string, _seconds: number, value: string) => void mockMarks.set(key, value),
  },
}));
jest.mock('cloudinary', () => ({
  v2: {
    config: jest.fn(),
    uploader: {
      upload_stream: (options: { public_id?: string }, done: (e: unknown, r: unknown) => void) => ({
        end: () => {
          uploads += 1;
          const id = `findasale/${options.public_id ?? `photo${uploads}`}`;
          (mockUploading ?? Promise.resolve()).then(() =>
            done(null, { public_id: id, secure_url: `https://res.cloudinary.com/demo/image/upload/v1/${id}.jpg` })
          );
        },
        on: () => undefined,
        once: () => undefined,
        emit: () => undefined,
        write: () => true,
      }),
      destroy: (...a: unknown[]) => mockDestroy(...a),
    },
  },
}));
jest.mock('../jobs/processRapidDraft', () => ({ enqueueProcessRapidDraft: mockDebounceJob }));
jest.mock('../lib/cloudinaryBandwidthTracker', () => ({ trackCloudinaryServe: jest.fn() }));
jest.mock('../lib/aiTagsQuotaTracker', () => ({ checkAiTagQuota: jest.fn().mockResolvedValue({ exceeded: false, remaining: 5, limit: 100 }) }));
jest.mock('../services/cloudAIService', () => ({ analyzeItemImage: jest.fn(), isCloudAIAvailable: () => false }));
['../services/imageMatchService', '../services/ebayImageSearchService', '../services/consignorTermsService'].forEach((p) =>
  jest.mock(p, () => ({}))
);
const mockGates = Object.fromEntries(
  ['requireOrganizerRole', 'validateBatchImageUrls', 'multerArrayCapped', 'multerSingleFriendly', 'organizerAiGate'].map((name) => [name, () => () => undefined])
);
jest.mock('../middleware/aiUploadGate', () => ({ resolveTier: (t: string) => t, getAiGate: jest.fn(), MAX_RAPID_BATCH_FILES: 5, ...mockGates }));
jest.mock('../utils/imageMetadata', () => ({ prepareImageForPublicUpload: (buffer: Buffer) => ({ buffer, uploadOptions: {} }) }));

const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
process.env.CLOUDINARY_CLOUD_NAME = 'demo';
const { uploadRapidfire, takeBackRapidfire, rapidfireAIDebounce } = require('../controllers/uploadController');
const { capturedItemId } = require('../services/captureIdempotency');

const JPEG = { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]), mimetype: 'image/jpeg' };
const run = async (handler: any, body: object, userId = 'u1') => {
  const res: any = {
    statusCode: 200,
    status(code: number) { this.statusCode = code; return this; },
    json(b: any) { this.body = b; return this; },
  };
  await handler({ user: { id: userId, roles: ['ORGANIZER'] }, body, file: JPEG }, res);
  return res;
};
const send = (captureId?: string, saleId = 's1', userId = 'u1') => run(uploadRapidfire, { saleId, captureId }, userId);
const takeBack = (captureId: string, saleId = 's1', userId = 'u1') => run(takeBackRapidfire, { saleId, captureId }, userId);
let n = 0;
const newCapture = () => `temp-00000000-0000-0000-0000-${String(++n).padStart(12, '0')}`;

beforeEach(() => {
  items.clear();
  mockDeleted.clear();
  mockDestroy.mockClear();
  uploads = 0;
  mockUploading = null;
});
afterAll(() => {
  rapidfireAIDebounce.forEach((t: NodeJS.Timeout) => clearTimeout(t));
  if (cloudName === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
  else process.env.CLOUDINARY_CLOUD_NAME = cloudName;
});

describe('POST /upload/rapidfire with a captureId', () => {
  it('a repeat returns the first item and uploads nothing', async () => {
    const id = newCapture();
    const first = await send(id);
    const again = await send(id);
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.body).toEqual({ itemId: first.body.itemId, status: 'DRAFT', photoUrl: first.body.photoUrl });
    expect(items.size).toBe(1);
    expect(uploads).toBe(1);
  });

  it('names the photo itself, wherever it is on the item by now, and never another one', async () => {
    const id = newCapture();
    const { itemId, photoUrl } = (await send(id)).body;
    const good = 'https://res.cloudinary.com/demo/image/upload/v1/findasale/good.jpg';
    for (const [photoUrls, own] of [
      [[good, photoUrl], photoUrl],
      [[photoUrl, good], photoUrl],
      [[good], null],
      [[], null],
    ]) {
      items.get(itemId).photoUrls = photoUrls;
      expect((await send(id)).body).toEqual({ itemId, status: 'DRAFT', photoUrl: own });
      expect((await takeBack(id)).body).toEqual({ itemId, status: 'DRAFT', photoUrl: own });
    }
  });

  it('/capture is the same route, for an app that must know that the server has the captureId', () => {
    const { default: router } = require('../routes/upload');
    const paths = router.stack.filter((l: any) => l.route?.stack.some((h: any) => h.handle === uploadRapidfire)).map((l: any) => l.route.path);
    expect(paths).toEqual([['/rapidfire', '/rapidfire/capture']]);
  });

  it('two at once make one item, and the image nobody uses is deleted', async () => {
    const id = newCapture();
    const [a, b] = await Promise.all([send(id), send(id)]);
    expect(a.body.itemId).toBe(b.body.itemId);
    expect(a.body.photoUrl).toBe(b.body.photoUrl);
    expect(items.size).toBe(1);
    expect(mockDestroy).toHaveBeenCalledTimes(1);
    expect(a.body.photoUrl).not.toContain(mockDestroy.mock.calls[0][0]);
  });

  it('the same id from another organizer or for another photo is another item', async () => {
    const id = newCapture();
    await send(id);
    await send(id, 's2', 'u2');
    await send(newCapture());
    expect(items.size).toBe(3);
    expect((await send(id, 's1', 'u2')).statusCode).toBe(403);
    expect(capturedItemId('o1', 's1', id)).toMatch(/^c[a-z0-9]{24}$/);
  });

  it('works as before without one, and refuses one that is too short to be unique', async () => {
    await send();
    await send();
    expect(items.size).toBe(2);
    for (const bad of ['', '1', 'a b c d e f g h i j k l']) expect((await send(bad)).statusCode).toBe(400);
    expect(items.size).toBe(2);
  });

  it('a deleted item does not come back', async () => {
    const id = newCapture();
    const { itemId } = (await send(id)).body;
    items.delete(itemId);
    mockDeleted.add(itemId);
    const late = await send(id);
    expect(late.statusCode).toBe(410);
    expect(items.size).toBe(0);
    expect(uploads).toBe(1);
  });
});

describe('POST /upload/rapidfire/take-back', () => {
  it('names the item of a photo whose answer got lost', async () => {
    const id = newCapture();
    const { itemId, photoUrl } = (await send(id)).body;
    expect((await takeBack(id)).body).toMatchObject({ itemId, photoUrl });
  });

  it('stops an upload that is still running, and one that comes later', async () => {
    const id = newCapture();
    let finish!: () => void;
    mockUploading = new Promise((r) => (finish = r));
    const running = send(id);
    await new Promise((r) => setImmediate(r));
    expect((await takeBack(id)).body).toEqual({ itemId: null });
    finish();
    expect((await running).statusCode).toBe(410);
    expect(items.size).toBe(0);
    expect(mockDestroy).toHaveBeenCalledTimes(1);
    expect((await send(id)).statusCode).toBe(410);
  });

  it("only for the organizer's own sale", async () => {
    const id = newCapture();
    await send(id);
    expect((await takeBack(id, 's1', 'u2')).statusCode).toBe(404);
    expect((await takeBack(id, 's2', 'u2')).body).toEqual({ itemId: null });
    expect((await takeBack('short')).statusCode).toBe(400);
    expect(items.size).toBe(1);
  });
});
