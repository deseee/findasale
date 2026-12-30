/**
 * Consignor terms that stay with the item: services/consignorTermsService.ts, services/consignorTermsAcceptance.ts, the
 * share calculation that reads them, the price band editor, and updateConsignor / accept in consignorController.ts.
 * Runs on the in-memory ledger database; the mails are mocks.
 */
jest.mock('../lib/prisma', () => {
  const { createFakeDb } = require('./__fixtures__/fakeLedgerDb');
  return { prisma: createFakeDb() };
});
jest.mock('../services/consignorEmailService', () => ({ sendConsignorTermsChanged: jest.fn() }));
jest.mock('../controllers/itemController', () => ({ getConsignmentMinimumPriceCents: jest.fn(async () => 4000) }));
jest.mock('../services/consignorInviteService', () => ({
  findLinkableUserId: jest.fn(async () => null),
  normalizeConsignorEmail: (v: string | null) => (v ?? '').trim().toLowerCase(),
}));
jest.mock('../services/consignorPayoutAccountService', () => ({ loadPendingPayoutAccounts: jest.fn(async () => new Map()) }));

import { prisma } from '../lib/prisma';
import { calculateConsignorPayout } from '../services/commissionCalcService';
import { replaceLadder } from '../services/commissionTierService';
import { getConsignorItemSoldPayout } from '../services/consignorItemSoldPayout';
import { loadItemMoney, loadUnsettled } from '../services/consignorLedgerService';
import { describeTerms, ensureCurrentTermsId, termsKey } from '../services/consignorTermsService';
import { TermsChangedError, acceptOfferedTerms, askConsignorToAcceptTerms } from '../services/consignorTermsAcceptance';
import { renderConsignorAgreementForConsignor } from '../services/consignorAgreementService';
import { sendConsignorTermsChanged } from '../services/consignorEmailService';
import { acceptConsignorAgreement, getConsignor, getConsignorPortal, updateConsignor } from '../controllers/consignorController';

const db = prisma as any;
const fake = db.__fake;
const D = fake.D;
const mail = sendConsignorTermsChanged as jest.Mock;

let ws: any;

beforeEach(() => {
  for (const k of Object.keys(fake.store)) fake.store[k] = [];
  mail.mockReset().mockResolvedValue({ sent: true });
  db.markdownCycle = { findMany: async () => [] };
  db.consignorAgreementVersion = {
    findFirst: async () => null,
    create: async ({ data }: any) => ({ ...data, createdAt: new Date() }),
  };
  ws = fake.seedWorkspace();
});

function seedConsignor(over: any = {}) {
  return fake.seedConsignor(ws.workspaceId, {
    commissionRate: D(70),
    returnPeriodDays: 90,
    unsoldItemDisposition: 'RETURN',
    portalToken: 'tok',
    currentTermsId: null,
    termsAskedAt: null,
    agreementAcceptedAt: null,
    agreementAcceptedVersion: null,
    archivedAt: null,
    items: [],
    payouts: [],
    workspace: { name: 'Maple Estate Co', owner: { id: ws.organizerId, userId: ws.userId, businessName: 'Maple Estate Co' } },
    ...over,
  });
}

/** An item that comes in now, the way every intake route adds one. */
async function bringIn(c: any, over: any = {}) {
  return fake.seedItem(c.id, { price: 100, consignorTermsId: await ensureCurrentTermsId(db, c.id), ...over });
}

async function call(handler: any, req: any) {
  const res: any = { statusCode: 200 };
  res.status = (s: number) => ((res.statusCode = s), res);
  res.json = (b: any) => ((res.body = b), res);
  await handler({ user: { id: ws.userId }, params: {}, query: {}, body: {}, ...req }, res);
  return res;
}
const setRate = (c: any, body: any) => call(updateConsignor, { params: { id: c.id }, body });
const accept = async (c: any) => acceptOfferedTerms(c.id, (await renderConsignorAgreementForConsignor(c.id))!.acceptKey);

/** itemId -> [rate, share] as the ledger would pay now. */
async function owed(c: any) {
  const r = await loadUnsettled(db, { workspaceId: ws.workspaceId, consignorIds: [c.id] });
  return Object.fromEntries(r.consignors.flatMap((x) => x.lines).map((l) => [l.itemId, [l.ratePct.toFixed(2), l.consignorShare.toFixed(2)]]));
}

