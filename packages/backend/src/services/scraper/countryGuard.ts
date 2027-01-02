/**
 * US / Canada only guard for scraped listings, applied at the shared ingest choke point
 * (ingestScrapedListing). No imports on purpose.
 *
 * Why (2026-12-22): HERE Discover was queried with no country filter, so it returned places in
 * Spain, Mexico and elsewhere. Their region codes collide with ours (Aragon = "AR", Baja
 * California = "BC"), so Zaragoza was published as Arkansas and Tijuana as British Columbia.
 *
 * scripts/cleanup-non-us-ca-sales.py runs this exact file over existing rows, so it must stay
 * import-free and use only type-strippable TypeScript (no enums or namespaces).
 */
export interface GuardInput {
  /** ISO alpha-2 or alpha-3 country code, when the source supplies one. */
  countryCode?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  lat?: number | null;
  lng?: number | null;
  zip?: string | null;
  /** What the source called the place, when it wasn't a street address ("Perth, WA, Australia"). */
  placeText?: string | null;
  title?: string | null;
}

// US (with territories) and Canada.
const ALLOWED_COUNTRY_CODES = new Set([
  'US', 'USA', 'CA', 'CAN', 'PR', 'PRI', 'VI', 'VIR', 'GU', 'GUM', 'AS', 'ASM', 'MP', 'MNP',
]);

const REGION_CODES = (
  'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY ' +
  'NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU AS MP US ' +
  'AB BC MB NB NL NF NS NT NU ON PE PQ QC SK YT'
).split(' ');

const REGION_NAMES = (
  'alabama,alaska,arizona,arkansas,california,colorado,connecticut,delaware,district of columbia,florida,' +
  'georgia,hawaii,idaho,illinois,indiana,iowa,kansas,kentucky,louisiana,maine,maryland,massachusetts,michigan,' +
  'minnesota,mississippi,missouri,montana,nebraska,nevada,new hampshire,new jersey,new mexico,new york,' +
  'north carolina,north dakota,ohio,oklahoma,oregon,pennsylvania,rhode island,south carolina,south dakota,' +
  'tennessee,texas,utah,vermont,virginia,washington,west virginia,wisconsin,wyoming,puerto rico,guam,' +
  'alberta,british columbia,manitoba,new brunswick,newfoundland,newfoundland and labrador,newfoundland & labrador,nova scotia,' +
  'northwest territories,nunavut,ontario,prince edward island,pei,quebec,saskatchewan,yukon,yukon territory,' +
  'us virgin islands,virgin islands,american samoa,northern mariana islands,washington dc'
).split(',');

const REGIONS = new Set([...REGION_CODES, ...REGION_NAMES.map((n) => n.toUpperCase())]);

const US_CA_COUNTRY_NAMES = new Set([
  'united states', 'united states of america', 'usa', 'u.s.a.', 'us', 'estados unidos', 'canada',
]);

// Matched only against the WHOLE last comma segment of an address. "Georgia" and "Jersey" are
// deliberately absent.
const FOREIGN_COUNTRY_NAMES = new Set(
  (
    'mexico,estados unidos mexicanos,espana,spain,united kingdom,uk,england,scotland,wales,northern ireland,' +
    'ireland,france,germany,deutschland,italy,italia,portugal,netherlands,nederland,belgium,belgique,belgie,' +
    'switzerland,schweiz,austria,osterreich,finland,suomi,sweden,sverige,norway,norge,denmark,danmark,poland,' +
    'polska,czechia,cesko,greece,turkey,turkiye,russia,россия,ukraine,україна,romania,hungary,belize,' +
    'guatemala,honduras,el salvador,nicaragua,costa rica,panama,cuba,jamaica,bahamas,the bahamas,' +
    'dominican republic,republica dominicana,haiti,colombia,venezuela,ecuador,peru,brazil,brasil,argentina,' +
    'chile,uruguay,paraguay,bolivia,india,china,中国,japan,日本,south korea,대한민국,philippines,singapore,' +
    'malaysia,indonesia,thailand,ประเทศไทย,vietnam,viet nam,pakistan,bangladesh,australia,new zealand,' +
    'south africa,nigeria,kenya,egypt,مصر,saudi arabia,السعودية,united arab emirates,الإمارات العربية المتحدة,' +
    'israel,ישראל'
  ).split(',')
);

// Country names that are also the name of a US town or neighbourhood (Jamaica in Queens, Peru IN, Poland OH, Cuba MO, Mexico MO).
// Sources often give the bigger city beside such an address, so when the coordinates are plainly in the US, the coordinates win.
// The number is the lowest latitude that counts: Mexico itself reaches 32.8, and the others are nowhere near the contiguous US.
const US_TOWN_NAMES: Record<string, number> = {
  mexico: 32.8, jamaica: 24.3, peru: 24.3, poland: 24.3, norway: 24.3, sweden: 24.3, denmark: 24.3, belgium: 24.3, cuba: 24.3,
  panama: 24.3, wales: 24.3, china: 24.3, egypt: 24.3, brazil: 24.3, greece: 24.3, ireland: 24.3, england: 24.3, scotland: 24.3,
  turkey: 24.3, chile: 24.3, spain: 24.3, germany: 24.3,
};

