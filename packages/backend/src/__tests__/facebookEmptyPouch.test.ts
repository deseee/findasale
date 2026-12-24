import { checkEligibility } from '../services/marketplaceEligibilityRules';

const EMPTY = 'Yankee Girl Union Worker Made Chewing Tobacco 3 oz Pouch Scotten Dillon Co. VTG';
const fb = (title: string) =>
  checkEligibility('FACEBOOK', { category: 'Collectibles:Tobacciana:Other Tobacciana', ebayCategoryId: null, title }).eligible;

describe('Facebook tobacco pouch', () => {
  it('allows the listing the seller confirmed is empty, like an empty tobacco tin', () => {
    expect(fb(EMPTY)).toBe(true);
    expect(fb('Vintage Greenbrier 1 Oz Sample Size Tobacco Tin Kentucky Club Product Empty')).toBe(true);
  });

  it.each([
    'Chewing Tobacco 3 oz Pouch',
    'Yankee Girl Chewing Tobacco Pouch sealed',
    'Sealed ' + EMPTY,
    EMPTY + ' lot of 3 packs',
    'Red Man chewing tobacco 3 oz pouch full',
  ])('still blocks a pouch that may hold tobacco: %s', (title) => {
    expect(fb(title)).toBe(false);
  });
});