const LADDER = [
  { minPrice: 0, maxPrice: 100, consignorRate: 50 },
  { minPrice: 100, maxPrice: null, consignorRate: 60 },
];
const seedLadder = () => {
  for (const t of LADDER) {
    fake.store.commissionTier.push({
      id: `t${t.minPrice}`,
      workspaceId: ws.workspaceId,
      minPrice: D(t.minPrice),
      maxPrice: t.maxPrice === null ? null : D(t.maxPrice),
      consignorRate: D(t.consignorRate),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
};

describe('a changed rate counts for new items only', () => {
  it('items already here keep the old rate, items brought in afterwards get the new one', async () => {
    const c = seedConsignor();
    const earlier = fake.seedItem(c.id, { price: 100 }); // from before terms were kept: no terms on it
    const soldAt = earlier.updatedAt;
    const kept = await bringIn(c);
    const res = await setRate(c, { commissionRate: 40 });
    expect(res.statusCode).toBe(200);
    const fresh = await bringIn(c);
    expect(await owed(c)).toEqual({ [earlier.id]: ['70.00', '70.00'], [kept.id]: ['70.00', '70.00'], [fresh.id]: ['40.00', '40.00'] });
    expect(earlier.updatedAt).toBe(soldAt); // the ledger falls back to it for the sold date
  });

  it('takes a lock that lets a sale add an item for the consignor meanwhile', async () => {
    const c = seedConsignor();
    const raw = jest.spyOn(db, '$queryRaw');
    await setRate(c, { commissionRate: 40 });
    const sql = raw.mock.calls.map((x: any) => x[0].join('?'));
    raw.mockRestore();
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain('FROM "Consignor" WHERE "id" = ? FOR NO KEY UPDATE');
  });

  it('several changes in a row: each item stays at the rate of its day', async () => {
    const c = seedConsignor();
    const a = await bringIn(c);
    await setRate(c, { commissionRate: 60 });
    const b = await bringIn(c);
    await setRate(c, { commissionRate: 50 });
    const d = await bringIn(c);
    expect(await owed(c)).toEqual({ [a.id]: ['70.00', '70.00'], [b.id]: ['60.00', '60.00'], [d.id]: ['50.00', '50.00'] });
  });

  it('saving the consignor with the same figures changes nothing and mails nobody', async () => {
    const c = seedConsignor();
    const a = fake.seedItem(c.id);
    const res = await setRate(c, { name: 'Alex B', commissionRate: '70', useTieredCommission: false });
    expect(res.body.termsAsked).toBeNull();
    expect(a.consignorTermsId).toBeUndefined();
    expect(fake.store.consignorTerms).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
  });

  it('an invalid rate is refused and nothing is written', async () => {
    const c = seedConsignor();
    expect((await setRate(c, { commissionRate: 101 })).statusCode).toBe(400);
    expect(c.commissionRate.toFixed(2)).toBe('70.00');
    expect(fake.store.consignorTerms).toHaveLength(0);
  });
});

describe('until the consignor accepts', () => {
  it('a consignor who accepted an agreement stays on those terms for new items too, until they accept the change', async () => {
    const c = seedConsignor();
    await accept(c);
    const res = await setRate(c, { commissionRate: 40 });
    expect(res.body.terms).toMatchObject({ offered: '40%', current: '70%', waiting: true, accepted: { terms: '70%' } });
    const between = await bringIn(c);
    await accept(c);
    const after = await bringIn(c);
    expect(await owed(c)).toEqual({ [between.id]: ['70.00', '70.00'], [after.id]: ['40.00', '40.00'] });
  });

  it('the same goes for one who accepted before the accepted terms were kept', async () => {
    const c = seedConsignor({ agreementAcceptedAt: new Date('2026-10-01'), agreementAcceptedVersion: 1 });
    await setRate(c, { commissionRate: 40 });
    const between = await bringIn(c);
    expect(await owed(c)).toEqual({ [between.id]: ['70.00', '70.00'] });
  });

  it('keeps the text, the terms and the time of each acceptance', async () => {
    const c = seedConsignor();
    await accept(c);
    await setRate(c, { commissionRate: 40 });
    await accept(c);
    const accepted = fake.store.consignorTerms.filter((t: any) => t.acceptedAt);
    expect(accepted.map((t: any) => t.commissionRate.toFixed(2))).toEqual(['70.00', '40.00']);
    expect(accepted[0].agreementText).toContain('You receive 70% of the actual price');
    expect(accepted[1].agreementText).toContain('You receive 40% of the actual price');
    expect(accepted[1].agreementVersion).toBe(1);
    expect(c).toMatchObject({ currentTermsId: accepted[1].id, agreementAcceptedVersion: 1, agreementAcceptedAt: accepted[1].acceptedAt });
  });

  it('pressing accept twice records it once', async () => {
    const c = seedConsignor();
    await accept(c);
    await accept(c);
    expect(fake.store.consignorTerms.filter((t: any) => t.acceptedAt)).toHaveLength(1);
  });

  it('refuses an acceptance of terms that changed after the page was opened', async () => {
    const c = seedConsignor();
    const seen = (await renderConsignorAgreementForConsignor(c.id))!.acceptKey;
    await setRate(c, { commissionRate: 40 });
    await expect(acceptOfferedTerms(c.id, seen)).rejects.toBeInstanceOf(TermsChangedError);
    const res = await call(acceptConsignorAgreement, { params: { token: 'tok' }, body: { termsKey: seen } });
    expect(res).toMatchObject({ statusCode: 409, body: { code: 'TERMS_CHANGED' } });
    expect(c.agreementAcceptedAt).toBeNull();
  });

  it.each([['RETURN'], ['DONATE'], ['RELIST'], [null]])('ends the sentence about unsold items (%s) once', async (unsoldItemDisposition) => {
    const { renderedMarkdown } = (await renderConsignorAgreementForConsignor(seedConsignor({ unsoldItemDisposition }).id))!;
    expect(renderedMarkdown).toMatch(/preference on file: [^.]+\. Items are considered unclaimed/);
    expect(renderedMarkdown).not.toContain('..');
  });

  it('refuses an acceptance when another part of the text changed after the page was opened', async () => {
    const c = seedConsignor();
    const page = await call(getConsignorPortal, { params: { token: 'tok' } });
    const { termsKey: seen, renderedMarkdown } = page.body.agreement;
    c.returnPeriodDays = 30; // same share, different text
    const accepting = (key: string) => call(acceptConsignorAgreement, { params: { token: 'tok' }, body: { termsKey: key } });
    expect(await accepting(seen)).toMatchObject({ statusCode: 409, body: { code: 'TERMS_CHANGED' } });
    expect(c.agreementAcceptedAt).toBeNull();
    const again = (await call(getConsignorPortal, { params: { token: 'tok' } })).body.agreement;
    expect(again.renderedMarkdown).not.toBe(renderedMarkdown);
    expect((await accepting(again.termsKey)).statusCode).toBe(200);
    expect(fake.store.consignorTerms.find((t: any) => t.acceptedAt).agreementText).toBe(again.renderedMarkdown);
  });

  it('a page without the key can record a first acceptance, not the acceptance of a change', async () => {
    const c = seedConsignor();
    expect((await call(acceptConsignorAgreement, { params: { token: 'tok' } })).statusCode).toBe(200);
    await setRate(c, { commissionRate: 40 });
    expect((await call(acceptConsignorAgreement, { params: { token: 'tok' } })).statusCode).toBe(409);
  });
});

describe('asking the consignor', () => {
  it('mails once per change, with both rates when an earlier agreement still applies', async () => {
    const c = seedConsignor();
    await accept(c);
    const res = await setRate(c, { commissionRate: 40 });
    expect(res.body.termsAsked).toEqual({ sent: true });
    expect(mail).toHaveBeenCalledTimes(1);
    expect(mail.mock.calls[0][0]).toMatchObject({ offered: '40%', current: '70%', portalToken: 'tok' });
    const again = await Promise.all([askConsignorToAcceptTerms(c.id), askConsignorToAcceptTerms(c.id)]);
    expect(again.every((r) => r.reason === 'ALREADY_ASKED')).toBe(true);
    await setRate(c, { commissionRate: 45 });
    expect(mail).toHaveBeenCalledTimes(2);
  });

  it('setting the rate back to what was accepted asks nothing and leaves nothing waiting', async () => {
    const c = seedConsignor();
    await accept(c);
    await setRate(c, { commissionRate: 40 });
    mail.mockClear();
    const res = await setRate(c, { commissionRate: 70 });
    expect(res.body).toMatchObject({ termsAsked: { sent: false, reason: 'NOT_NEEDED' }, terms: { waiting: false, offered: '70%', current: '70%' } });
    expect(mail).not.toHaveBeenCalled();
  });

  it('no email on file: nothing is sent and the change still stands; a failed mail can be sent later', async () => {
    const none = seedConsignor({ email: null });
    expect((await setRate(none, { commissionRate: 40 })).body.termsAsked).toEqual({ sent: false, reason: 'NO_EMAIL' });
    expect(none.commissionRate.toFixed(2)).toBe('40.00');
    mail.mockResolvedValueOnce({ sent: false, reason: 'ERROR' });
    const c = seedConsignor();
    await setRate(c, { commissionRate: 40 });
    expect(c.termsAskedAt).toBeNull();
  });
});

describe('price bands', () => {
  it('new bands count for new items; items here keep the old ones, and only tiered consignors are asked', async () => {
    seedLadder();
    const tiered = seedConsignor({ useTieredCommission: true });
    const flat = seedConsignor({ portalToken: 'tok2' });
    const archived = seedConsignor({ useTieredCommission: true, archivedAt: new Date(), portalToken: 'tok3' });
    const cheap = fake.seedItem(tiered.id, { price: 50 });
    const dear = await bringIn(tiered, { price: 200 });
    const saved = await replaceLadder(ws.workspaceId, [
      { minPrice: 0, maxPrice: 100, consignorRate: 20 },
      { minPrice: 100, maxPrice: null, consignorRate: 30 },
    ]);
    expect(saved.consignorIdsToAsk).toEqual([tiered.id]);
    expect(saved.tiers.map((t) => t.consignorRate)).toEqual(['20.00', '30.00']);
    const fresh = await bringIn(tiered, { price: 200 });
    expect(await owed(tiered)).toEqual({ [cheap.id]: ['50.00', '25.00'], [dear.id]: ['60.00', '120.00'], [fresh.id]: ['30.00', '60.00'] });
    expect(flat.currentTermsId).toBeNull();
    expect(archived.currentTermsId).toBeNull();
  });

  it('saving the same bands again is not a change', async () => {
    seedLadder();
    const c = seedConsignor({ useTieredCommission: true });
    expect((await replaceLadder(ws.workspaceId, LADDER)).consignorIdsToAsk).toEqual([]);
    expect(c.currentTermsId).toBeNull();
    expect(fake.store.consignorTerms).toHaveLength(0);
  });

  it('switching a consignor from a flat rate to price bands keeps the flat rate on their items', async () => {
    seedLadder();
    const c = seedConsignor();
    const a = fake.seedItem(c.id, { price: 200 });
    await setRate(c, { useTieredCommission: true });
    const b = await bringIn(c, { price: 200 });
    expect(await owed(c)).toEqual({ [a.id]: ['70.00', '140.00'], [b.id]: ['60.00', '120.00'] });
  });

  it('the agreement names the bands', async () => {
    seedLadder();
    const c = seedConsignor({ useTieredCommission: true });
    const agreement = await renderConsignorAgreementForConsignor(c.id);
    expect(agreement!.renderedMarkdown).toContain('You receive 50% (items under $100) or 60% ($100 and up) of the actual price');
  });
});

describe('the shared calculation', () => {
  const figures = (c: any) => ({ id: c.id, workspaceId: ws.workspaceId, commissionRate: c.commissionRate, useTieredCommission: c.useTieredCommission, currentTermsId: c.currentTermsId });

  it('one payout can hold items with different terms, and the breakdown adds up', async () => {
    seedLadder();
    const c = seedConsignor();
    const flat = await ensureCurrentTermsId(db, c.id);
    await setRate(c, { useTieredCommission: true });
    const r = await calculateConsignorPayout(figures(c), [
      { id: 'a', price: 10, consignorTermsId: flat },
      { id: 'b', price: 10 },
      { id: 'c', price: 200, consignorTermsId: null },
    ]);
    expect(r.lines.map((l) => [l.ratePct.toFixed(2), l.share.toFixed(2), l.tierLabel])).toEqual([
      ['70.00', '7.00', null],
      ['50.00', '5.00', '$0.00-$100.00'],
      ['60.00', '120.00', '$100.00+'],
    ]);
    expect(r.net.toFixed(2)).toBe('132.00');
    expect(r.tierBreakdown!.reduce((s, b) => s + Number(b.net), 0)).toBe(132);
    expect(r.tierBreakdown!.map((b) => b.label)).toContain('Flat rate');
  });

  it('terms of another consignor are never used: the item falls back to its own consignor', async () => {
    const other = seedConsignor({ commissionRate: D(10), portalToken: 'tok2' });
    const c = seedConsignor();
    const foreign = await ensureCurrentTermsId(db, other.id);
    const moved = fake.seedItem(c.id, { price: 100, consignorTermsId: foreign });
    expect(await owed(c)).toEqual({ [moved.id]: ['70.00', '70.00'] });
    // and a change of rate puts that right on the item as well
    await setRate(c, { commissionRate: 40 });
    expect(await owed(c)).toEqual({ [moved.id]: ['70.00', '70.00'] });
  });

  it('the item-sold figure uses the terms of the item', async () => {
    const c = seedConsignor();
    const old = await ensureCurrentTermsId(db, c.id);
    await setRate(c, { commissionRate: 40 });
    const net = async (consignorTermsId: string | null) => (await getConsignorItemSoldPayout({ id: 'i', price: 100, consignorId: c.id, consignorTermsId }))!.consignorPayout;
    expect(await net(old)).toBe(70);
    expect(await net(null)).toBe(40);
  });

  it('two intakes at once end up on the same terms', async () => {
    const c = seedConsignor();
    const [a, b] = await Promise.all([ensureCurrentTermsId(db, c.id), ensureCurrentTermsId(db, c.id)]);
    expect(a).toBe(b);
    expect(c.currentTermsId).toBe(a);
  });

  it('describes and compares terms', () => {
    const flat = (n: number) => ({ commissionRate: D(n), tiers: [] });
    expect(describeTerms(flat(62.5))).toBe('62.5%');
    expect(termsKey(flat(70))).toBe(termsKey({ commissionRate: D('70.00'), tiers: [] }));
    expect(termsKey(flat(70))).not.toBe(termsKey(flat(71)));
  });
});

describe('sold for and paid on', () => {
  it('are shown per item with the rate used, on the portal and on the organizer page', async () => {
    const c = seedConsignor();
    const discounted = await bringIn(c, { price: 100 });
    fake.seedPurchase(discounted.id, { amount: 90 });
    const partlyRefunded = await bringIn(c, { price: 100 });
    fake.seedPurchase(partlyRefunded.id, { amount: 100, refundedAmount: 40 });
    const markedSold = await bringIn(c, { price: 30 });
    const forSale = await bringIn(c, { price: 20, status: 'AVAILABLE' });
    const map = await loadItemMoney(db, { workspaceId: ws.workspaceId, consignorId: c.id });
    expect(map.get(discounted.id)).toEqual({ soldFor: '90.00', paidOn: '100.00', ratePct: '70.00' });
    expect(map.get(partlyRefunded.id)).toEqual({ soldFor: '60.00', paidOn: '60.00', ratePct: '70.00' });
    expect(map.get(markedSold.id)).toEqual({ soldFor: null, paidOn: '30.00', ratePct: '70.00' });
    expect(map.get(forSale.id)).toEqual({ soldFor: null, paidOn: null, ratePct: '70.00' });

    delete c.items; // read through the relation from here on
    delete c.payouts;
    const portal = await call(getConsignorPortal, { params: { token: 'tok' } });
    const page = await call(getConsignor, { params: { id: c.id } });
    for (const res of [portal, page]) {
      expect(res.statusCode).toBe(200);
      expect(res.body.items.find((i: any) => i.id === discounted.id)).toMatchObject({ soldFor: '90.00', paidOn: '100.00', ratePct: '70.00' });
    }
    expect(portal.body.agreement).toMatchObject({ needsAcceptance: true, offeredTerms: '70%', currentTerms: '70%' });
    expect(page.body.terms).toMatchObject({ offered: '70%', waiting: true, accepted: null });
  });

  it('a settled item shows what was recorded, whatever the rate is now', async () => {
    const c = seedConsignor();
    const item = await bringIn(c, { price: 100 });
    fake.store.consignorPayoutItem.push({
      id: 'l1', payoutId: 'p1', consignorId: c.id, itemId: item.id, activeItemKey: item.id, listPrice: D(100), collectedAmount: D(100),
      basisSource: 'ITEM_PRICE', ratePct: D(55), consignorShare: D(55), organizerShare: D(45),
    });
    await setRate(c, { commissionRate: 40 });
    const map = await loadItemMoney(db, { workspaceId: ws.workspaceId, consignorId: c.id });
    expect(map.get(item.id)).toEqual({ soldFor: '100.00', paidOn: '100.00', ratePct: '55.00' });
  });

  it('never shows a consignor of another workspace', async () => {
    const c = seedConsignor();
    await bringIn(c);
    expect((await loadItemMoney(db, { workspaceId: 'ws_other', consignorId: c.id })).size).toBe(0);
  });
});

describe('the preferred payout method', () => {
  it('is saved, cleared, and refused when it is not a known method', async () => {
    const c = seedConsignor();
    const stored = () => fake.store.consignor.find((x: any) => x.id === c.id)?.preferredPayoutMethod ?? null;
    expect((await setRate(c, { preferredPayoutMethod: 'CHECK' })).statusCode).toBe(200);
    expect(stored()).toBe('CHECK');
    expect((await setRate(c, { preferredPayoutMethod: 'GOLD' })).statusCode).toBe(400);
    expect(stored()).toBe('CHECK');
    await setRate(c, { name: 'Anna' });
    expect(stored()).toBe('CHECK');
    await setRate(c, { preferredPayoutMethod: null });
    expect(stored()).toBeNull();
  });
});
