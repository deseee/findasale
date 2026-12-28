/**
 * A card import and a consignor's item of the same card: the import never changes the consignor's stock. (The TCGplayer
 * file has the same rule, tested in cardTcgplayerReconcile.test.ts.)
 */
import { CommitParams, commitPlan } from '../services/cardIntake/commit';
import { makeFakeIntakeDb } from './__fixtures__/intakeFakes';

const KEY = 'MTG|widget|NM';
const card: any = { game: 'MTG', cardName: 'Widget', conditionCode: 'NM', finish: 'NONFOIL', dedupKey: KEY };
const row = (sku: string | null): any => ({
  row: 2, status: 'OK', card, dedupKey: KEY, quantity: 3, price: null, costBasis: null, sku, warnings: [], source: {},
});
const theirs = { id: 'theirs', saleId: 's1', organizerId: 'o1', stockTotal: 7, stockSold: 1, sku: 'SKU-1', consignorId: 'con-1', card: { dedupKey: KEY } };

async function runImport(mode: 'ADD' | 'REPLACE', sku: string | null, items: any[]) {
  const db = makeFakeIntakeDb({ sales: [{ id: 's1', organizerId: 'o1', userId: 'u1' }], items });
  const batch = await db.cardIntakeBatch.create({ data: { organizerId: 'o1', saleId: 's1', fileSha256: 'x', mode } });
  const errors: string[] = [];
  const params: CommitParams = {
    db, batch, saleId: 's1', organizerId: 'o1', mode, rows: [row(sku)], headers: [], shouldCancel: () => false,
    emit: (e) => { if (e.type === 'rowError') errors.push(e.code); },
  };
  const out = await commitPlan(params);
  return { batch: out.batch, errors, stock: (id: string) => db.state.items.get(id).stockTotal, ids: Array.from(db.state.items.keys()) };
}

describe.each(['ADD', 'REPLACE'] as const)('%s', (mode) => {
  it("creates a shop item instead of merging into the consignor's", async () => {
    const r = await runImport(mode, null, [theirs]);
    expect(r.batch).toMatchObject({ createdCount: 1, mergedCount: 0, errorCount: 0 });
    expect(r.stock('theirs')).toBe(7);
    expect(r.ids).toHaveLength(2);
  });

  it('merges into the shop item when both exist, even if the consignor item is older', async () => {
    const r = await runImport(mode, null, [theirs, { ...theirs, id: 'ours', sku: null, consignorId: null, stockTotal: 2, stockSold: 0 }]);
    expect(r.batch).toMatchObject({ createdCount: 0, mergedCount: 1 });
    expect(r.stock('theirs')).toBe(7);
    expect(r.stock('ours')).toBe(mode === 'ADD' ? 5 : 3);
  });

  it("refuses a row that names the consignor item's sku", async () => {
    const r = await runImport(mode, 'SKU-1', [theirs]);
    expect(r.errors).toEqual(['SKU_CONFLICT']);
    expect(r.stock('theirs')).toBe(7);
    expect(r.ids).toEqual(['theirs']);
  });
});
