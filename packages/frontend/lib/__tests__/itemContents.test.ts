/**
 * itemContents: shopper wording for lot piece counts and kit contents. Run: npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentsPreviewText, contentsSchemaText, kitContentsView, lotCountToConfirm, lotPieceText } from '../itemContents';

const kit = { lines: [{ title: 'Penny tube', quantity: 2 }, { title: 'Nickel tube', quantity: 1 }], otherPieceCount: 0, totalPieces: 3 };

test('lot piece text only speaks for two or more pieces', () => {
  for (const n of [null, undefined, 0, 1, 2.5]) assert.equal(lotPieceText(n as number), null);
  assert.equal(lotPieceText(8), 'This lot has 8 pieces, sold together.');
  assert.equal(lotPieceText(8, { sold: true }), 'This lot had 8 pieces, sold together.');
  assert.equal(lotPieceText(8, { stockTotal: 3 }), 'Each lot has 8 pieces, sold together.');
});

test('kit view lists contents and totals', () => {
  assert.deepEqual(kitContentsView(kit), {
    heading: "What's in this kit",
    summary: '3 pieces in total',
    lines: ['2 x Penny tube', '1 x Nickel tube'],
    otherLine: null,
  });
  assert.equal(kitContentsView(kit, { sold: true })?.heading, 'What was in this kit');
  assert.equal(kitContentsView(null), null);
});

test('unnamed pieces are counted, not named', () => {
  assert.equal(kitContentsView({ ...kit, otherPieceCount: 1, totalPieces: 4 })?.otherLine, 'Plus 1 more piece not listed by name');
  assert.equal(kitContentsView({ lines: [], otherPieceCount: 2, totalPieces: 2 })?.otherLine, '2 pieces, not listed by name');
});

test('preview and structured data text', () => {
  assert.equal(contentsPreviewText(null, kit), 'Kit of 3 pieces');
  assert.equal(contentsPreviewText(5, null), 'Lot of 5 pieces');
  assert.equal(contentsPreviewText(1, null), null);
  assert.equal(contentsSchemaText(null, kit), "What's in this kit: 2 x Penny tube, 1 x Nickel tube.");
  assert.equal(contentsSchemaText(null, null), null);
});

test('no em dashes in any wording', () => {
  const all = [lotPieceText(3), lotPieceText(3, { sold: true }), JSON.stringify(kitContentsView({ ...kit, otherPieceCount: 2 }))].join(' ');
  assert.equal(all.includes('\u2014'), false);
});

test('confirm is offered only for the saved number that still needs it', () => {
  assert.equal(lotCountToConfirm(true, 40, '40'), 40);
  assert.equal(lotCountToConfirm(true, 40, '41'), null);
  assert.equal(lotCountToConfirm(false, 40, '40'), null);
  assert.equal(lotCountToConfirm(undefined, 40, '40'), null);
  assert.equal(lotCountToConfirm(true, 1, '1'), null);
});
