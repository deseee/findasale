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
