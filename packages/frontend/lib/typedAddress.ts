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
const CODE_OF = new Map(Object.entries(REGIONS).flatMap(([code, name]) => [[code.toLowerCase(), code], [name.toLowerCase(), code]]));

const COUNTRY = '(?:USA|U\\.S\\.A\\.?|US|U\\.S\\.?|United States(?: of America)?|Canada)\\.?';
const ZIP = '\\d{5}(?:-\\d{4})?|[A-Za-z]\\d[A-Za-z] ?\\d[A-Za-z]\\d';
/** "…, MI 49503 USA" at the end of a line: what is before it, the separator, the state, the ZIP. */
const REGION_END = new RegExp(`^(.+?)(\\s*,\\s*|\\s+)(${Array.from(CODE_OF.keys()).join('|')})\\.?(?:[\\s,]*(${ZIP}))?(?:[\\s,]+${COUNTRY})?$`, 'i');
const UNIT_WORDS = 'apt|apartment|unit|suite|ste|bldg|building|fl|floor|lot|room|rm|space|spc|stall|booth|hall|gate|level|rear|upper|lower|front|back|basement|garage|north|south|east|west';
/** "Suite B", "East Entrance", "2nd floor": part of the street, never a city. "East Lansing" is a city. */
const UNIT = new RegExp(`\\d|^#|^(?:${UNIT_WORDS})(?:\\s+(?:[a-z]|entrance|level|floor|unit|side|end|wing|door|lot|building|half|parking))?$`, 'i');
const STREET_WORDS = 'st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|hwy|highway|pkwy|parkway|way|pl|place|ter|terrace|cir|circle|ct|court|trl|trail';
/** More words after the street ("5 Oak St Grand Rapids"), so they may be a city. */
const WORDS_AFTER_STREET = new RegExp(`^\\S+\\s+\\S+\\s(?:.*\\s)?(?:${STREET_WORDS})\\b\\.?,?\\s+(?!(?:[nsew]|[ns][ew]|${STREET_WORDS}|${UNIT_WORDS})\\b)[a-z]`, 'i');
/** States whose short form is also a street ending or a word, so on its own it doesn't show that a line names a state. */
const ALWAYS_WORDS = ['CT', 'LA', 'PR', 'AL'];
const WORDS_UNLESS_CAPITALS = ['CO', 'IN', 'OR', 'ME', 'HI', 'OK', 'DE', 'PA', 'MA', 'ID'];

const norm = (s: string | null | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const stateCode = (s: string) => CODE_OF.get(norm(s).replace(/\.$/, '')) ?? s.trim();
const zip5 = (s: string) => norm(s).split('-')[0].replace(' ', '');

type Line =
  | { is: 'full'; parts: AddressParts }
  | { is: 'street'; address: string }
  | { is: 'maybe' } // the street and something else that may be a city or a place ("123 Main St, Downtown")
  | { is: 'unclear' }; // names a state or ZIP, but where the street ends and the city starts can't be told

/** What a typed line holds. `city` is the city it is expected in, if any: it helps to find where the street ends. */
function readLine(typed: string, city: string): Line {
  const line = typed.trim().replace(/\s+/g, ' ').replace(/[\s,]+$/, '').replace(new RegExp(`\\s*,\\s*${COUNTRY}$`, 'i'), '');
  const end = REGION_END.exec(line);
  if (end) {
    const [, head, separator, region, zip = ''] = end;
    const state = stateCode(region);
    const found = (address: string, foundCity: string): Line => ({ is: 'full', parts: { address, city: foundCity, state, zip } });
    // "5 Elm Ct" is a court and "219 E Michigan" an avenue. "5 Oak St Grand Rapids MI" is neither.
    const maybeStreet = !zip && !separator.includes(',') &&
      (region.length > 2 || ALWAYS_WORDS.includes(state) || (WORDS_UNLESS_CAPITALS.includes(state) && region !== state));
    const parts = head.split(',').map((p) => p.trim()).filter((p, i) => p && !(i > 1 && /\bcounty$/i.test(p)));
    const last = parts[parts.length - 1] ?? '';
    if (parts.length > 1 && !UNIT.test(last) && !maybeStreet) return found(parts.slice(0, -1).join(', '), last);
    if (city && parts.length === 1 && norm(last) === norm(city)) return { is: 'maybe' }; // "Grand Rapids, MI": no street
    const street = [...parts.slice(0, -1), last.slice(0, -norm(city).length || undefined).trim()].join(', ');
    if (city && norm(last).endsWith(` ${norm(city)}`) && /\S\s+\S/.test(street) && !maybeStreet) return found(street, city.trim());
    if (!maybeStreet) return { is: 'unclear' };
  }
  const [street, ...rest] = line.split(',').map((p) => p.trim()).filter(Boolean);
  if (!street) return { is: 'unclear' };
  if (city && rest.length > 0 && norm(rest[rest.length - 1]) === norm(city)) rest.pop();
  const address = [street, ...rest].join(', ');
  const maybeCity = rest.some((p) => !UNIT.test(p)) || WORDS_AFTER_STREET.test(address) || /\s\d{5}(?:-\d{4})?$/.test(address);
  return maybeCity ? { is: 'maybe' } : { is: 'street', address };
}

/**
 * "123 Main St, Grand Rapids, MI 49503" in parts. A picked suggestion leaves only the street in the field, so a line that is
 * just a street ("123 Main St Unit 4") keeps the city, state and ZIP already on file. Null when it isn't clear what the city
 * or state is: another city must never be saved under the one on file.
 */
export function splitTypedAddress(line: string, onFile: Omit<AddressParts, 'address'>): AddressParts | null {
  const read = readLine(line, onFile.city);
  if (read.is === 'full') return read.parts;
  if (read.is !== 'street' || !onFile.city || !onFile.state) return null;
  return { address: read.address, city: onFile.city, state: onFile.state, zip: onFile.zip };
}

/**
 * For a form that has its own city, state and ZIP boxes: a full address typed in the address line is spread over the boxes
 * that are still empty. Otherwise the parts as typed, or what to tell the organizer.
 */
export function settleAddress(typed: AddressParts): AddressParts | { problem: string } {
  if (!typed.address.trim()) return typed;
  const read = readLine(typed.address, typed.city);
  if (read.is === 'full') {
    const { address, city, state, zip } = read.parts;
    const differs = (box: string, found: string) => !!box && !!found && box !== found;
    if (differs(norm(typed.city), norm(city)) || differs(stateCode(typed.state), state) || differs(zip5(typed.zip), zip5(zip))) {
      return { problem: ADDRESS_MISMATCH };
    }
    return { address, city: typed.city.trim() || city, state: typed.state.trim() || state, zip: typed.zip.trim() || zip };
  }
  if (!typed.city.trim() || !typed.state.trim()) return { problem: CITY_NEEDED };
  return read.is === 'unclear' ? { problem: ADDRESS_MISMATCH } : typed;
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
  onFile: Omit<AddressParts, 'address'>,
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
