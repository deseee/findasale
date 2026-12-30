/**
 * One camera photo makes one item, however often the phone has to send it.
 *
 * The app gives every photo an ID of its own and sends that ID again on a retry. The item's primary key is worked out
 * from it (with the organizer and the sale), so the database itself refuses a second item for the same photo: two
 * requests at once, a retry an hour later or one that reaches another server all end up at the same row.
 */
import { createHash, randomBytes } from 'crypto';
import { prisma } from '../lib/prisma';
import { redis } from '../lib/redis';

const CAPTURE_ID = /^[A-Za-z0-9_-]{16,64}$/;

export const isCaptureId = (value: unknown): value is string => typeof value === 'string' && CAPTURE_ID.test(value);

/** The item ID for a photo. Same shape as the generated ones ("c" and 24 letters or digits). */
export function capturedItemId(organizerId: string, saleId: string, captureId: string): string {
  const hash = createHash('sha256').update(JSON.stringify([organizerId, saleId, captureId])).digest('hex');
  return 'c' + BigInt('0x' + hash).toString(36).padStart(50, '0').slice(-24);
}

/**
 * The file name of a photo carries its item's ID, so it can still be told apart after others were added to the item or
 * put before it. Every try gets a name of its own: deleting the file of one that came too late must not hit the first.
 */
export const capturedPhotoName = (itemId: string): string => `${itemId}_${randomBytes(6).toString('hex')}`;
export const isCapturedPhoto = (url: string, itemId: string): boolean => url.includes(`/${itemId}_`);

export interface CapturedItem {
  id: string;
  photoUrls: string[];
}

export const findCapturedItem = (itemId: string): Promise<CapturedItem | null> =>
  prisma.item.findUnique({ where: { id: itemId }, select: { id: true, photoUrls: true } });

/** True when the photo's item was made and then deleted. A late retry must not bring it back. */
export const wasDeleted = async (itemId: string): Promise<boolean> =>
  (await prisma.itemDeletionLog.findFirst({ where: { itemId }, select: { id: true } })) !== null;

// A photo taken back while its upload may still be running here. The upload makes the item and then looks for this
// mark; taking back leaves the mark and then looks for the item. Whichever comes second sees the other.
const TAKEN_BACK_SECONDS = 24 * 60 * 60;
const takenBackKey = (itemId: string) => `capture:takenBack:${itemId}`;

export const markTakenBack = (itemId: string): Promise<void> => redis.setex(takenBackKey(itemId), TAKEN_BACK_SECONDS, '1');
export const isTakenBack = async (itemId: string): Promise<boolean> => (await redis.get(takenBackKey(itemId))) !== null;
