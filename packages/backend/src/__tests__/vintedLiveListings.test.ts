import { planVintedLive, sanitizeVintedListings, vintedIdOf, type VintedListing, type VintedLiveItem } from '../services/vintedLiveListings';

const NOW = new Date('2026-12-28T22:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86400000);
const post = (id: string | null, days = 30) => ({ action: 'POST', status: 'POSTED', createdAt: daysAgo(days), remoteListingId: id });
const gone = (days: number) => ({ action: 'REMOVE', status: 'REMOVED', createdAt: daysAgo(days), remoteListingId: null });
const item = (id: string, title: string, rows: any[] = [], status = 'AVAILABLE'): VintedLiveItem => ({ id, title, status, rows });
const on = (vintedId: string, title: string, state: VintedListing['state'] = 'live'): VintedListing => ({ vintedId, title, state });
const other = on('90000001', 'Something else entirely');

describe('planVintedLive', () => {
  it('closes the record of a listing Vinted took down', () => {
    const plan = planVintedLive([other], [item('q', 'BCW Quarter Coin Tubes', [post('10652913349')])], NOW);
    expect(plan.close).toEqual([{ itemId: 'q', title: 'BCW Quarter Coin Tubes', vintedId: '10652913349' }]);
  });

  it('closes a record whose listing sold and was settled, but not one whose sale is still open', () => {
    const items = [item('a', 'Slab inserts, quarter', [post('10636741181')]), item('b', 'Slab inserts, dime size', [post('10636741182')])];
    const plan = planVintedLive([other, on('10636741181', 'x', 'sold'), on('10636741182', 'y', 'unsettled')], items, NOW);
    expect(plan.close.map((c) => c.itemId)).toEqual(['a']);
  });

  it('keeps a hidden listing on record and reports it', () => {
    const plan = planVintedLive([other, on('10944948833', 'BCW Penny Tubes', 'hidden')], [item('p', 'BCW Penny Tubes', [post('10944948833')])], NOW);
    expect(plan.close).toEqual([]);
    expect(plan.hidden.map((h) => h.itemId)).toEqual(['p']);
  });

  it('never closes a record without a listing id, or a new one', () => {
    const items = [item('noid', 'JOB Rolling Papers Small Sign', [post(null)]), item('new', 'Just posted this one', [post('11111111', 0)])];
    expect(planVintedLive([other], items, NOW).close).toEqual([]);
  });

  it('puts a listing it did not know on record, for the one item with that title', () => {
    const kit = item('kit', 'Coin tubes for Quarters, Dimes, Nickels, and Pennies');
    const plan = planVintedLive([on('10944902064', 'Coin tubes for Quarters, Dimes, Nickels, and Pennies')], [kit], NOW);
    expect(plan.add).toEqual([{ itemId: 'kit', title: kit.title, vintedId: '10944902064' }]);
  });

  it('moves the record when the listing was posted again by hand', () => {
    const plan = planVintedLive([on('22222222', 'Samsung CD-R 5 pack')], [item('cd', 'Samsung CD-R 5 pack', [post('11111111')])], NOW);
    expect(plan.close.map((c) => c.itemId)).toEqual(['cd']);
    expect(plan.add.map((a) => a.vintedId)).toEqual(['22222222']);
  });

  it('follows the new listing of an item whose last sale is not matched yet, and leaves the old record alone', () => {
    const t = 'BCW Display Slab Inserts, Quarter White Foam';
    const listings = [on('10636741181', t, 'unsettled'), on('11351799584', t)];
    const plan = planVintedLive(listings, [item('s', t, [post('10636741181')])], NOW);
    expect(plan).toEqual({ close: [], add: [{ itemId: 's', title: t, vintedId: '11351799584' }], hidden: [] });
    expect(planVintedLive(listings, [item('s', t, [post('10636741181')], 'SOLD')], NOW).add).toEqual([]);
    // and once it is on record there is nothing left to do
    expect(planVintedLive(listings, [item('s', t, [post('10636741181'), post('11351799584', 0)])], NOW)).toEqual({ close: [], add: [], hidden: [] });
  });

  it('does not guess between two items, revive a sold item, or trust a listing that was just removed', () => {
    const live = [on('1000001', 'Same title twice'), on('1000002', 'Sold out item here'), on('1000003', 'Removed a minute ago')];
    const items = [
      item('a', 'Same title twice'), item('b', 'Same title twice', [], 'SOLD'),
      item('c', 'Sold out item here', [gone(3)], 'SOLD'),
      item('d', 'Removed a minute ago', [post('1000003', 9), gone(0)]),
    ];
    expect(planVintedLive(live, items, NOW).add).toEqual([]);
  });

  it('adds one record when the same title is up twice', () => {
    const plan = planVintedLive([on('1000001', 'Up there twice'), on('1000002', 'Up there twice')], [item('a', 'Up there twice')], NOW);
    expect(plan.add).toHaveLength(1);
  });

  it('refuses a report that shows nothing live or would close too much', () => {
    const items = Array.from({ length: 20 }, (_, i) => item(`i${i}`, `Item number ${i} title`, [post(String(5000000 + i))]));
    expect(planVintedLive([], items, NOW)).toMatchObject({ close: [], refused: 'nothing_live' });
    expect(planVintedLive([other], items, NOW)).toMatchObject({ close: [], add: [], refused: 'too_many' });
  });
});

describe('sanitizeVintedListings', () => {
  it('drops anything that is not a listing', () => {
    expect(sanitizeVintedListings([on('10944902064', 'ok'), on('x', 'bad id'), { vintedId: '10944902065' }, on('10944902066', 'bad', 'closed' as any), null])).toHaveLength(1);
    expect(sanitizeVintedListings('no')).toEqual([]);
  });
  it('reads an id from a saved link', () => {
    expect(vintedIdOf('https://www.vinted.com/items/10944902064-coin-tubes#title=x')).toBe('10944902064');
    expect(vintedIdOf('m123')).toBe('');
  });
});
