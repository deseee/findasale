/**
 * Addresses typed or picked in a form, and the map position (pin) that goes with them. One rule for the sale and hub forms:
 * a pin belongs to exactly the street, city, state and ZIP it was found for (pinFor). For any other address it is looked up
 * again. A hub can't be saved without a position, so its typed line is looked up on Save (locateTypedAddress); a sale is
 * sent without one and the server looks it up. Tested in lib/__tests__/typedAddress.test.ts.
 */
export interface AddressParts {
  address: string;
  city: string;
  state: string;
  zip: string;
}

export interface Pin {
  lat: number;
  lng: number;
}

/** An address together with the position that was found for it, or that the organizer set for it. */
export type PlacedAddress = AddressParts & Pin;

export const TYPED_ADDRESS_HINT = 'Please type the full address, like 123 Main St, Grand Rapids, MI 49503';
export const CITY_NEEDED = 'Please enter the city and state too, so shoppers can find your sale on the map.';
export const ADDRESS_MISMATCH =
  "The address line doesn't match the city, state and ZIP. Please put only the street in the address line.";

const REGIONS: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska',
  NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina',
  ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island',
  SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia',
  WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', PR: 'Puerto Rico', VI: 'Virgin Islands', GU: 'Guam',
  AB: 'Alberta', BC: 'British Columbia', MB: 'Manitoba', NB: 'New Brunswick', NL: 'Newfoundland and Labrador',
  NS: 'Nova Scotia', NT: 'Northwest Territories', NU: 'Nunavut', ON: 'Ontario', PE: 'Prince Edward Island', QC: 'Quebec',
  SK: 'Saskatchewan', YT: 'Yukon',
};
/** Abbreviations other than the two letters, as they are written with dots. The dots may be left out, see namesState. */
const ABBREVIATIONS: Record<string, string> = {
  AL: 'Ala.', AZ: 'Ariz.', AR: 'Ark.', CA: 'Calif.|Cal.', CO: 'Colo.', CT: 'Conn.', DE: 'Del.', DC: 'D.C.', FL: 'Fla.', IL: 'Ill.',
  IN: 'Ind.', KS: 'Kans.|Kan.', LA: 'La.', ME: 'Me.', MA: 'Mass.', MI: 'Mich.', MN: 'Minn.', MS: 'Miss.', MT: 'Mont.', NE: 'Nebr.|Neb.',
  NV: 'Nev.', NH: 'N.H.', NJ: 'N.J.', NM: 'N.M.|N.Mex.', NY: 'N.Y.', NC: 'N.C.', ND: 'N.D.|N.Dak.', OK: 'Okla.',
  OR: 'Oreg.|Ore.', PA: 'Penna.|Penn.|Pa.', PR: 'P.R.', RI: 'R.I.', SC: 'S.C.', SD: 'S.D.|S.Dak.', TN: 'Tenn.', TX: 'Tex.', WA: 'Wash.',
  WV: 'W.Va.|W.V.', WI: 'Wisc.|Wis.', WY: 'Wyo.', AB: 'Alta.', BC: 'B.C.', MB: 'Man.', NB: 'N.B.', NL: 'Nfld.', NS: 'N.S.',
  NT: 'N.W.T.', ON: 'Ont.', PE: 'P.E.I.', QC: 'Que.|P.Q.', SK: 'Sask.',
};
const ABBREVIATED = Object.keys(ABBREVIATIONS).flatMap((code) => ABBREVIATIONS[code].split('|').map((text) => ({ code, text })));
const undotted = (s: string) => s.replace(/\.\s*/g, '').toLowerCase();
const CODE_OF = new Map(
  Object.entries(REGIONS).flatMap(([code, name]) => [[code.toLowerCase(), code], [name.toLowerCase(), code]])
    .concat(ABBREVIATED.map(({ code, text }) => [undotted(text), code])) as Array<[string, string]>
);
/** "N.Y.", "N. Y." and "N.Y"; "Mich." and "Mich"; but "Pa." and "D.C." only with a dot: without one they are the two letters. */
const ABBREVIATED_REGION = ABBREVIATED.map(({ text }) =>
  text.replace(/\.(?=.)/g, '\\.\\s?').replace(/\.$/, /^[A-Za-z]{2}\.$/.test(text) ? '\\.' : '\\.?')
).join('|');
const REGION = `${ABBREVIATED_REGION}|${Object.keys(REGIONS).concat(Object.values(REGIONS)).join('|')}`;

