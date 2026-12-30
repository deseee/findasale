/**
 * Loads and runs the face model. Runs in the web worker (worker.ts) and in the unit tests, so it takes its
 * files as plain data and touches no browser API.
 *
 * Model: Google MediaPipe BlazeFace, "back camera" version (see NOTICE-face-check.md). It answers "is there a face
 * shape here", nothing else: it has no notion of who anybody is and produces nothing that could be matched to a person.
 */
import { env, ready, setBackend, tensor4d } from '@tensorflow/tfjs-core';
import { GraphModel, loadGraphModel } from '@tensorflow/tfjs-converter';
import '@tensorflow/tfjs-backend-wasm';
import { INPUT_SIZE, looksLikePerson, PhotoArea, readFaces } from './decision';

export interface ModelFiles {
  /** blazeface-back.json, parsed. */
  topology: { format?: string; modelTopology: object; weightsManifest: { weights: any[] }[] };
  /** blazeface-back.bin */
  weights: ArrayBuffer;
}

const SCORES = ['Identity:0', 'Identity_1:0'];
const BOXES = ['Identity_2:0', 'Identity_3:0'];

export async function loadFaceModel(files: ModelFiles): Promise<GraphModel> {
  // One thread is plenty for one small photo; more would start further workers inside this one.
  env().set('WASM_HAS_MULTITHREAD_SUPPORT', false);
  if (!(await setBackend('wasm'))) throw new Error('wasm backend did not start');
  await ready();
  return loadGraphModel({
    load: async () => ({
      format: files.topology.format,
      modelTopology: files.topology.modelTopology,
      weightSpecs: files.topology.weightsManifest.flatMap((g) => g.weights),
      weightData: files.weights,
    }),
  });
}

/** `rgba` is the padded square copy of the photo, 4 bytes a pixel, as a canvas returns it. */
export function photoHasPerson(model: GraphModel, rgba: ArrayLike<number>, area: PhotoArea): boolean {
  const pixels = INPUT_SIZE * INPUT_SIZE;
  if (rgba.length !== pixels * 4) throw new Error(`expected ${pixels * 4} bytes, got ${rgba.length}`);
  const input = new Float32Array(pixels * 3);
  for (let i = 0; i < pixels; i++) {
    for (let c = 0; c < 3; c++) input[i * 3 + c] = rgba[i * 4 + c] / 127.5 - 1;
  }
  const image = tensor4d(input, [1, INPUT_SIZE, INPUT_SIZE, 3]);
  const out = model.execute(image, [...SCORES, ...BOXES]) as ReturnType<typeof tensor4d>[];
  try {
    const [s0, s1, b0, b1] = out.map((t) => t.dataSync());
    return looksLikePerson(readFaces([s0, s1], [b0, b1], area));
  } finally {
    image.dispose();
    out.forEach((t) => t.dispose());
  }
}
