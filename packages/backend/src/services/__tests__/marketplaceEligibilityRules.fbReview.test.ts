import { checkEligibility } from '../marketplaceEligibilityRules';

const allowed = (title: string) => checkEligibility('FACEBOOK', { title, category: null, ebayCategoryId: null }).eligible;

describe('Facebook rules: titles found passing in the 2026-12-24 review', () => {
  it.each([
    'Samurai Katana', 'WWII Bayonet in cutlery box', 'Antique Dagger from kitchen estate', 'Machete', 'Crossbow',
    'Ruger 10/22 rifle', 'Antique Revolver', 'Glock 19', 'Box of 12 gauge shotgun shells', 'Sealed Bourbon 750ml',
    'Unopened Vodka', 'Juul pods', 'Glass bong', 'Elephant tusk', 'Morgan Silver Dollar', 'Federal Reserve Note $50', 'Gold coin in display case',
  ])('blocks %s', (title) => expect(allowed(title)).toBe(false));

  it.each(['Whiskey decanter', 'Champagne flutes set', 'Cotton gin print', 'Sex Pistols vinyl LP', 'Kitchen knife set', 'Coin holder tubes', 'Rum raisin recipe book'])(
    'still allows %s', (title) => expect(allowed(title)).toBe(true));
});

describe('Facebook rules: things named after a product are not the product', () => {
  it.each([
    'Oberon Ale Beer Bottle Table Lamp with Orange Shade, 2008', 'Vintage Ben Bay Tin Litho Cigar Box for 50 Cigars',
    'Hofnar Senoritas Special Cigar Tin, Dutch Vintage Tobacciana', 'Empty tobacco tin',
  ])('allows %s', (title) => expect(allowed(title)).toBe(true));
  it.each(['Sealed cigar box', 'Cigar box with 25 cigars', 'Box of cigars', 'Beer bottle lamp with bottle of wine', 'Craft beer 6 pack', 'Cigarette carton'])(
    'still blocks %s', (title) => expect(allowed(title)).toBe(false));
});

describe('Facebook rules: beer signs, steins and old ads are collectibles', () => {
  it.each(['Vintage Beer Sign', 'Antique beer steins', '1950s Schlitz beer advertisement', 'Old wine poster'])('allows %s', (title) => expect(allowed(title)).toBe(true));
  it.each(['Beer sign with a case of beer', 'Sealed beer stein gift set', 'Bottle of wine', 'Tobacco pipe'])('still blocks %s', (title) => expect(allowed(title)).toBe(false));
});
