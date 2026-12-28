/** Reverse auction amounts are whole cents, the drop is above 0, the lowest price is below the price, and nothing starts unasked. */
import { reverseAuctionForCreate, reverseAuctionForUpdate, type ReverseAuctionCurrent, type ReverseAuctionPriceContext } from '../reverseAuctionInput';

const NOW = new Date('2026-12-28T12:00:00Z');
const full = { listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: 150, reverseFloorPrice: 2000 };

describe('create', () => {
  const create = (body: Record<string, unknown>, price: number | null = 50) => reverseAuctionForCreate(body, price, NOW);

  it('a complete reverse auction starts now, in cents', () => {
    expect(create(full)).toEqual({
      ok: true,
      data: { listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: 150, reverseFloorPrice: 2000, reverseStartDate: NOW },
    });
    expect(create({ ...full, reverseAuction: 'true', reverseDailyDrop: '150', reverseFloorPrice: '2000', reverseStartDate: '2027-01-02' }))
      .toMatchObject({ ok: true, data: { reverseDailyDrop: 150, reverseFloorPrice: 2000, reverseStartDate: new Date('2027-01-02') } });
  });

  it('any other listing type stores no reverse auction values', () => {
    for (const listingType of [undefined, 'FIXED', 'AUCTION']) {
      expect(create({ listingType, reverseDailyDrop: '1.50', reverseFloorPrice: '' })).toEqual({
        ok: true, data: { reverseAuction: false, reverseDailyDrop: null, reverseFloorPrice: null, reverseStartDate: null },
      });
    }
  });

  it('the listing type without the flag is refused: its amounts could be in either unit', () => {
    expect(create({ listingType: 'REVERSE_AUCTION', reverseDailyDrop: '5', reverseFloorPrice: '20' })).toMatchObject({ ok: false, code: 'REVERSE_AUCTION_NOT_STARTED' });
  });

  it.each([
    ['part cents', { reverseDailyDrop: '1.50' }, 'reverseDailyDrop'],
    ['no drop', { reverseDailyDrop: '' }, 'reverseDailyDrop'],
    ['drop 0', { reverseDailyDrop: 0 }, 'reverseDailyDrop'],
    ['negative drop', { reverseDailyDrop: -5 }, 'reverseDailyDrop'],
    ['too large', { reverseDailyDrop: 3000000000 }, 'reverseDailyDrop'],
    ['no lowest price', { reverseFloorPrice: null }, 'reverseFloorPrice'],
    ['lowest price 0', { reverseFloorPrice: 0 }, 'reverseFloorPrice'],
    ['lowest price equal to the price', { reverseFloorPrice: 5000 }, 'reverseFloorPrice'],
    ['bad date', { reverseStartDate: 'soon' }, 'reverseStartDate'],
    ['another type', { listingType: 'FIXED' }, 'listingType'],
  ])('refuses %s', (_name, over, field) => {
    expect(create({ ...full, ...over })).toMatchObject({ ok: false, field });
  });

  it('refuses a missing price', () => {
    expect(create(full, null)).toMatchObject({ ok: false, field: 'price' });
  });
});

describe('update', () => {
  const running: ReverseAuctionCurrent = { listingType: 'REVERSE_AUCTION', reverseAuction: true, reverseDailyDrop: 150, reverseFloorPrice: 2000, reverseStartDate: new Date('2026-12-20') };
  // Amounts saved without the daily drop ever being started, for example 5 and 20 meant as dollars.
  const neverStarted: ReverseAuctionCurrent = { listingType: 'REVERSE_AUCTION', reverseAuction: false, reverseDailyDrop: 5, reverseFloorPrice: 20, reverseStartDate: null };
  const fixed: ReverseAuctionCurrent = { listingType: 'FIXED', reverseAuction: false, reverseDailyDrop: null, reverseFloorPrice: null, reverseStartDate: null };
  const live: ReverseAuctionPriceContext = { price: 50, priceSent: false, priceChanged: false, draft: false };
  const update = (body: Record<string, unknown>, item: ReverseAuctionCurrent, ctx = live) => reverseAuctionForUpdate(body, item, ctx, NOW);

  it('never starts on stored amounts: not on an unrelated save, a resent type, a new price, or the flag alone', () => {
    expect(update({}, neverStarted)).toEqual({ ok: true, data: {} });
    expect(update({ listingType: 'REVERSE_AUCTION' }, neverStarted, { ...live, priceSent: true, priceChanged: true })).toEqual({ ok: true, data: {} });
    expect(update({ reverseAuction: true }, neverStarted)).toMatchObject({ ok: false, code: 'REVERSE_AUCTION_NOT_STARTED' });
    expect(update({ reverseAuction: true, reverseDailyDrop: 500 }, neverStarted)).toMatchObject({ ok: false, field: 'reverseFloorPrice' });
    expect(update({ reverseDailyDrop: 500, reverseFloorPrice: null }, neverStarted)).toEqual({ ok: true, data: { reverseDailyDrop: 500, reverseFloorPrice: null } });
    expect(update({ reverseDailyDrop: '1.5' }, neverStarted)).toMatchObject({ ok: false, field: 'reverseDailyDrop' });
  });

  it('starts when the seller sends both amounts with the flag', () => {
    const data = { reverseAuction: true, reverseDailyDrop: 150, reverseFloorPrice: 2000, reverseStartDate: NOW };
    expect(update(full, neverStarted)).toEqual({ ok: true, data });
    expect(update(full, fixed)).toEqual({ ok: true, data });
    // An imported row with the flag but no start date starts the same way.
    expect(update(full, { ...running, reverseStartDate: null })).toEqual({ ok: true, data });
  });

  it('a running auction keeps its start date, and an unchanged save is not checked again at the lowest price', () => {
    expect(update(full, running, { price: 20, priceSent: true, priceChanged: false, draft: false })).toEqual({ ok: true, data: {} });
    expect(update({ ...full, reverseDailyDrop: 300 }, running)).toEqual({ ok: true, data: { reverseDailyDrop: 300 } });
  });

  it('refuses a price or a lowest price that leaves no room to drop', () => {
    expect(update({}, running, { price: 20, priceSent: true, priceChanged: true, draft: false })).toMatchObject({ ok: false, field: 'reverseFloorPrice' });
    expect(update({ reverseFloorPrice: 5000 }, running)).toMatchObject({ ok: false, field: 'reverseFloorPrice' });
    expect(update({ reverseDailyDrop: null }, running)).toMatchObject({ ok: false, field: 'reverseDailyDrop' });
    expect(update(full, fixed, { ...live, price: null })).toMatchObject({ ok: false, field: 'price' });
  });

  it('a draft is checked against the price once a price is sent', () => {
    const draft = { ...live, price: 10, draft: true };
    expect(update(full, fixed, draft)).toMatchObject({ ok: true });
    expect(update({}, running, { ...draft, priceSent: true })).toMatchObject({ ok: false, field: 'reverseFloorPrice' });
  });

  it('another listing type, or the flag off, stops the drop', () => {
    expect(update({ listingType: 'FIXED' }, running)).toEqual({ ok: true, data: { reverseAuction: false } });
    expect(update({ reverseAuction: false }, running)).toEqual({ ok: true, data: { reverseAuction: false } });
    expect(update({ listingType: 'FIXED' }, fixed)).toEqual({ ok: true, data: {} });
    expect(update({ listingType: 'FIXED', reverseAuction: true }, fixed)).toMatchObject({ ok: false, field: 'listingType' });
  });
});
