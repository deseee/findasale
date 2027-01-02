/**
 * What a shopper in the virtual line is told, and what happens to their place when the sale is deleted.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isCalledOff, linePlaces, noteLinePlace, readLineState } from '../linePlace';

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
};

test('someone in an open line sees their place', () => {
  const state = readLineState(200, { position: 2, aheadOfYou: 1, status: 'WAITING', canJoin: true, open: true });
  assert.equal(state?.position, 2);
  assert.equal(isCalledOff(state), false);
});

test('a line that is over shows nothing', () => {
  assert.equal(readLineState(200, { position: 2, status: 'WAITING', open: false }), null);
});

test('a deleted sale tells the people still in its line, though the line is not open', () => {
  const answer = { position: 2, status: 'WAITING', canJoin: true, open: false, saleDeleted: true, saleTitle: 'Maple Street' };
  const state = readLineState(200, answer);
  assert.equal(isCalledOff(state), true);
  assert.equal(state?.canJoin, false);
  assert.equal(state?.saleTitle, 'Maple Street');
  assert.equal(isCalledOff(readLineState(200, { ...answer, status: 'NOTIFIED' })), true);
});

test('nobody else gets the card: gone in, left, or never in the line', () => {
  for (const status of ['ENTERED', 'CANCELLED']) assert.equal(readLineState(200, { status, saleDeleted: true }), null);
  const outside = readLineState(404, { canJoin: false, saleDeleted: true });
  assert.deepEqual(outside, { canJoin: false, saleDeleted: true }); // the sale's page can say it was called off
  assert.equal(isCalledOff(outside), false);
});

test('someone who is not in the line learns whether they can join', () => {
  assert.deepEqual(readLineState(404, { canJoin: true }), { canJoin: true, closed: false });
  assert.deepEqual(readLineState(404, { canJoin: false, closed: true }), { canJoin: false, closed: true });
  assert.deepEqual(readLineState(404, undefined), { canJoin: false, closed: false });
});

test('the browser remembers the lines each person stands in until they leave', () => {
  noteLinePlace('sale1', 'ann', true);
  noteLinePlace('sale1', 'ann', true);
  noteLinePlace('sale2', 'ann', true);
  noteLinePlace('sale1', 'bob', true);
  assert.deepEqual(linePlaces('ann'), ['sale1', 'sale2']);
  noteLinePlace('sale1', 'ann', false);
  assert.deepEqual(linePlaces('ann'), ['sale2']);
  assert.deepEqual(linePlaces('bob'), ['sale1']);
  store.set('fas_line_places', 'not json');
  assert.deepEqual(linePlaces('ann'), []);
});

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

test('the notice is in the site layout, and the page of a missing sale asks about the line first', () => {
  assert.match(read('components/Layout.tsx'), /<LineCalledOffNotice \/>\s*\{children\}/);
  assert.match(read('pages/sales/[id].tsx'), /<LineOfMissingSale saleId=\{id\} userId=\{user\.id\}>/);
  // The card takes the place of a page the shopper may have scrolled down
  assert.match(read('components/LineCalledOff.tsx'), /<ScrollIntoView>\s*<LineCalledOffCard/);
});

test('every page that takes the place of a sale is brought into view, also when the browser goes back down after a reload', () => {
  assert.match(read('components/LineCalledOff.tsx'), /<ScrollIntoView>\s*<div className="text-center" role="status">/);
  assert.match(read('pages/sales/[id].tsx'), /<ScrollIntoView>[\s\S]{0,250}'Sale not found'/);
  assert.match(read('pages/404.tsx'), /<ScrollIntoView>[\s\S]{0,250}Page not found/);
  const component = read('components/ScrollIntoView.tsx');
  assert.match(component, /history\.scrollRestoration = 'manual';\s*show\(\);/);
  assert.match(component, /addEventListener\('load', show/);
});

test('the organizer page of a deleted sale has no line controls', () => {
  const page = read('pages/organizer/line-queue/[id].tsx');
  const controls = page.slice(page.indexOf('{!isLoading && !saleDeleted && ('), page.indexOf('{isLoading && ('));
  for (const call of ['/start`', '/close`', '/next`', '/notify`', '/remove`']) {
    assert.equal(page.split(call).length, 2, call);
    if (call !== '/start`') assert.ok(controls.includes(call), call);
  }
  assert.ok(controls.includes('setConfirmStart(true)'));
  assert.equal(page.split("{!saleDeleted && (entry.status === 'WAITING'").length - 1, 2);
});
