/**
 * "Retake" on a photo that may already be uploaded: work out what to undo.
 */

export interface SavedItem {
  photoUrls: string[];
  draftStatus?: string;
  /** Set as soon as the organizer changes anything on the item. */
  lastEditedAt?: string | null;
}

export type TakeBack = { do: 'nothing' } | { do: 'removePhoto'; index: number } | { do: 'deleteItem' };

/**
 * The item goes only when this photo is all there is to it: a draft the camera just made, that nobody has
 * edited and that has no other photo. In every other case only the photo goes and the item stays.
 * `mayDelete` is the caller's word that this photo made the item and nothing else is on its way to it.
 */
export function planTakeBack(item: SavedItem, url: string, mayDelete: boolean): TakeBack {
  const index = item.photoUrls.indexOf(url);
  if (index === -1) return { do: 'nothing' };
  const untouchedDraft = item.draftStatus !== 'PUBLISHED' && item.lastEditedAt === null;
  if (mayDelete && item.photoUrls.length === 1 && untouchedDraft) return { do: 'deleteItem' };
  return { do: 'removePhoto', index };
}

interface Api {
  get: (path: string) => Promise<{ data: any }>;
  delete: (path: string) => Promise<unknown>;
}

/**
 * Names the photo as well as its position: the list may have been reordered since it was read, and the server goes by
 * the address when it gets one.
 */
export const removePhotoPath = (itemId: string, index: number, url: string) =>
  `/items/${itemId}/photos/${index}?url=${encodeURIComponent(url)}`;

const lanes = new Map<string, Promise<unknown>>();

/**
 * Runs changes to one item's photos one after the other. The server reads the list, changes it and writes it back,
 * so two at once could lose a new photo or bring back a removed one.
 */
export function inTurn<T>(itemId: string, change: () => Promise<T>): Promise<T> {
  const result = (lanes.get(itemId) ?? Promise.resolve()).then(change);
  const over = result.then(
    () => {},
    () => {}
  );
  lanes.set(itemId, over);
  over.then(() => {
    if (lanes.get(itemId) === over) lanes.delete(itemId);
  });
  return result;
}

/**
 * Takes one uploaded photo back. Rejects if the server refuses, so the caller can say so. `mayDelete` is asked at
 * the last moment, because another photo may have set off for the item meanwhile.
 */
export function takeBackPhoto(api: Api, itemId: string, url: string, mayDelete: () => boolean): Promise<TakeBack> {
  return inTurn(itemId, () => takeBackNow(api, itemId, url, mayDelete));
}

async function takeBackNow(api: Api, itemId: string, url: string, mayDelete: () => boolean): Promise<TakeBack> {
  let data: any;
  try {
    ({ data } = await api.get(`/items/${itemId}/edit`));
  } catch (err: any) {
    if (err?.response?.status === 404) return { do: 'nothing' }; // the item was deleted meanwhile
    throw err;
  }
  const plan = planTakeBack({ ...data, photoUrls: data?.photoUrls ?? [] }, url, mayDelete());
  if (plan.do === 'deleteItem') await api.delete(`/items/${itemId}`);
  if (plan.do === 'removePhoto') await api.delete(removePhotoPath(itemId, plan.index, url));
  return plan;
}

/**
 * Matches picked files to the URLs of a batch upload. The server answers with the URLs of the files that
 * worked, in order, and names the ones that failed as "File 3: ...". Null for a file with no URL.
 */
export function urlsByFile(fileCount: number, urls: string[], partialErrors: string[] = []): (string | null)[] {
  const failed = new Set(partialErrors.map((e) => Number(/^File (\d+):/.exec(e)?.[1]) - 1));
  let next = 0;
  const out = Array.from({ length: fileCount }, (_, i) => (failed.has(i) ? null : urls[next++] ?? null));
  // If the two lists don't add up, a guess could remove the wrong photo.
  return next === urls.length ? out : out.map(() => null);
}
