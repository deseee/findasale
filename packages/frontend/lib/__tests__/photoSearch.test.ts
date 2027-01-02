/**
 * Photo search is in the search bar (a merge had dropped the button), and says why when it does not work.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_SEARCH_PHOTO_BYTES, PHOTO_SEARCH_DOWN, photoProblem, photoSearchError, photoWasRead } from '../photoSearch';

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

test('only a photo the server takes is sent', () => {
  assert.equal(photoProblem({ type: 'image/jpeg', size: MAX_SEARCH_PHOTO_BYTES }), null);
  assert.match(photoProblem({ type: 'application/pdf', size: 10 })!, /choose a photo/);
  assert.match(photoProblem({ type: 'image/png', size: MAX_SEARCH_PHOTO_BYTES + 1 })!, /10 MB/);
  assert.match(read('../backend/src/controllers/uploadController.ts'), /fileSize: 10 \* 1024 \* 1024/);
});

test('the limits explain themselves, other failures get a plain line', () => {
  const failed = (status: number, data: unknown) => photoSearchError({ response: { status, data } });
  assert.equal(failed(429, { error: 'Used up for visitors today.' }), 'Used up for visitors today.');
  assert.equal(failed(503, { error: 'Not available right now.' }), 'Not available right now.');
  assert.equal(failed(500, { error: 'Visual search failed' }), PHOTO_SEARCH_DOWN);
  assert.match(failed(400, { error: 'No image provided' }), /could not search with this photo/);
  assert.match(photoSearchError(new Error('Network Error')), /could not search with this photo/);
});

test('no labels means the picture service gave no answer, not that nothing matches', () => {
  assert.equal(photoWasRead({ detectedLabels: ['Lamp'] }), true); // no matches is an answer
  assert.equal(photoWasRead({ detectedLabels: [] }), false);
  assert.equal(photoWasRead(undefined), false);
  assert.match(read('components/VisualSearchButton.tsx'), /else setError\(PHOTO_SEARCH_DOWN\)/);
});

test('a search by words, another tab or another filter takes the photo away', () => {
  assert.match(read('pages/search.tsx'), /JSON\.stringify\(\[wordSearches, q, tab, filters, itemSearch\]\)/);
  assert.match(read('components/VisualSearchButton.tsx'), /if \(searched\.current === wordSearch\) return;[^}]*reset\(\);\s+onClear\(\);/);
});

test('the button is in the search bar, and a photo without matches says so', () => {
  const page = read('pages/search.tsx');
  assert.match(page, /<VisualSearchButton\s+onResults=\{showPhotoResults\}\s+onClear=\{clearPhotoResults\}/);
  assert.match(page, /const isShowingVisualResults = !!visualResults;/);
  assert.match(read('components/VisualSearchButton.tsx'), /aria-label="Search by photo"/);
});

test('the route still has its limits', () => {
  const route = read('../backend/src/routes/search.ts').split("router.post('/visual'")[1];
  assert.match(route, /isAICostCeilingExceeded\(\)/);
  assert.match(route, /takeVisitorAiCall\('visual_search'\)/);
});
