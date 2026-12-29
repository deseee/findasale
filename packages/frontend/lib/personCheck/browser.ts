/** Browser wiring for the person check. One checker is shared by every photo box on the page. */
import * as Sentry from '@sentry/nextjs';
import { computeCropRect } from '../cropGeometry';
import { createPersonChecker, PersonChecker, WorkerLike } from './client';
import { deviceCanCheck, fitPhoto, INPUT_SIZE } from './decision';

/** Waits for a quiet moment so the upload's own image work goes first. */
const whenIdle = () =>
  new Promise<void>((resolve) => {
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(() => resolve(), { timeout: 1500 });
    else setTimeout(resolve, 200);
  });

async function sample(photo: Blob, cropped: boolean) {
  await whenIdle();
  const url = URL.createObjectURL(photo);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('unreadable photo'));
      img.src = url;
    });
    // Look only at what shoppers will get: a face the 4:3 crop cuts off is not worth a notice.
    const { sx, sy, sw, sh } = cropped
      ? computeCropRect(img.naturalWidth, img.naturalHeight)
      : { sx: 0, sy: 0, sw: img.naturalWidth, sh: img.naturalHeight };
    const area = fitPhoto(sw, sh);
    const canvas = document.createElement('canvas');
    canvas.width = INPUT_SIZE;
    canvas.height = INPUT_SIZE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('no canvas');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, INPUT_SIZE, INPUT_SIZE);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, area.x, area.y, area.width, area.height);
    return { rgba: ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data, area };
  } finally {
    URL.revokeObjectURL(url);
  }
}

let shared: PersonChecker | null = null;

export function personChecker(): PersonChecker {
  if (!shared) {
    shared = createPersonChecker({
      canRun: () => {
        const nav = navigator as Navigator & { connection?: { saveData?: boolean }; deviceMemory?: number };
        return deviceCanCheck({
          hasWorker: typeof Worker !== 'undefined',
          hasWasm: typeof WebAssembly !== 'undefined',
          saveData: nav.connection?.saveData,
          memoryGb: nav.deviceMemory,
        });
      },
      startWorker: () =>
        // The name is what next.config.js uses to keep these files out of every visitor's offline download.
        new Worker(/* webpackChunkName: "person-check" */ new URL('./worker.ts', import.meta.url)) as unknown as WorkerLike,
      sample,
      isOffline: () => navigator.onLine === false,
      // The old check silently did nothing for months. One quiet report per page visit, with no photo in it.
      onGaveUp: (reason) => Sentry.captureMessage('Person check in photos could not run', { level: 'info', extra: { reason } }),
    });
  }
  return shared;
}
