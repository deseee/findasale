/** The clean-up of photos stored with a location in them: what it picks, in which order it works, and the way back. */
jest.mock('../services/video/r2Client', () => ({
  PHOTO_ORIGINALS_PREFIX: 'photo-originals/', keepPrivateObject: jest.fn(), readPrivateObject: jest.fn(), listPrivateKeys: jest.fn(),
}));
jest.mock('cloudinary', () => ({ v2: { api: {}, uploader: {} } }));

import { hasEmbeddedLocation } from '../utils/imageMetadata';
import { cleanStoredPhotos, restorePhotos, storage, type StoredPhoto } from '../services/photoMetadataCleanup';

/** A tiny JPEG whose Exif block has a GPS section, with or without a latitude in it. */
function jpeg(latitude: boolean): Buffer {
  const tiff = Buffer.alloc(44);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x8825, 10);
  tiff.writeUInt16BE(4, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt32BE(26, 18);
  tiff.writeUInt16BE(1, 26);
  tiff.writeUInt16BE(latitude ? 0x0002 : 0x0000, 28);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, body.length + 2]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), head, body, Buffer.from([0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0xd9])]);
}

const photo = (id: string, created_at = '2026-11-01T00:00:00Z'): StoredPhoto => ({ public_id: id, format: 'jpg', bytes: 100, created_at, secure_url: `https://img.example/v1/${id}.jpg` });
const options = { apply: true, before: new Date('2026-12-27T21:30:00Z'), includeScraped: false, limit: Infinity };
let files: Record<string, Buffer>;
let done: string[];

beforeEach(() => {
  files = { 'findasale/a': jpeg(true), 'findasale/b': jpeg(false), 'findasale/new': jpeg(true), 'findasale/scraped/c': jpeg(true) };
  done = [];
  const idOf = (url: string) => url.replace('https://img.example/v1/', '').replace('.jpg', '');
  jest.spyOn(storage, 'photos').mockImplementation(async function* () {
    yield photo('findasale/a'); yield photo('findasale/b'); yield photo('findasale/scraped/c'); yield photo('findasale/new', '2026-12-28T00:00:00Z');
  });
  jest.spyOn(storage, 'read').mockImplementation(async (url) => files[idOf(url)]);
  jest.spyOn(storage, 'keep').mockImplementation(async (key) => { done.push(`keep ${key}`); });
  jest.spyOn(storage, 'replace').mockImplementation(async (id, file) => { done.push(`replace ${id}`); files[id] = file; });
});
afterEach(() => jest.restoreAllMocks());

it('sees a location in Exif and XMP, and none in other files', () => {
  expect(hasEmbeddedLocation(jpeg(true))).toBe(true);
  expect(hasEmbeddedLocation(jpeg(false))).toBe(false);
  expect(hasEmbeddedLocation(Buffer.from('<rdf exif:GPSLatitude="1,2N"/>'))).toBe(true);
  expect(hasEmbeddedLocation(Buffer.from('Exif\0\0MM'))).toBe(false);
});

it('only counts unless told to apply', async () => {
  expect(await cleanStoredPhotos({ ...options, apply: false })).toMatchObject({ looked: 2, withLocation: 1, bytesToReplace: 100, replaced: 0 });
  expect(done).toEqual([]);
});

it('keeps the original first, replaces it under the same id, and finds nothing the second time', async () => {
  const original = files['findasale/a'];
  expect(await cleanStoredPhotos(options)).toMatchObject({ withLocation: 1, replaced: 1, stillServed: [], failed: [] });
  expect(done).toEqual(['keep photo-originals/findasale/a.jpg', 'replace findasale/a']);
  expect((storage.keep as jest.Mock).mock.calls[0][1].equals(original)).toBe(true);
  expect(hasEmbeddedLocation(files['findasale/a'])).toBe(false);
  expect(await cleanStoredPhotos(options)).toMatchObject({ withLocation: 0, replaced: 0 });
});

it('replaces nothing when the original could not be kept', async () => {
  (storage.keep as jest.Mock).mockRejectedValue(new Error('full'));
  expect(await cleanStoredPhotos(options)).toMatchObject({ replaced: 0, failed: ['findasale/a: full'] });
  expect(done).toEqual([]);
});

it('includes photos from other sites only when asked, and stops at the limit', async () => {
  expect((await cleanStoredPhotos({ ...options, apply: false, includeScraped: true })).withLocation).toBe(2);
  expect((await cleanStoredPhotos({ ...options, includeScraped: true, limit: 1 })).replaced).toBe(1);
});

it('puts the originals back', async () => {
  jest.spyOn(storage, 'listKept').mockResolvedValue(['photo-originals/findasale/a.jpg']);
  jest.spyOn(storage, 'readKept').mockResolvedValue(jpeg(true));
  expect(await restorePhotos('all')).toEqual({ restored: 1, failed: [] });
  expect(done).toEqual(['replace findasale/a']);
  expect(storage.listKept).toHaveBeenCalledWith('photo-originals/');
});
