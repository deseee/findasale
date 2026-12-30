/**
 * A page asks once for what is not there, and a sale page asks once for its sale.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { retryOnce } from '../queryRetry';

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const answer = (status: number) => ({ response: { status } });

test('a refusal is final', () => {
  for (const status of [400, 401, 403, 404, 409, 410, 429]) assert.equal(retryOnce(0, answer(status)), false, String(status));
});

test('a lost connection, a timeout and a server error get one more try', () => {
  for (const error of [new Error('Network Error'), answer(408), answer(500), answer(503)]) {
    assert.equal(retryOnce(0, error), true);
    assert.equal(retryOnce(1, error), false);
  }
});

test('it is the default, and the treasure hunt box uses the sale the page has', () => {
  assert.match(read('pages/_app.tsx'), /retry: retryOnce,/);
  assert.doesNotMatch(read('components/HuntSummary.tsx'), /useQuery|api\.get/);
  assert.match(read('pages/sales/[id].tsx'), /<HuntSummary saleId=\{sale\.id\} clues=\{sale\.treasureHuntQRClues\} enabled=\{sale\.treasureHuntEnabled\} \/>/);
});
