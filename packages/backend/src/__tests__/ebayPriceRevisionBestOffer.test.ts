/**
 * reviseEbayOfferPrice and Best Offer thresholds (2026-10-28). The offer GET echoes the
 * listing's existing thresholds; a markdown can leave them at or above the new price. The
 * first PUT must already carry valid thresholds, and the original repair retry must still
 * run (with the same safe pair) if eBay rejects for a threshold reason anyway.
 *
 * No network, no database: eBay calls go through a mocked ebayFetch.
 */

const mockEbayFetch = jest.fn();

jest.mock('../lib/prisma', () => ({ prisma: { item: { findUnique: jest.fn(async () => null) }, itemBulkLot: { findMany: jest.fn(async () => []) } } }));
jest.mock('../services/ebayHttp', () => ({ ebayProxyUrl: (p: string) => p, ebayProxyHeaders: () => ({}) }));
jest.mock('../lib/ebayRateLimiter', () => ({ isEbayRateLimited: () => false, trackEbayCall: () => undefined }));
jest.mock('../services/reanalyzeService', () => ({ reanalyzeItem: jest.fn() }));
jest.mock('../services/bulkLot/bulkLotService', () => ({ findBulkLotItemIds: jest.fn(async () => new Set()) }));
jest.mock('../services/bulkLot/bulkLotConfig', () => ({ isBulkLotsEnabled: () => false }));
jest.mock('../services/ebayPublishService', () => ({
  ebayFetch: (...a: unknown[]) => mockEbayFetch(...a),
  getRequiredAspectsForCategory: jest.fn(),
  parseMissingRequiredAspectNames: jest.fn(),
  pickSafeAspectDefault: jest.fn(),
  resolveCoinConditionOverride: jest.fn(),
  toConditionDescriptorPayload: jest.fn(),
  buildTradingConditionDescriptorsXml: jest.fn(),
}));

import { reviseEbayOfferPrice } from '../services/ebayPriceRevisionService';

const offerWith = (bestOfferTerms?: Record<string, unknown>) => ({
  offerId: 'offer_1',
  sku: 'FAS-item_1',
  status: 'PUBLISHED',
  pricingSummary: { price: { value: '35.00', currency: 'USD' } },
  packageWeightAndSize: { weight: { value: 16, unit: 'OUNCE' } },
  ...(bestOfferTerms ? { bestOfferTerms } : {}),
});

