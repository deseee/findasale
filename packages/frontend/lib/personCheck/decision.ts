/**
 * "There may be a person in this photo" check: the rules, with no browser or model code.
 *
 * The check runs on the organizer's own device, after a photo is already on its way. It never holds up an
 * upload, never says who somebody is, and only ever leads to a small notice with Retake / Keep it.
 *
 * A face detector cannot tell a real face from a printed one, and resale photos are full of printed faces
 * (record sleeves, portraits, magazines). Two rules keep that from becoming a nag:
 *  - MIN_SCORE is set high enough that ordinary items almost never trigger it (numbers below).
 *  - after two "Keep it" answers in a row the check goes quiet until the camera is opened again.
 */

/** The model looks at a 256 x 256 copy of the photo and scores 896 fixed positions in it. */
export const INPUT_SIZE = 256;
const GRID = [
  { stride: 16, perCell: 2 }, // 512 positions, small faces
  { stride: 32, perCell: 6 }, // 384 positions, large faces
];

/**
 * Picked on one set of labeled Open Images photos and then measured on a second, separate set (2026-12-29). At 0.75
 * the check fired on 1 of 400 household items, 1 of 100 hands, 1 of 150 dolls and statues and 81 of 200 printed
 * faces, and on 299 of 388 photos of real people (8 of 27 when the face was under a tenth of the photo's short side).
 * At 0.5 it already fired on 15% of plain items.
 */
export const MIN_SCORE = 0.75;
/** Face height as a share of the photo's short side. Below this nobody is recognizable. */
export const MIN_FACE = 0.06;
/** "Keep it" this many times in a row and the check stops for the rest of the session. */
export const KEEPS_BEFORE_QUIET = 2;

/** Where the photo sits inside the padded square, in model pixels. */
export interface PhotoArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Face {
  score: number;
  /** Face height divided by the photo's short side. */
  size: number;
}

/** Fits a photo inside the square the model wants, keeping its shape. */
export function fitPhoto(width: number, height: number): PhotoArea {
  const scale = INPUT_SIZE / Math.max(width, height, 1);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  return { x: Math.floor((INPUT_SIZE - w) / 2), y: Math.floor((INPUT_SIZE - h) / 2), width: w, height: h };
}

/**
 * Reads the model's raw answer. `scores` and `boxes` are the two grids, finest first; a box is 16 numbers of
 * which the first four are center x, center y, width and height, the center relative to its grid cell.
 * Overlapping hits on one face are not merged: the only question is whether there is any face at all.
 */
export function readFaces(scores: ArrayLike<number>[], boxes: ArrayLike<number>[], area: PhotoArea): Face[] {
  const faces: Face[] = [];
  const shortSide = Math.min(area.width, area.height);
  GRID.forEach(({ stride, perCell }, g) => {
    const cells = INPUT_SIZE / stride;
    for (let i = 0; i < cells * cells * perCell; i++) {
      const score = 1 / (1 + Math.exp(-scores[g][i]));
      if (!(score >= MIN_SCORE)) continue; // also drops NaN
      const cell = Math.floor(i / perCell);
      const cx = ((cell % cells) + 0.5) * stride + boxes[g][i * 16];
      const cy = (Math.floor(cell / cells) + 0.5) * stride + boxes[g][i * 16 + 1];
      // The padding around the photo is not part of it.
      if (cx < area.x || cy < area.y || cx > area.x + area.width || cy > area.y + area.height) continue;
      faces.push({ score, size: boxes[g][i * 16 + 3] / shortSide });
    }
  });
  return faces;
}

export function looksLikePerson(faces: Face[]): boolean {
  return faces.some((f) => f.score >= MIN_SCORE && f.size >= MIN_FACE);
}

export interface DeviceInfo {
  hasWorker: boolean;
  hasWasm: boolean;
  /** The visitor asked their browser to use less data. */
  saveData?: boolean;
  /** Rounded memory in GB; only some browsers report it. */
  memoryGb?: number;
}

/** Skips the check where it cannot run, or where about 1 MB of download and 60 MB of memory would hurt. */
export function deviceCanCheck(d: DeviceInfo): boolean {
  if (!d.hasWorker || !d.hasWasm || d.saveData) return false;
  return d.memoryGb === undefined || d.memoryGb >= 2;
}

/* ---------- which photo is being asked about, and what was answered ---------- */

export interface PersonNoticeState {
  /** Photos waiting for an answer, oldest first. */
  waiting: string[];
  /** Photos that are settled (kept, retaken or removed): never asked about again. */
  settled: string[];
  keepsInARow: number;
  quiet: boolean;
}

export const emptyNotices: PersonNoticeState = { waiting: [], settled: [], keepsInARow: 0, quiet: false };

const settle = (s: PersonNoticeState, key: string): PersonNoticeState => ({
  ...s,
  waiting: s.waiting.filter((k) => k !== key),
  settled: s.settled.includes(key) ? s.settled : [...s.settled, key],
});

export type PersonNoticeAction =
  | { type: 'found'; key: string }
  | { type: 'keep'; key: string }
  | { type: 'retake'; key: string }
  /** The photo went away some other way (deleted, item saved). Not an answer, so it does not count as a keep. */
  | { type: 'forget'; key: string }
  /** The camera was opened again: old questions go (no answer means the photo stays) and new ones may come. */
  | { type: 'newSession' };

export function personNotices(s: PersonNoticeState, a: PersonNoticeAction): PersonNoticeState {
  switch (a.type) {
    case 'found':
      if (s.quiet || s.settled.includes(a.key) || s.waiting.includes(a.key)) return s;
      return { ...s, waiting: [...s.waiting, a.key] };
    case 'keep': {
      if (!s.waiting.includes(a.key)) return s;
      const next = settle(s, a.key);
      const keepsInARow = s.keepsInARow + 1;
      if (keepsInARow < KEEPS_BEFORE_QUIET) return { ...next, keepsInARow };
      return { waiting: [], settled: [...next.settled, ...next.waiting], keepsInARow, quiet: true };
    }
    case 'retake':
      return { ...settle(s, a.key), keepsInARow: 0 };
    case 'forget':
      return settle(s, a.key);
    case 'newSession':
      return { waiting: [], settled: [...s.settled, ...s.waiting], keepsInARow: 0, quiet: false };
  }
}