const COUNTRY = '(?:USA|U\\.S\\.A\\.?|US|U\\.S\\.?|United States(?: of America)?|Canada)\\.?';
const ZIP = '\\d{5}(?:-\\d{4})?|[A-Za-z]\\d[A-Za-z] ?\\d[A-Za-z]\\d';
/** "…, MI 49503 USA" at the end of a line: what is before it, the separator, the state, the ZIP. */
const REGION_END = new RegExp(`^(.+?)(\\s*,\\s*|\\s+)(${REGION})\\.?(?:[\\s,]*(${ZIP}))?(?:[\\s,]+${COUNTRY})?$`, 'i');
const DIRECTIONS = 'n|s|e|w|ne|nw|se|sw|north|south|east|west|northeast|northwest|southeast|southwest';
const UNIT_WORDS = 'apt|apartment|unit|suite|ste|bldg|building|fl|floor|lot|room|rm|space|spc|stall|booth|hall|gate|level|rear|upper|lower|front|back|basement|garage|north|south|east|west';
/** "Suite B", "East Entrance", "2nd floor", "NE": part of the street, never a city. "East Lansing" is a city. */
const UNIT = new RegExp(`\\d|^#|^(?:${DIRECTIONS})\\.?$|^(?:${UNIT_WORDS})(?:\\s+(?:[a-z]|entrance|level|floor|unit|side|end|wing|door|lot|building|half|parking))?$`, 'i');
/** Towns named like a part of the street, each in its own state only: "5 Oak St, West, TX", "5 Birch Ave, 100 Mile House, BC". */
const TOWNS_LIKE_A_UNIT: Record<string, RegExp> = {
  TX: /^(?:west|3 rivers)$/i, NY: /^hall$/i, SC: /^north$/i, OK: /^gate$/i, BC: /^\d+ mile (?:house|ranch)$/i,
  CA: /^(?:29|1000) palms$/i, MI: /^3 (?:rivers|oaks)$/i, WI: /^2 rivers$/i, MN: /^2 harbors$/i,
};
const isUnit = (part: string, state: string) => UNIT.test(part) && !TOWNS_LIKE_A_UNIT[state]?.test(part);
const STREET_WORDS = 'st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|hwy|highway|pkwy|parkway|way|pl|place|ter|terrace|cir|circle|ct|court|trl|trail';
const ENDS_LIKE_A_STREET = new RegExp(`(?:^|\\s)(?:${STREET_WORDS})\\.?$`, 'i');
/** "219", "219 E": a house number without a street name. */
const NO_STREET_NAME = new RegExp(`^\\S+(?:\\s+(?:${DIRECTIONS})\\.?)*$`, 'i');
/** What may follow a street word and still be the same street: "Terrace Park Blvd NE", "County Road PA", "Highway Business 31". */
const SAME_STREET =
  `(?:${DIRECTIONS}|${UNIT_WORDS}|double)\\b|[a-z]{1,2}\\.?(?:\\s+(?:${DIRECTIONS}|${UNIT_WORDS})\\b.*)?$|.*\\d|` +
  `(?:.*\\s)?(?:${STREET_WORDS}|alley|aly|loop|run|pass|pike|plaza|square|sq|row|crossing|xing|ext|extension)\\.?(?:\\s+(?:${DIRECTIONS}|${UNIT_WORDS}|[a-z])\\b\\.?)*$`;