const res = (ok: boolean, status: number, body: unknown = {}) => ({
  ok,
  status,
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

const puts = () => mockEbayFetch.mock.calls.filter((c: any[]) => c[2]?.method === 'PUT').map((c: any[]) => c[2].body);

beforeEach(() => {
  mockEbayFetch.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('reviseEbayOfferPrice: Best Offer thresholds', () => {
  it('first PUT already carries the safe pair when the echoed thresholds sit above the new price', async () => {
    mockEbayFetch.mockImplementation(async (_p: string, _t: string, init: any) =>
      init?.method === 'PUT'
        ? res(true, 204)
        : res(true, 200, offerWith({ bestOfferEnabled: true, autoAcceptPrice: { value: '30.00', currency: 'USD' }, autoDeclinePrice: { value: '26.00', currency: 'USD' } }))
    );
    const r = await reviseEbayOfferPrice('offer_1', 25, 'tok');
    expect(r).toMatchObject({ ok: true, method: 'inventory-api' });
    expect(puts()).toHaveLength(1);
    expect(puts()[0].pricingSummary.price.value).toBe('25.00');
    expect(puts()[0].bestOfferTerms).toEqual({
      bestOfferEnabled: true,
      autoAcceptPrice: { value: '22.50', currency: 'USD' },
      autoDeclinePrice: { value: '16.88', currency: 'USD' },
    });
  });

  it('valid echoed thresholds are sent back unchanged', async () => {
    const terms = { bestOfferEnabled: true, autoAcceptPrice: { value: '20.00', currency: 'USD' } };
    mockEbayFetch.mockImplementation(async (_p: string, _t: string, init: any) =>
      init?.method === 'PUT' ? res(true, 204) : res(true, 200, offerWith(terms))
    );
    await reviseEbayOfferPrice('offer_1', 25, 'tok');
    expect(puts()[0].bestOfferTerms).toEqual(terms);
  });

  it('an offer with no Best Offer gets no bestOfferTerms added', async () => {
    mockEbayFetch.mockImplementation(async (_p: string, _t: string, init: any) =>
      init?.method === 'PUT' ? res(true, 204) : res(true, 200, offerWith())
    );
    await reviseEbayOfferPrice('offer_1', 25, 'tok');
    expect(puts()[0].bestOfferTerms).toBeUndefined();
  });

  it('the original repair retry still runs with the same safe pair if eBay rejects for a threshold reason', async () => {
    let n = 0;
    mockEbayFetch.mockImplementation(async (_p: string, _t: string, init: any) => {
      if (init?.method !== 'PUT') return res(true, 200, offerWith());
      n += 1;
      return n === 1 ? res(false, 400, 'The Best Offer Auto Accept price must be less than the price') : res(true, 204);
    });
    const r = await reviseEbayOfferPrice('offer_1', 25, 'tok');
    expect(r).toMatchObject({ ok: true, repaired: true, repairMethod: 'best-offer-threshold' });
    expect(puts()).toHaveLength(2);
    expect(puts()[1].bestOfferTerms).toEqual({
      bestOfferEnabled: true,
      autoAcceptPrice: { value: '22.50', currency: 'USD' },
      autoDeclinePrice: { value: '16.88', currency: 'USD' },
    });
  });
});

describe('reviseEbayOfferPrice: an older listing with no offer id, price going up', () => {
  const xml = (accept?: string, minimum?: string) =>
    `<GetItemResponse><Ack>Success</Ack><Item><ListingDetails>${accept ? `<BestOfferAutoAcceptPrice currencyID="USD">${accept}</BestOfferAutoAcceptPrice>` : ''}${minimum ? `<MinimumBestOfferPrice currencyID="USD">${minimum}</MinimumBestOfferPrice>` : ''}</ListingDetails><SellingStatus><CurrentPrice currencyID="USD">202.49</CurrentPrice></SellingStatus></Item></GetItemResponse>`;
  const run = async (getItem: any) => {
    const sent: string[] = [];
    const spy = jest.spyOn(global, 'fetch' as any).mockImplementation(async (...a: any[]) => {
      if (a[1].headers['X-EBAY-API-CALL-NAME'] === 'GetItem') return getItem();
      sent.push(a[1].body);
      return res(true, 200, '<ReviseItemResponse><Ack>Success</Ack></ReviseItemResponse>');
    });
    const r = await reviseEbayOfferPrice(null, 289, 'tok', '136396251801');
    spy.mockRestore();
    return { r, sent };
  };

  it('sends the raised amounts together with the raised price', async () => {
    const { r, sent } = await run(() => res(true, 200, xml('182.24', '136.68')));
    expect(r).toMatchObject({ ok: true, method: 'trading-api-legacy' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('<StartPrice currencyID="USD">289.00</StartPrice>');
    expect(sent[0]).toContain('<BestOfferAutoAcceptPrice currencyID="USD">260.10</BestOfferAutoAcceptPrice>');
    expect(sent[0]).toContain('<MinimumBestOfferPrice currencyID="USD">195.08</MinimumBestOfferPrice>');
  });

  it('sends the price alone when the listing has no such amounts, or they cannot be read', async () => {
    for (const g of [() => res(true, 200, xml()), () => res(true, 200, xml(undefined, '100.00')), () => res(false, 500, ''), () => { throw new Error('down'); }]) {
      const { r, sent } = await run(g);
      expect(r.ok).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain('BestOffer');
    }
  });
});

describe('reviseEbayOfferPrice: eBay already shows the price', () => {
  it('sends nothing and reports success, so a listing eBay will not let us edit stops failing every cycle', async () => {
    mockEbayFetch.mockImplementation(async () => res(true, 200, offerWith()));
    const r = await reviseEbayOfferPrice('offer_1', 35, 'tok', null, 'item_1');
    expect(r).toMatchObject({ ok: true, method: 'inventory-api' });
    expect(puts()).toHaveLength(0);
    expect(mockEbayFetch).toHaveBeenCalledTimes(1);
  });

  it('still sends a real change, and an offer that is not published', async () => {
    mockEbayFetch.mockImplementation(async (_p: string, _t: string, init: any) =>
      init?.method === 'PUT' ? res(true, 204) : res(true, 200, { ...offerWith(), status: 'UNPUBLISHED' })
    );
    await reviseEbayOfferPrice('offer_1', 35, 'tok');
    expect(puts()).toHaveLength(1);
    await reviseEbayOfferPrice('offer_1', 34.99, 'tok');
    expect(puts()).toHaveLength(2);
  });
});

describe('reviseEbayOfferPrice: eBay names a detail as missing that the listing already has', () => {
  const pub = jest.requireMock('../services/ebayPublishService');
  const { reanalyzeItem } = jest.requireMock('../services/reanalyzeService');
  const refusal = { errors: [{ errorId: 25002, message: 'The item specific Amplifier Type is missing.' }] };
  const run = async (aspects: Record<string, string[]>, bulk: () => unknown) => {
    reanalyzeItem.mockReset().mockResolvedValue({ ok: true });
    pub.parseMissingRequiredAspectNames.mockReturnValue(['Amplifier Type']);
    pub.getRequiredAspectsForCategory.mockResolvedValue([{ name: 'Amplifier Type', required: true, mode: 'FREE_TEXT', enumValues: ['Cabinet', 'Combo', 'Head', 'Stack'] }]);
    pub.pickSafeAspectDefault.mockReturnValue(null);
    mockEbayFetch.mockImplementation(async (path: string, _t: string, init: any) => {
      if (path.includes('bulk_update_price_quantity')) return bulk();
      if (init?.method === 'PUT') return res(false, 400, refusal);
      if (path.includes('/inventory_item/')) return res(true, 200, { product: { aspects } });
      return res(true, 200, { ...offerWith(), categoryId: '38072' });
    });
    const r = await reviseEbayOfferPrice('offer_1', 25, 'tok', null, 'item_1');
    return { r, bulkCalls: mockEbayFetch.mock.calls.filter((c: any[]) => c[0].includes('bulk_update_price_quantity')) };
  };

  it('changes the price alone and leaves the organizer\'s wording as it is', async () => {
    const { r, bulkCalls } = await run({ 'Amplifier Type': ['Cabinet'] }, () =>
      res(true, 200, { responses: [{ offerId: 'offer_1', sku: 'FAS-item_1', statusCode: 200 }] }));
    expect(r).toMatchObject({ ok: true, repaired: true, repairMethod: 'price-only' });
    expect(bulkCalls).toHaveLength(1);
    expect(bulkCalls[0][2]).toEqual({
      method: 'POST',
      body: { requests: [{ sku: 'FAS-item_1', offers: [{ offerId: 'offer_1', price: { currency: 'USD', value: '25.00' } }] }] },
    });
    expect(reanalyzeItem).not.toHaveBeenCalled();
  });

  it('reports the failure, still without rewriting anything, when eBay refuses that too', async () => {
    for (const answer of [
      () => res(true, 207, { responses: [{ offerId: 'offer_1', statusCode: 400, errors: [{ message: 'no' }] }] }),
      () => res(true, 200, { responses: [] }),
      () => res(false, 500, 'down'),
    ]) {
      const { r } = await run({ 'Amplifier Type': ['Cabinet'] }, answer);
      expect(r).toMatchObject({ ok: false, reason: 'put-failed' });
      expect(reanalyzeItem).not.toHaveBeenCalled();
    }
  });

  it('keeps the old repair for a detail that really is absent', async () => {
    const { r, bulkCalls } = await run({}, () => res(true, 200, { responses: [] }));
    expect(r.ok).toBe(false);
    expect(bulkCalls).toHaveLength(0);
    expect(reanalyzeItem).toHaveBeenCalledTimes(1);
  });
});