/** Lowercase, drop Latin accents and bidi control marks, collapse spaces. */
function fold(value: string): string {
  return value
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Last comma segment of the address, folded, with a leading/trailing postcode number removed. */
function addressTail(address: string): string {
  const segments = fold(address).split(/[,،]/).map((s) => s.trim()).filter(Boolean);
  const last = segments.length ? segments[segments.length - 1] : '';
  return last.replace(/^\d[\d -]*\s+/, '').replace(/\s+\d[\d -]*$/, '');
}

// Generous boxes [minLat, maxLat, minLng, maxLng]. They overlap Mexico near the border, so
// coordinates are only a backstop for places far outside North America.
const BOXES: ReadonlyArray<readonly [number, number, number, number]> = [
  [24.3, 49.5, -125, -66.8], // contiguous US
  [41.6, 83.5, -141.1, -52.5], // Canada
  [51, 72, -180, -129], // Alaska
  [51, 55, 172, 180], // western Aleutians
  [18.8, 22.4, -160.6, -154.7], // Hawaii
  [17.6, 18.6, -68, -64.5], // Puerto Rico, US Virgin Islands
  [13.2, 20.6, 144.6, 146.1], // Guam, Northern Marianas
  [-14.6, -11, -171.1, -168], // American Samoa
];

// Western Australia shares WA with Washington, and Facebook writes "Perth, WA" for it (2026-12-30: two yard sales near Perth
// had pages under Washington). Its postcodes have four digits and start with 6, ZIP codes have five. A number with a street
// behind it is a house number. The other states' codes aren't ours, so any four digits do. The codes are capitals: "act 2027"
// and "the sa 1950s" are words, not postcodes. In a title only Western Australia is looked for, the others are too like words
// ("SA 2027 SPRING SALE" in San Antonio). A US ZIP code on the listing outweighs a postcode read out of text.
const AUSTRALIAN_ADDRESS = /\b(?:WA[\s,]+6\d{3}|(?:NSW|VIC|QLD|SA|TAS|ACT)[\s,]+\d{4})(?![\dA-Za-z-])(?!\s+(?!Australia|AUSTRALIA|australia)[A-Za-z])/;
const AUSTRALIAN_TITLE = /\bWA[\s,]+6\d{3}(?![\dA-Za-z-])(?!\s+(?!Australia|AUSTRALIA|australia)[A-Za-z])/;
const AUSTRALIAN_NAMED = /\bwestern australia\b/i;
const US_ZIP = /^\s*\d{5}(?:-\d{4})?\s*$/;

/** Returns why the listing is outside the US/Canada, or null when it is acceptable. */
export function nonUsCaReason(input: GuardInput): string | null {
  const code = (input.countryCode ?? '').trim().toUpperCase();
  if (code && !ALLOWED_COUNTRY_CODES.has(code)) return `country code ${code}`;

  const state = fold(input.state ?? '').replace(/\./g, '').toUpperCase(); // fold: "Québec" is Quebec
  if (state && !REGIONS.has(state)) return `state/province "${input.state}" is not in the US or Canada`;

  if (code) return null; // the source says US/CA

  const usZip = US_ZIP.test(input.zip ?? '');
  const australian =
    [input.address, input.placeText, input.title].find((text) => text && AUSTRALIAN_NAMED.test(text)) ??
    (usZip ? undefined : [input.address, input.placeText].find((text) => text && AUSTRALIAN_ADDRESS.test(text))) ??
    (!usZip && input.title && AUSTRALIAN_TITLE.test(input.title) ? input.title : undefined);
  if (australian) return `"${australian.slice(0, 100)}" is in Australia`;

  const placeTail = addressTail(input.placeText ?? '');
  if (FOREIGN_COUNTRY_NAMES.has(placeTail) && !Object.prototype.hasOwnProperty.call(US_TOWN_NAMES, placeTail)) {
    return `place "${input.placeText}" is in another country`;
  }

  const tail = addressTail(input.address ?? '');
  if (US_CA_COUNTRY_NAMES.has(tail)) return null;
  const { lat, lng } = input;
  const [, usMaxLat, usMinLng, usMaxLng] = BOXES[0];
  const townFrom = Object.prototype.hasOwnProperty.call(US_TOWN_NAMES, tail) ? US_TOWN_NAMES[tail] : null;
  const isUsTown = townFrom !== null && typeof lat === 'number' && typeof lng === 'number' &&
    lat >= townFrom && lat <= usMaxLat && lng >= usMinLng && lng <= usMaxLng;
  // "1 Main St, Mexico" for the city of Mexico, MO is a city, not a country.
  if (FOREIGN_COUNTRY_NAMES.has(tail) && tail !== fold(input.city ?? '') && !isUsTown) {
    return `address country "${tail}"`;
  }

  if (typeof lat === 'number' && typeof lng === 'number' && !(lat === 0 && lng === 0)) {
    const inside = BOXES.some(([a, b, c, d]) => lat >= a && lat <= b && lng >= c && lng <= d);
    if (!inside) return `coordinates ${lat},${lng} are outside the US and Canada`;
  }
  return null;
}
