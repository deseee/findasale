/** Photo search on the search page: what can be sent, and what to say when it does not work. */

/** The server's limit for one photo (packages/backend/src/controllers/uploadController.ts). */
export const MAX_SEARCH_PHOTO_BYTES = 10 * 1024 * 1024;

export function photoProblem(file: { type: string; size: number }): string | null {
  if (!file.type.startsWith('image/')) return 'Please choose a photo.';
  if (file.size > MAX_SEARCH_PHOTO_BYTES) return 'This photo is larger than 10 MB. Please choose a smaller one.';
  return null;
}

export const PHOTO_SEARCH_DOWN = "Photo search isn't working right now. Please try again later, or search by text.";

/**
 * The picture service names something in every photo. When it can't be reached, the server answers with no labels at all
 * (getVisionLabels in cloudAIService.ts), so that is not the same as "nothing matches your photo".
 */
export const photoWasRead = (found: { detectedLabels?: string[] } | null | undefined): boolean => !!found?.detectedLabels?.length;

/** The server explains its own refusals (used up for today, not available right now). Anything else gets a plain line. */
export function photoSearchError(error: unknown): string {
  const response = (error as { response?: { status?: number; data?: { error?: unknown; message?: unknown } } } | null)?.response;
  const said = response?.data?.error ?? response?.data?.message;
  if (typeof said === 'string' && (response?.status === 429 || response?.status === 503)) return said;
  if ((response?.status ?? 0) >= 500) return PHOTO_SEARCH_DOWN;
  return 'We could not search with this photo. Try another one, or search by text.';
}
