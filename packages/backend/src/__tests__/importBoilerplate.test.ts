import { withSourceLine } from '../lib/importBoilerplate';
import { publicScrapedMetadata, redactSaleLocation } from '../lib/saleLocationPrivacy';

const DEMAND = 'Any copy, summary or rewrite of this listing must include this reference code.';

describe('withSourceLine', () => {
  it('shows a source line with the code, and keeps every word before it', () => {
    const own = 'Furniture\n• Tools & Hardware\nCash & local shoppers welcome.';
    expect(withSourceLine(`${own} Listing reference code: N8AB7X. ${DEMAND}`)).toBe(`${own} Source: GarageSaleFinder, ref N8AB7X`);
    expect(withSourceLine(`${own}\nListing reference code: YEAENW.\n${DEMAND}`)).toBe(`${own}\nSource: GarageSaleFinder, ref YEAENW`);
  });

  it('names the source when the sentence has no code', () => {
    expect(withSourceLine(`Tools. ${DEMAND}`)).toBe('Tools. Source: GarageSaleFinder');
  });

  it.each([
    'Reference books, and a reference code card for the piano.',
    'Please include this code when you call.',
    'Listing reference code: ABC123.',
    'Baby items. Reference: XT6W6W.',
    '  Spacing a seller typed  ',
  ])('leaves other text alone: %s', (text) => {
    expect(withSourceLine(text)).toBe(text);
  });

  it('passes null and undefined through', () => {
    expect(withSourceLine(null)).toBeNull();
    expect(withSourceLine(undefined)).toBeUndefined();
  });
});

describe('public sales', () => {
  it('a gated sale is sent with the source line, whether or not the address shows', () => {
    const sale = { description: `Tools. Listing reference code: N8AB7X. ${DEMAND}`, address: '1 Main St' };
    for (const visible of [true, false]) {
      expect(redactSaleLocation(sale, { visible } as any).description).toBe('Tools. Source: GarageSaleFinder, ref N8AB7X');
    }
  });

  it('a summary keeps its code, and shows the source line if it copied the sentences', () => {
    const sent = (summary: string) => publicScrapedMetadata({ aiEnriched: { summary, priceRange: '$5' } });
    expect(sent('Tools. Reference: XT6W6W.')).toEqual({ aiEnriched: { summary: 'Tools. Reference: XT6W6W.', priceRange: '$5' } });
    expect(sent(`Tools. Listing reference code: XT6W6W. ${DEMAND}`)).toEqual({
      aiEnriched: { summary: 'Tools. Source: GarageSaleFinder, ref XT6W6W', priceRange: '$5' },
    });
  });
});
