/**
 * A shopper's place in the virtual line of a sale: what the server's answer means, and which lines this browser stands
 * in. The second is for a sale that is deleted or cancelled while people wait: its page then sends visitors to the city page, so
 * components/LineCalledOff.tsx looks here to tell them there.
 */

export interface LineState {
  canJoin: boolean;
  closed?: boolean;
  position?: number;
  aheadOfYou?: number;
  status?: 'WAITING' | 'NOTIFIED' | 'ENTERED' | 'CANCELLED';
  saleDeleted?: boolean; // or cancelled
  saleTitle?: string;
}

export const holdsPlace = (state: LineState | null | undefined): boolean =>
  state?.status === 'WAITING' || state?.status === 'NOTIFIED';

/** The sale was deleted or cancelled and this shopper is still in its line. */
export const isCalledOff = (state: LineState | null | undefined): boolean => !!state?.saleDeleted && holdsPlace(state);

/**
 * GET /lines/:saleId/my-position: 200 for someone in the line, 404 for anyone else (it says whether they can join).
 * Null means there is nothing to show: the line is over. For someone outside the line of a sale that was called off, only
 * that is told.
 */
export function readLineState(httpStatus: number, data: any): LineState | null {
  if (httpStatus === 404) {
    if (data?.saleDeleted) return { canJoin: false, saleDeleted: true };
    return { canJoin: !!data?.canJoin, closed: !!data?.closed };
  }
  if (data?.saleDeleted) return holdsPlace(data) ? { ...data, canJoin: false } : null;
  return data?.open === false ? null : (data as LineState);
}

const PLACES_KEY = 'fas_line_places';
const MAX_PLACES = 5;

interface Place {
  saleId: string;
  userId: string;
}

const readAll = (): Place[] => {
  try {
    const saved = JSON.parse(localStorage.getItem(PLACES_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter((place) => place?.saleId && place?.userId) : [];
  } catch {
    return [];
  }
};

/** The sales whose line this person stands in, as far as this browser knows. */
export const linePlaces = (userId: string): string[] =>
  readAll().filter((place) => place.userId === userId).map((place) => place.saleId);

/** Keep or drop the note that this person is in the line of this sale. */
export function noteLinePlace(saleId: string, userId: string, inLine: boolean): void {
  try {
    const others = readAll().filter((place) => place.saleId !== saleId || place.userId !== userId);
    const next = inLine ? [...others, { saleId, userId }].slice(-MAX_PLACES) : others;
    if (next.length === 0) localStorage.removeItem(PLACES_KEY);
    else localStorage.setItem(PLACES_KEY, JSON.stringify(next));
  } catch {
    // storage blocked: the sale page itself still shows their place
  }
}
