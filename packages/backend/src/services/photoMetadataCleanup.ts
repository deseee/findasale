/**
 * photoMetadataCleanup.ts: takes the location out of photos that were stored before new uploads were cleaned
 * (utils/imageMetadata.ts). Run by scripts/clean-photo-locations.ts; nothing calls it on its own.
 *
 * Each photo keeps its public id, so every address already in use goes on working. The file as it was is copied to
 * private storage first, and nothing is replaced when that copy fails; restorePhotos() puts the originals back.
 */
import axios from 'axios';
import { v2 as cloudinary } from 'cloudinary';
import { hasEmbeddedLocation, prepareImageForPublicUpload } from '../utils/imageMetadata';
import { keepPrivateObject, listPrivateKeys, PHOTO_ORIGINALS_PREFIX, readPrivateObject } from './video/r2Client';

export interface StoredPhoto { public_id: string; format: string; bytes: number; created_at: string; secure_url: string }
export interface CleanupOptions { apply: boolean; before: Date; includeScraped: boolean; limit: number }
export interface CleanupResult { looked: number; withLocation: number; bytesToReplace: number; replaced: number; stillServed: string[]; failed: string[] }

const HEAD_BYTES = 256 * 1024; // a JPEG has its Exif and XMP at the start; other formats are read whole
const AT_ONCE = 6;

export const storage = {
  async *photos(): AsyncGenerator<StoredPhoto> {
    let next_cursor: string | undefined;
    do {
      const page: any = await cloudinary.api.resources({ resource_type: 'image', type: 'upload', prefix: 'findasale', max_results: 500, next_cursor });
      yield* page.resources as StoredPhoto[];
      next_cursor = page.next_cursor;
    } while (next_cursor);
  },
  async read(url: string, headOnly = false): Promise<Buffer> {
    const { data } = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000, headers: headOnly ? { Range: `bytes=0-${HEAD_BYTES - 1}` } : {} });
    return Buffer.from(data);
  },
  replace: (publicId: string, file: Buffer, options: object): Promise<void> =>
    new Promise((resolve, reject) => {
      cloudinary.uploader
        .upload_stream({ resource_type: 'image', public_id: publicId, overwrite: true, invalidate: true, ...options }, (err) => (err ? reject(err) : resolve()))
        .end(file);
    }),
  keep: keepPrivateObject,
  readKept: readPrivateObject,
  listKept: listPrivateKeys,
};

const reason = (err: any): string => err?.message || err?.error?.message || String(err);
const keptAs = (photo: StoredPhoto): string => `${PHOTO_ORIGINALS_PREFIX}${photo.public_id}.${photo.format}`;

async function inParallel<T>(items: AsyncIterable<T> | Iterable<T>, work: (item: T) => Promise<void>): Promise<void> {
  const running = new Set<Promise<void>>();
  for await (const item of items) {
    const job: Promise<void> = work(item).finally(() => running.delete(job));
    running.add(job);
    if (running.size >= AT_ONCE) await Promise.race(running);
  }
  await Promise.all(running);
}

export async function cleanStoredPhotos(options: CleanupOptions, log: (line: string) => void = console.log): Promise<CleanupResult> {
  const result: CleanupResult = { looked: 0, withLocation: 0, bytesToReplace: 0, replaced: 0, stillServed: [], failed: [] };

  async function* chosen(): AsyncGenerator<StoredPhoto> {
    for await (const photo of storage.photos()) {
      if (new Date(photo.created_at) >= options.before) continue;
      if (!options.includeScraped && photo.public_id.startsWith('findasale/scraped/')) continue;
      if (result.withLocation >= options.limit) return;
      yield photo;
    }
  }

  await inParallel(chosen(), async (photo) => {
    try {
      const isJpeg = photo.format === 'jpg' || photo.format === 'jpeg';
      const start = await storage.read(photo.secure_url, isJpeg);
      result.looked += 1;
      if (result.looked % 500 === 0) log(`${result.looked} looked at, ${result.withLocation} with a location`);
      if (!hasEmbeddedLocation(start) || result.withLocation >= options.limit) return;
      result.withLocation += 1;
      result.bytesToReplace += photo.bytes;
      if (!options.apply) return;

      const original = isJpeg ? await storage.read(photo.secure_url) : start;
      const cleaned = prepareImageForPublicUpload(original);
      if (!Object.keys(cleaned.uploadOptions).length && hasEmbeddedLocation(cleaned.buffer)) throw new Error('the location is still in the cleaned file');
      await storage.keep(keptAs(photo), original);
      await storage.replace(photo.public_id, cleaned.buffer, cleaned.uploadOptions);
      result.replaced += 1;
      // The address in use, old version number and all, is what visitors open.
      if (hasEmbeddedLocation(await storage.read(photo.secure_url, isJpeg))) result.stillServed.push(photo.public_id);
    } catch (err) {
      result.failed.push(`${photo.public_id}: ${reason(err)}`);
    }
  });
  return result;
}

/** Puts back the files as they were: one photo by its public id, or all of them. */
export async function restorePhotos(which: string): Promise<{ restored: number; failed: string[] }> {
  const keys = (await storage.listKept(PHOTO_ORIGINALS_PREFIX + (which === 'all' ? '' : `${which}.`)));
  const result = { restored: 0, failed: [] as string[] };
  await inParallel(keys, async (key) => {
    const publicId = key.slice(PHOTO_ORIGINALS_PREFIX.length).replace(/\.[^./]+$/, '');
    try {
      await storage.replace(publicId, await storage.readKept(key), {});
      result.restored += 1;
    } catch (err) {
      result.failed.push(`${publicId}: ${reason(err)}`);
    }
  });
  return result;
}
