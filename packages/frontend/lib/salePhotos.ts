/**
 * The photos of a sale that already exists. They are sent only when the organizer changed them here, and then on top of what
 * the sale has by now: this page may not have loaded them yet, or another tab may have added one. Saving the whole list this
 * page happened to know wiped the others.
 * Tested in lib/__tests__/salePhotos.test.ts.
 */
export interface SalePhotos {
  urls: string[];
  /** What the sale had when this page last saw it. Empty for a sale that isn't on the server yet. */
  saved: string[];
}
interface Api {
  put: (url: string, body: any) => Promise<{ data: any }>;
  get: (url: string) => Promise<{ data: any }>;
}

export const NO_PHOTOS: SalePhotos = { urls: [], saved: [] };

const same = (a: string[], b: string[]) => a.length === b.length && a.every((url, i) => url === b[i]);
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((url) => typeof url === 'string') : []);

export const photosChanged = ({ urls, saved }: SalePhotos): boolean => !same(urls, saved);

/** What the sale should have: `now`, the photos it has, with what was added, removed or moved here. */
export function mergePhotos({ urls, saved }: SalePhotos, now: string[]): string[] {
  if (same(urls, saved)) return now;
  const kept = urls.filter((url) => !saved.includes(url) || now.includes(url)); // one removed elsewhere stays away
  const unseen = now.filter((url) => !saved.includes(url) && !urls.includes(url));
  // After the last one that was already on the sale, so its cover stays and what was added here comes behind.
  const at = kept.reduce((last, url, i) => (now.includes(url) ? i + 1 : last), 0);
  return [...kept.slice(0, at), ...unseen, ...kept.slice(at)];
}

/** After loading or saving the sale: its photos are `now`, and what was changed here meanwhile stays changed. */
export const seenPhotos = (photos: SalePhotos, now: unknown): SalePhotos => ({ urls: mergePhotos(photos, list(now)), saved: list(now) });

/**
 * When making the sale worked but its answer got lost: the photos that were `sent` with it and are on the sale count as seen, so
 * one that was removed here since is taken off instead of coming back.
 */
export const photosSentBefore = ({ urls, saved }: SalePhotos, sent: string[], now: unknown): SalePhotos => ({
  urls,
  saved: [...saved, ...list(now).filter((url) => sent.includes(url) && !saved.includes(url))],
});

/** Saves the changes made here. `now` is what the sale has, from the answer to the save just before. Returns what it has after. */
export async function savePhotoChanges(api: Pick<Api, 'put'>, id: string, photos: SalePhotos, now: unknown): Promise<string[]> {
  const has = Array.isArray(now) ? list(now) : photos.saved;
  const urls = mergePhotos(photos, has);
  if (!same(urls, has)) await api.put(`/sales/${id}`, { photoUrls: urls });
  return urls;
}

/** Another cover, or with null no longer this one. The other photos stay, and the next one becomes the cover. */
export async function changeCover(api: Api, id: string, cover: string | undefined, next: string | null): Promise<string[]> {
  const has = list((await api.get(`/sales/${id}`)).data?.photoUrls);
  const rest = cover ? has.filter((url) => url !== cover) : has;
  const urls = next ? [next, ...rest] : rest;
  if (!same(urls, has)) await api.put(`/sales/${id}`, { photoUrls: urls });
  return urls;
}

/** Takes one photo off the sale. The others stay, and without the cover the next one becomes it. */
export const removePhoto = (api: Api, id: string, url: string): Promise<string[]> => changeCover(api, id, url, null);

/** The copy in this browser of the photos of a half-made sale, so they come back with the rest of the draft. */
export function parseStoredPhotos(raw: string | null): SalePhotos {
  try {
    const stored = JSON.parse(raw || 'null');
    return { urls: list(stored?.urls), saved: list(stored?.saved) };
  } catch {
    return NO_PHOTOS;
  }
}
