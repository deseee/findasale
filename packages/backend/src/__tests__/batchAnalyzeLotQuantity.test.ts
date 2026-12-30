/**
 * Item.quantity is "pieces in this lot". Batch analyze used to write the number of photos grouped into an item there.
 * The controller is too heavy to drive end to end (see batchAnalyzeCardAware.test.ts), so the writes are asserted on
 * source; the guard that keeps the old rows hidden from shoppers is called for real.
 */
import * as fs from 'fs';
import * as path from 'path';

jest.mock('../lib/prisma', () => ({ prisma: {} }));

import { lotPieceCountOf } from '../services/publicItemContents';

const code = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'batchAnalyzeController.ts'), 'utf8');

describe('batchAnalyzeController lot quantity', () => {
  it('never derives quantity from the photo count', () => {
    // Leaving quantity out is fine too: the column defaults to 1.
    const writes = (code.match(/\bquantity:\s*[^,\n]+/g) ?? []).filter((w) => !w.includes('number'));
    for (const w of writes) expect(w).toBe('quantity: 1');
  });
});

describe('rows written before the fix', () => {
  it('stay hidden until the organizer changes or confirms the number', () => {
    expect(lotPieceCountOf({ quantity: 3, isSet: true, userEditedFields: ['title', 'price'] })).toBeNull();
    expect(lotPieceCountOf({ quantity: 8, isSet: true, userEditedFields: ['quantity'] })).toBe(8);
  });
});
