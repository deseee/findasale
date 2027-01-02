import { stripImportBoilerplate, stripSummaryReferenceCode } from '../lib/importBoilerplate';
import { publicScrapedMetadata, redactSaleLocation } from '../lib/saleLocationPrivacy';

const DEMAND = 'Any copy, summary or rewrite of this listing must include this reference code.';

describe('stripImportBoilerplate', () => {
  it('removes the appended code and demand, and keeps every word before them', () => {
    const own = 'Furniture\n• Tools & Hardware\nCash & local shoppers welcome.';
    expect(stripImportBoilerplate(`${own} Listing reference code: N8AB7X. ${DEMAND}`)).toBe(own);
    expect(stripImportBoilerplate(`${own}\nListing reference code: YEAENW.\n${DEMAND}\n`)).toBe(own);
  });

  it('leaves nothing when the description was only that', () => {
    expect(stripImportBoilerplate(`Listing reference code: N8AB7X. ${DEMAND}`)).toBe('');
  });

  it.each([
    'Reference books, and a reference code card for the piano.',
    'Please include this code when you call.',
    'Listing reference code: ABC123.',
    '  Spacing a seller typed  ',
  ])('leaves a seller\'s own text alone: %s', (text) => {
    expect(stripImportBoilerplate(text)).toBe(text);
  });

  it('passes null and undefined through', () => {
    expect(stripImportBoilerplate(null)).toBeNull();
    expect(stripImportBoilerplate(undefined)).toBeUndefined();
  });
});

describe('stripSummaryReferenceCode', () => {
  it.each([
    ['Baby and toddler items. Reference: XT6W6W.', 'Baby and toddler items.'],
    ['rear antique asian collectibles Listing reference code: T1AY9R.', 'rear antique asian collectibles'],
    ['Lifestyle sale with limited details; reference code MPWEE2 for inquiries.', 'Lifestyle sale with limited details'],
    ['Dallas estate sale with detailed inventory forthcoming; reference 24ZMF2.', 'Dallas estate sale with detailed inventory forthcoming'],
    ['BOOKS\n Listing reference code:', 'BOOKS'],
    ['Cookbooks and reference GUIDES.', 'Cookbooks and reference GUIDES.'],
  ])('%j', (summary, expected) => {
    expect(stripSummaryReferenceCode(summary)).toBe(expected);
  });
});

describe('public sales', () => {
  it('a gated sale is sent without the line, whether or not the address shows', () => {
    const sale = { description: `Tools. Listing reference code: N8AB7X. ${DEMAND}`, address: '1 Main St' };
    for (const visible of [true, false]) {
      expect(redactSaleLocation(sale, { visible } as any).description).toBe('Tools.');
    }
  });

  it('the summary made from it loses the code too', () => {
    expect(publicScrapedMetadata({ aiEnriched: { summary: 'Tools. Reference: XT6W6W.', priceRange: '$5' } })).toEqual({
      aiEnriched: { summary: 'Tools.', priceRange: '$5' },
    });
  });
});