/** More words after the street ("5 Oak St Grand Rapids"), so they may be a city. Not "100 N St Clair", where St is Saint. */
const WORDS_AFTER_STREET = new RegExp(
  `^(?!\\S+\\s+(?:[nsew]\\.?|rue|boul\\.?|boulevard|blvd|avenue|ave|av\\.?)\\s+st\\.?\\s+\\S+(?:\\s+(?:${DIRECTIONS}|est|ouest|o))?$)` +
  `\\S+\\s+\\S+\\s(?:.*\\s)?(?:${STREET_WORDS})\\b\\.?,?\\s+(?:(?:${DIRECTIONS})\\b\\.?\\s+)?(?!${SAME_STREET})[a-z]`, 'i');
/** The same after a numbered road or a PO box: "47000 M-40 Paw Paw", "PO Box 12 Lawton". Not "5 US Highway 31 N Business". */
const ROUTE_WORDS = `${DIRECTIONS}|est|ouest|o|business|bus|bypass|byp|alternate|alt|connector|frontage|feeder|fwy|freeway|expy|expressway|tpke|turnpike|station|stn`;
const WORDS_AFTER_ROUTE = new RegExp(
  `(?:^|\\s)(?:(?:highway|hwy|route|rte|rt|road|rd|interstate|box|rr|fm|rm|sr|sh|cr|us|u\\.\\s?s\\.)[\\s.#-]*|[a-z]{2}-|[mik][\\s-]?)` +
  `\\d+(?:\\.\\d+|-?[a-z]|[-/]\\d+)?(?:\\s+(?:${ROUTE_WORDS})\\b\\.?)*\\s+(?:\\d+ mile (?:house|ranch)\\b|(?!(?:${ROUTE_WORDS}|and|at|truck|service|access)\\b|(?:park|cent(?:er|re))$|${SAME_STREET})[a-z])`, 'i');
const hasWordsAfterStreet = (address: string) => WORDS_AFTER_STREET.test(address) || WORDS_AFTER_ROUTE.test(address);
/**
 * Short forms that are also a street ending, a direction or a word ("Monroe Ave NE", "Via La", "Big Store Co"). After a comma
 * or before a ZIP code of that state they are the state. The first list is doubtful in capitals too.
 */
const OFTEN_STREET = ['NE', 'CT', 'LA', 'PR', 'AL'];
const WORDS_UNLESS_CAPITALS = ['CO', 'IN', 'OR', 'ME', 'HI', 'OK', 'DE', 'PA', 'MA', 'ID', 'ON', 'MS', 'MT'];
/** Cities that make such a short form the state in small letters too: "5 oak st, denver co", but not "5 oak st, big store co". */
const KNOWN_CITIES: Record<string, string> = {
  NE: 'omaha|lincoln|bellevue|grand island|kearney', CT: 'bridgeport|stamford|new haven|hartford|waterbury|norwalk|danbury',
  LA: 'new orleans|baton rouge|shreveport|lafayette|lake charles|metairie', PR: 'san juan|bayamon|carolina|ponce|caguas',
  AL: 'huntsville|birmingham|montgomery|mobile|tuscaloosa|auburn', CO: 'denver|colorado springs|aurora|fort collins|lakewood|thornton|arvada|boulder|pueblo|greeley|grand junction',
  IN: 'indianapolis|fort wayne|evansville|south bend|carmel|bloomington|hammond|gary|lafayette|elkhart|mishawaka|muncie|terre haute|michigan city',
  OR: 'portland|salem|eugene|gresham|hillsboro|bend|beaverton|medford|corvallis', ME: 'portland|lewiston|bangor|augusta|auburn',
  HI: 'honolulu|hilo|kailua|lahaina', OK: 'oklahoma city|tulsa|norman|broken arrow|edmond|lawton', DE: 'wilmington|dover|newark',
  PA: 'philadelphia|pittsburgh|allentown|reading|erie|scranton|bethlehem|lancaster|harrisburg|york',
  MA: 'boston|worcester|springfield|cambridge|lowell|brockton|quincy|new bedford|salem', ID: 'boise|meridian|nampa|idaho falls|pocatello|coeur d\'alene',
  ON: 'toronto|ottawa|mississauga|brampton|hamilton|london|markham|kitchener|windsor|sudbury|kingston|guelph|barrie',
  MS: 'jackson|gulfport|southaven|biloxi|hattiesburg|tupelo', MT: 'billings|missoula|great falls|bozeman|butte|helena|kalispell',
};
/** What the ZIP codes of each state begin with: the NE in "1400 Monroe Ave NE 49505" isn't Nebraska. */
const ZIP_STARTS: Record<string, string> = {
  0: 'CT MA ME NH NJ RI VT PR VI', 1: 'DE NY PA', 2: 'DC MD NC SC VA WV', 3: 'AL FL GA MS TN', 4: 'IN KY MI OH', 5: 'IA MN MT ND SD WI',
  6: 'IL KS MO NE', 7: 'AR LA OK TX', 8: 'AZ CO ID NM NV UT WY', 9: 'AK CA GU HI OR WA',
  A: 'NL', B: 'NS', C: 'PE', E: 'NB', G: 'QC', H: 'QC', J: 'QC', K: 'ON', L: 'ON', M: 'ON', N: 'ON', P: 'ON', R: 'MB', S: 'SK', T: 'AB',
  V: 'BC', X: 'NT NU', Y: 'YT',
};

