import { checkEligibility } from '../marketplaceEligibilityRules';

const item = (title: string, category = 'Collectibles', extra: Record<string, unknown> = {}) => ({ title, category, ebayCategoryId: null, ...extra });

// 2026-12-23: a tobacco sign, a cigarette poster and an empty tin were closed on Facebook on one title word.
describe('a sign, poster, advert or empty tin naming tobacco is not the product', () => {
  it.each([
    ['Cruwell-Tabak Fine Tobacco Framed Sign', 'Collectibles:Tobacciana:Signs'],
    ['Camel Turkish Jade Menthol Cigarette Advertising Poster Banner', 'Collectibles'],
    ['Greenbrier 1oz Sample Tobacco Tin, Empty', 'Collectibles'],
  ])('stays listed: %s', (title, category) => {
    expect(checkEligibility('FACEBOOK', item(title, category)).eligible).toBe(true);
    for (const p of ['CRAIGSLIST', 'GUMTREE_AU', 'POSHMARK', 'MERCARI'] as const) {
      const r = checkEligibility(p, item(title, category));
      expect(r.reason || '').not.toMatch(/tobacco/i);
    }
  });
  it.each([
    'Yankee Girl Chewing Tobacco Pouch',
    'Sealed Tin of Pipe Tobacco',
    'Bottle of Wine with Gift Sign',
    'Cigarette Pack Collection with Display Sign',
    'Cuban Cigar',
    'Cigarillos tin',
    'Vintage Beer Sign',
  ])('stays blocked: %s', (title) => {
    expect(checkEligibility('FACEBOOK', item(title)).eligible).toBe(false);
  });
  it('other blocked words are not excused by "sign", and new listings elsewhere are unchanged', () => {
    expect(checkEligibility('FACEBOOK', item('Ivory Sign')).eligible).toBe(false);
    expect(checkEligibility('MERCARI', item('Tobacco Sign', 'Collectibles', { forNewListing: true, price: 20 })).eligible).toBe(false);
  });
});
