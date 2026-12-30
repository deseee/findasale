/**
 * Page side of the person check: one photo at a time to the worker, and a promise that always settles.
 * Whatever goes wrong (no worker, no download, bad photo, too slow) the answer is "no person seen", so adding
 * photos works exactly as it does without the check.
 */
import type { PhotoArea } from './decision';

export interface CheckRequest {
  id: number;
  rgba: Uint8ClampedArray;
  area: PhotoArea;
}
export type CheckAnswer = { id: number; person: boolean } | { id: number; error: string };

/** The parts of Worker used here. */
export interface WorkerLike {
  postMessage(message: CheckRequest, transfer: Transferable[]): void;
  terminate(): void;
  onmessage: ((e: MessageEvent<CheckAnswer>) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
}

export interface CheckerDeps {
  canRun: () => boolean;
  startWorker: () => WorkerLike;
  /** Shrinks the photo to the model's square. `cropped` applies the same 4:3 crop the upload gets. */
  sample: (photo: Blob, cropped: boolean) => Promise<{ rgba: Uint8ClampedArray; area: PhotoArea }>;
  isOffline: () => boolean;
  /** Called once when the check gives up for this page visit. */
  onGaveUp: (reason: string) => void;
  timeoutMs?: number;
  idleMs?: number;
}

export interface PersonChecker {
  /** Starts the download early (when the camera opens) so the first photo is answered quickly. */
  warm: () => void;
  /** Never rejects. */
  check: (photo: Blob, cropped: boolean) => Promise<boolean>;
}

export function createPersonChecker(deps: CheckerDeps): PersonChecker {
  const timeoutMs = deps.timeoutMs ?? 30_000; // the first photo includes the download
  const idleMs = deps.idleMs ?? 60_000;
  let worker: WorkerLike | null = null;
  let broken: string | null = null; // the worker died before a photo was waiting on it
  let gaveUp = false;
  let nextId = 1;
  let line: Promise<unknown> = Promise.resolve();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    clearTimeout(idleTimer);
    worker?.terminate();
    worker = null;
  };
  const restIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(stop, idleMs);
  };
  const fail = (reason: string) => {
    stop();
    if (deps.isOffline() || gaveUp) return; // no signal in the building: try again with a later photo
    gaveUp = true;
    deps.onGaveUp(reason);
  };
  const running = (): WorkerLike => {
    if (!worker) {
      broken = null;
      worker = deps.startWorker();
      worker.onerror = (e) => {
        broken = e?.message || 'worker failed';
      };
    }
    return worker;
  };

  const ask = (w: WorkerLike, rgba: Uint8ClampedArray, area: PhotoArea) =>
    new Promise<boolean>((resolve, reject) => {
      if (broken) return reject(new Error(broken));
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
      w.onmessage = ({ data }) => {
        if (data.id !== id) return;
        clearTimeout(timer);
        if ('error' in data) reject(new Error(data.error));
        else resolve(data.person);
      };
      w.onerror = (e) => {
        clearTimeout(timer);
        reject(new Error(e?.message || 'worker failed'));
      };
      w.postMessage({ id, rgba, area }, [rgba.buffer as ArrayBuffer]);
    });

  const runOne = async (photo: Blob, cropped: boolean): Promise<boolean> => {
    if (gaveUp || !deps.canRun()) return false;
    let small: Awaited<ReturnType<CheckerDeps['sample']>>;
    try {
      small = await deps.sample(photo, cropped);
    } catch {
      return false; // this one photo could not be read; the next one may be fine
    }
    clearTimeout(idleTimer);
    try {
      const person = await ask(running(), small.rgba, small.area);
      restIdle();
      return person;
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  return {
    warm: () => {
      if (gaveUp || worker || !deps.canRun() || deps.isOffline()) return;
      try {
        running();
        restIdle();
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
    },
    check: (photo, cropped) => {
      const answer = line.then(() => runOne(photo, cropped));
      line = answer;
      return answer;
    },
  };
}
