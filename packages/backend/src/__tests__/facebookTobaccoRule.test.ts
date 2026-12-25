import fs from 'fs';
import path from 'path';
import { checkEligibility } from '../services/marketplaceEligibilityRules';

const OK = [
  'Yankee Girl Union Worker Made Chewing Tobacco 3 oz Pouch Scotten Dillon Co. VTG',
  'Vintage Greenbrier 1 Oz Sample Size Tobacco Tin Kentucky Club Product Empty',
  'Prince Albert Crimp Cut Tobacco Tin',
  'Framed Camel Turkish Jade Cigarettes Advertising Poster',
  'Cruwell Tabak Tobacco Porcelain Sign',
  'Vintage Cigar Box Wooden',
  'Zippo Cigarette Lighter Brass',
  'Glass Cigar Ashtray',
  'Sterling Silver Cigarette Case',
  'Tobacco Pipe Rack Walnut',
  'Lucky Strike Cigarettes Empty Pack',
  'Cigar Store Indian Statue',
  'Antique Wooden Cigar Mold, 20-cavity Press',
  'Camel Cigarette Yellow Tyvek Windbreaker Jacket, Vintage XL',
  'VTG CHESTERFIELD CIGARETTES TIN WALL  ADVERTISING SIGN  w/ EMBOSSED CIG. PACK',
];
const BLOCKED = [
  'Cuban Cigars Lot',
  'Marlboro Cigarettes Carton',
  'Sealed Prince Albert Tobacco Tin',
  'Vintage Cigar Box with 10 cigars',
  'Red Man Chewing Tobacco',
  'Estate Tobacco Pipe Briar',
  'Zig Zag Rolling Papers',
  'Glass Hookah',
];
const CONFIRM = ['Red Man Chewing Tobacco 3 oz Pouch', 'Vintage Lucky Strike Cigarettes Pack'];

const check = (title: string) => checkEligibility('FACEBOOK', { category: 'Collectibles', ebayCategoryId: null, title });

describe('Facebook tobacco rule', () => {
  it.each(OK)('allows a collectible that holds no tobacco: %s', (t) => {
    expect(check(t).eligible).toBe(true);
  });
  it.each(BLOCKED)('blocks tobacco and smoking gear: %s', (t) => {
    expect(check(t).eligible).toBe(false);
  });
  it.each(CONFIRM)('asks the seller to say a package is empty: %s', (t) => {
    expect(check(t)).toMatchObject({ eligible: false, reason: expect.stringContaining('word empty') });
  });
  it('is the same rule in the extension', () => {
    const block = (file: string) => {
      const src = fs.readFileSync(path.resolve(__dirname, file), 'utf8').replace(/\r\n/g, '\n');
      return src
        .split('// fb-tobacco:start')[1]
        .split('// fb-tobacco:end')[0]
        .split('\n')
        .slice(1)
        .map((l) => l.trim().replace("(text: string): 'ok' | 'blocked' | 'confirm' =>", '(text) =>'))
        .join('\n')
        .trim();
    };
    expect(block('../../../../extension/fas-content.js')).toBe(block('../services/marketplaceEligibilityRules.ts'));
  });
});