const norm = (s: string | null | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const stateCode = (s: string) => CODE_OF.get(undotted(norm(s))) ?? s.trim();
const zip5 = (s: string) => norm(s).split('-')[0].replace(' ', '');

type CityStateZip = Omit<AddressParts, 'address'>;
type Line =
  | { is: 'full'; parts: AddressParts }
  | { is: 'street'; address: string }
  | { is: 'maybe' } // the street and something else that may be a city or a place ("123 Main St, Downtown")
  | { is: 'cityless'; address: string; state: string; zip: string }; // a state or ZIP, but no city that can be told from the street

/** A trailing code is only a state when a city is typed before it, after a comma, or a ZIP code of that state follows. */
function namesState(region: string, afterComma: boolean, parts: string[], zip: string, onFile: CityStateZip): boolean {
  const state = stateCode(region);
  if (zip && ZIP_STARTS[zip[0].toUpperCase()]?.includes(state)) return true;
  const oftenStreet = region.length > 2 || OFTEN_STREET.includes(state);
  if (!oftenStreet && !WORDS_UNLESS_CAPITALS.includes(state)) return parts.length > 1 || afterComma;
  if (zip) return false;
  const last = parts[parts.length - 1];
  const hasCity = parts.length > 1 && !isUnit(last, state);
  // "Mich" without its dot is only clear after a city and a comma: "5 Oak St, Car Wash" isn't in Washington.
  if (/^[a-z]{3,}$/i.test(region) && norm(region) !== norm(REGIONS[state])) return hasCity && afterComma;
  if (hasCity && (KNOWN_CITIES[state]?.split('|').includes(norm(last)) || (norm(last) === norm(onFile.city) && state === stateCode(onFile.state)))) return true;
  if (afterComma) return hasCity || region.length > 2 || state === stateCode(onFile.state);
  if (!hasCity || (region.length === 2 && region !== state) || ENDS_LIKE_A_STREET.test(last)) return false;
  return !oftenStreet || !onFile.state.trim() || state === stateCode(onFile.state) || /^\S*\d/.test(parts[0]);
}

/** What a typed line holds. `onFile` is where it is expected to be, if known: it helps to find where the street ends. */
function readLine(typed: string, onFile: CityStateZip): Line {
  let line = typed.trim().replace(/\s+/g, ' ').replace(/[\s,]+$/, '').replace(new RegExp(`\\s*,\\s*${COUNTRY}$`, 'i'), '');
  const city = norm(onFile.city);
  /** "5 Oak St Paw Paw" without the city on file, or null. */
  const beforeCity = (text: string) => {
    const street = city && norm(text).endsWith(` ${city}`) ? text.slice(0, -city.length).replace(/[\s,]+$/, '') : '';
    return /\S\s+\S/.test(street) ? street : null;
  };
  const end = REGION_END.exec(line);
  if (end) {
    const [, head, separator, region, zip = ''] = end;
    const state = stateCode(region);
    const found = (address: string, foundCity: string): Line => ({ is: 'full', parts: { address, city: foundCity, state, zip } });
    const parts = head.split(',').map((p) => p.trim()).filter((p, i) => p && !(i > 1 && /\bcounty$/i.test(p)));
    const last = parts[parts.length - 1] ?? '';
    if (namesState(region, separator.includes(','), parts, zip, onFile)) {
      if (parts.length > 1 && (!isUnit(last, state) || norm(last) === city)) return found(parts.slice(0, -1).join(', '), last);
      if (city && parts.length === 1 && norm(last) === city) return { is: 'maybe' }; // "Grand Rapids, MI": no street
      const street = beforeCity(parts.join(', '));
      if (street) return found(street, onFile.city.trim());
      // "5 Oak St, MI 49503" is 5 Oak St, but "12 Elm Ct 06010", "Monroe Ave NE 68508" and "County Road PA 15001" keep the last word.
      // "219 E Michigan 49079" does too: without it there is no street name.
      const isStreetEnd = !separator.includes(',') && (OFTEN_STREET.includes(state) || /(?:^|\s)(?:road|rd|highway|hwy|route|rte)\.?$/i.test(last) || NO_STREET_NAME.test(last));
      const inStreet = isStreetEnd ? ` ${region}` : '';
      return { is: 'cityless', address: parts.join(', ') + inStreet, state, zip };
    }
    // "5 Oak St Paw Paw MI", without a comma or ZIP: the city on file shows where the street ends. Small letters could be a
    // word or a direction, unless the city is what follows the street ("5 oak st paw paw mi").
    const street = state === stateCode(onFile.state) || !onFile.state.trim() ? beforeCity(parts.join(', ')) : null;
    if (street && !zip && (region === state || region.includes('.') || hasWordsAfterStreet(last))) return found(street, onFile.city.trim());
  }
  const lastZip = /[\s,]+(\d{5})(?:-\d{4})?$/.exec(line);
  if (lastZip && lastZip[1] === zip5(onFile.zip)) line = line.slice(0, lastZip.index);
  const [street, ...rest] = line.split(',').map((p) => p.trim()).filter(Boolean);
  if (!street) return { is: 'maybe' };
  if (city && rest.length > 0 && norm(rest[rest.length - 1]) === city) rest.pop();
  let address = [street, ...rest].join(', ');
  const withoutCity = hasWordsAfterStreet(address) ? beforeCity(address) : null;
  if (withoutCity && !hasWordsAfterStreet(withoutCity)) address = withoutCity;
  const maybeCity = rest.some((p) => !isUnit(p, stateCode(onFile.state))) || hasWordsAfterStreet(address) || /\s\d{5}(?:-\d{4})?$/.test(address);
  return maybeCity ? { is: 'maybe' } : { is: 'street', address };
}

/** Whether a line that names a state or ZIP but no city is a street in the city that is on file or in the boxes. */
const fits = (line: { address: string; state: string; zip: string }, { state, zip }: CityStateZip) =>
  /\d/.test(line.address) && !hasWordsAfterStreet(line.address) &&
  (!state.trim() || stateCode(state) === line.state) && (!line.zip || !zip.trim() || zip5(zip) === zip5(line.zip));

/**
 * "123 Main St, Grand Rapids, MI 49503" in parts. A picked suggestion leaves only the street in the field, so a line that is
 * just a street ("123 Main St Unit 4") keeps the city, state and ZIP already on file. Null when it isn't clear what the city
 * or state is: another city must never be saved under the one on file.
 */
export function splitTypedAddress(line: string, onFile: CityStateZip): AddressParts | null {
  const read = readLine(line, onFile);
  if (read.is === 'full') return read.parts;
  if (read.is === 'maybe' || !onFile.city || !onFile.state) return null;
  if (read.is === 'cityless' && (!fits(read, onFile) || (read.zip && !onFile.zip))) return null;
  return { address: read.address, city: onFile.city, state: onFile.state, zip: onFile.zip };
}

/**
 * For a form that has its own city, state and ZIP boxes: a full address typed in the address line is spread over the boxes
 * that are still empty. Otherwise the parts as typed, or what to tell the organizer.
 */
export function settleAddress(typed: AddressParts): AddressParts | { problem: string } {
  if (!typed.address.trim()) return typed;
  const read = readLine(typed.address, typed);
  if (read.is === 'full') {
    const { address, city, state, zip } = read.parts;
    const differs = (box: string, found: string) => !!box && !!found && box !== found;
    if (differs(norm(typed.city), norm(city)) || differs(stateCode(typed.state), state) || differs(zip5(typed.zip), zip5(zip))) {
      return { problem: ADDRESS_MISMATCH };
    }
    return { address, city: typed.city.trim() || city, state: typed.state.trim() || state, zip: typed.zip.trim() || zip };
  }
  if (!typed.city.trim() || !typed.state.trim()) return { problem: CITY_NEEDED };
  if (read.is === 'maybe') return typed;
  if (read.is === 'street') return { ...typed, address: read.address }; // without the city and ZIP that are in the boxes
  return fits(read, typed) ? { ...typed, address: read.address, zip: typed.zip.trim() || read.zip } : { problem: ADDRESS_MISMATCH };
}

const addressKey = (parts: AddressParts) => {
  const settled = settleAddress(parts);
  const { address, city, state, zip } = 'problem' in settled ? parts : settled;
  return [address, city, stateCode(state), zip].map(norm).join('|');
};

/** Whether two addresses are the same place, however they are spread over the boxes. */
export const sameAddress = (a: AddressParts, b: AddressParts) => addressKey(a) === addressKey(b);

/** The one rule for pins: `found`'s position if it was found for exactly this address, else null. */
export function pinFor(now: AddressParts, found: (AddressParts & { lat?: number | null; lng?: number | null }) | null | undefined): Pin | null {
  if (!found || typeof found.lat !== 'number' || typeof found.lng !== 'number' || (!found.lat && !found.lng)) return null;
  return sameAddress(now, found) ? { lat: found.lat, lng: found.lng } : null;
}

/** The known address that the field shows: it holds only the street of a pick, or of what is on file. */
export const knownAddress = (line: string, known: Array<PlacedAddress | null>) =>
  known.find((k) => k && norm(k.address) === norm(line)) ?? null;

/** "123 Main St, Grand Rapids, MI 49503" */
export const addressLine = ({ address, city, state, zip }: AddressParts) =>
  [address, city, `${state} ${zip}`.trim()].filter(Boolean).join(', ');

/**
 * The typed line with its position, or what to tell the organizer. `known` are the addresses whose position is already known,
 * the one the field shows first: the picked suggestion, then the one on file. `get` is api.get.
 */
export async function locateTypedAddress(
  line: string,
  onFile: CityStateZip,
  known: Array<PlacedAddress | null>,
  get: (url: string, config: { params: AddressParts }) => Promise<{ data: any }>
): Promise<PlacedAddress | { problem: string }> {
  const same = knownAddress(line, known);
  if (same) return { address: same.address, city: same.city, state: same.state, zip: same.zip, lat: same.lat, lng: same.lng };
  const parts = splitTypedAddress(line, onFile);
  if (!parts) return { problem: TYPED_ADDRESS_HINT };
  for (const k of known) {
    const pin = pinFor(parts, k);
    if (pin) return { ...parts, ...pin };
  }
  try {
    const { data } = await get('/geocode', { params: parts });
    if (typeof data?.lat === 'number' && typeof data?.lng === 'number') return { ...parts, lat: data.lat, lng: data.lng };
    return { problem: TYPED_ADDRESS_HINT };
  } catch (err: any) {
    if (err?.response?.status === 404) return { problem: `We couldn't find that address. ${TYPED_ADDRESS_HINT}` };
    return { problem: 'Address lookup is busy right now. Please try again in a few minutes.' };
  }
}
