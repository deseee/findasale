// A storefront is always open; the dates stored on it are placeholders and months old. Run: pnpm test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { formatSaleDate, formatSaleDateRange } from '../saleDates';

const storefront = { isOngoing: true, startDate: '2026-06-29T00:00:00.000Z', endDate: '2026-07-29T00:00:00.000Z', state: 'MI' };

test('a storefront is "Always open", not a sale of last summer', () => {
  assert.equal(formatSaleDate(storefront, 'startDate'), 'Always open');
  assert.equal(formatSaleDate(storefront, 'endDate'), 'Always open');
  assert.equal(formatSaleDateRange(storefront), 'Always open');
  assert.equal(formatSaleDateRange({ ...storefront, isOngoing: false }), 'Jun 29 – Jul 29');
});

test('the organizer pages never file a storefront under past sales', () => {
  const page = (file: string) => fs.readFileSync(path.join(__dirname, '../../pages', file), 'utf8');
  assert.match(page('organizers/[id].tsx'), /!s\.isOngoing && \(clientNow \? new Date\(s\.endDate\) < clientNow/);
  assert.match(page('organizer/storefront/[slug].tsx'), /!sale\.isOngoing && saleEnd < now/);
});
