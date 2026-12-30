/**
 * Web worker for the person check: keeps the model off the page's own thread, so the camera never stutters,
 * and gives all of its memory back when it is closed. Every file it fetches is served from finda.sale.
 */
import { setWasmPaths } from '@tensorflow/tfjs-backend-wasm';
import { loadFaceModel, photoHasPerson } from './model';
import type { CheckAnswer, CheckRequest } from './client';

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<CheckRequest>) => void) | null;
  postMessage: (m: CheckAnswer) => void;
};

const simd = new URL('@tensorflow/tfjs-backend-wasm/dist/tfjs-backend-wasm-simd.wasm', import.meta.url).href;
setWasmPaths({
  'tfjs-backend-wasm.wasm': new URL('@tensorflow/tfjs-backend-wasm/dist/tfjs-backend-wasm.wasm', import.meta.url).href,
  'tfjs-backend-wasm-simd.wasm': simd,
  'tfjs-backend-wasm-threaded-simd.wasm': simd, // the library insists on a third entry; model.ts turns threads off
});

const get = async (url: URL): Promise<Response> => {
  const res = await fetch(url.href);
  if (!res.ok) throw new Error(`${res.status} for ${url.pathname}`);
  return res;
};

const model = (async () => {
  const [topology, weights] = await Promise.all([
    get(new URL('./model/blazeface-back.json', import.meta.url)).then((r) => r.json()),
    get(new URL('./model/blazeface-back.bin', import.meta.url)).then((r) => r.arrayBuffer()),
  ]);
  return loadFaceModel({ topology, weights });
})();
model.catch(() => {}); // reported with the first photo below

scope.onmessage = async ({ data }) => {
  try {
    scope.postMessage({ id: data.id, person: photoHasPerson(await model, data.rgba, data.area) });
  } catch (err) {
    scope.postMessage({ id: data.id, error: err instanceof Error ? err.message : String(err) });
  }
};
