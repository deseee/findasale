/**
 * The print kit offers the line's check-in QR to anyone who has the line for that sale (2026-12-29).
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { saleHasLineQueue } from '../saleLineQueue';

const upgraded = { purchaseModel: 'ALA_CARTE', alaCarteFeePaid: true };

test('PRO and TEAMS have it on every sale', () => {
  assert.equal(saleHasLineQueue(true, {}), true);
});

test('a SIMPLE organizer has it only on a sale with the paid upgrade', () => {
  assert.equal(saleHasLineQueue(false, upgraded), true);
  assert.equal(saleHasLineQueue(false, { ...upgraded, alaCarteFeePaid: false }), false);
  assert.equal(saleHasLineQueue(false, { purchaseModel: null, alaCarteFeePaid: true }), false);
  assert.equal(saleHasLineQueue(false, {}), false);
  assert.equal(saleHasLineQueue(false, undefined), false);
});

test('the print kit gates both check-in QR blocks on it', () => {
  const page = fs.readFileSync(path.join(process.cwd(), 'pages/organizer/print-kit/[saleId].tsx'), 'utf8');
  assert.equal(page.split('{hasLineQueue && (').length - 1, 2);
});
