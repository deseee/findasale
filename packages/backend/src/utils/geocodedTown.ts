/**
 * The town in a geocoder's answer: the one rule for every place that turns an OpenStreetMap address into a city.
 * packages/frontend/lib/geocodedTown.ts is the same file (the two packages can't import from each other), and a test
 * compares them.
 *
 * In much of the US a street in the village of Paw Paw comes back with only "Paw Paw Township". Nobody writes that on an
 * envelope, and it would become the sale's address and its city page. Elsewhere the township is the place: mail to Clinton
 * Township, MI and Cranberry Township, PA is addressed that way. So a township's name is shortened only on evidence:
 *  1. a city, town or village that isn't a township goes first;
 *  2. what was typed decides: "…, Paw Paw, MI" is Paw Paw, "…, Paw Paw Township, MI" stays the township;
 *  3. else `postalTown` does, the name that other addresses with this ZIP code carry (services/postalTown.ts);
 *  4. else the township keeps its full name.
 */
export interface GeocodedAddress {
  city?: string;
  town?: string;
  village?: string;
  municipality?: string;
  hamlet?: string;
  road?: string;
  state?: string;
  postcode?: string;
}

/** "Paw Paw" for "Paw Paw Township", "Township of Paw Paw" and "Charter Township of Paw Paw"; null for any other name. */
export function townshipName(place: string | undefined): string | null {
  const [, before, after] = /^(.+?)\s+(?:charter\s+)?(?:township|twp\.?)$|^(?:charter\s+)?township\s+of\s+(.+)$/i.exec((place ?? '').trim()) ?? [];
  return before ?? after ?? null;
}

const SHORT: Record<string, string> = { saint: 'st', fort: 'ft', mount: 'mt', twp: 'township' };
/** Lower case, one space between words, commas kept as words of their own: "St. Clair, MI" is "st clair , mi". */
const plain = (text: string) =>
  text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f'\u2019.]/g, '').replace(/,/g, ' , ').replace(/[^a-z0-9,]+/g, ' ')
    .split(' ').filter(Boolean).map((w) => SHORT[w] ?? w).join(' ');

/** What was typed, without the state, ZIP code and country at its end. */
function withoutState(typed: string, state: string | undefined): string {
  let text = plain(typed).replace(/(?: ,)* (?:usa|us|united states)$/, '').replace(/(?: ,)* \d{5}(?: \d{4})?$/, '').replace(/(?: ,)+$/, '');
  const name = plain(state ?? '');
  const last = text.split(' ').pop() ?? '';
  if (name && text.endsWith(` ${name}`)) text = text.slice(0, -name.length);
  else if (last.length === 2 || (last.length > 2 && name.startsWith(last))) text = text.slice(0, -last.length);
  return text.replace(/[ ,]+$/, '');
}

const DIRECTION = /^(?:north|south|east|west|northeast|northwest|southeast|southwest)$/;

/** Whether what was typed ends with this place. "100 Clinton" is the start of Clinton Street, not a street in Clinton. */
function endsWithPlace(typed: string, place: string, { road, state }: GeocodedAddress): boolean {
  const name = plain(place);
  return [withoutState(typed, state), plain(typed)].some((text) => {
    if (text === name) return true;
    if (!text.endsWith(` ${name}`)) return false;
    const before = text.slice(0, -name.length - 1);
    if (before.endsWith(',')) return true;
    const words = plain(road ?? '').split(' ').filter((w) => w && !DIRECTION.test(w));
    const street = words.length > 1 ? words.slice(0, -1) : words; // "Avenue" may be typed as "Ave"
    return street.length > 0 && street.every((w) => before.split(' ').includes(w));
  });
}

const realTown = ({ city, town, village }: GeocodedAddress) => [city, town, village].find((n) => n && !townshipName(n));
const township = ({ city, town, village, municipality }: GeocodedAddress) => [city, town, village, municipality].find((n) => townshipName(n));

/** Rule 1 and 2, or null when they don't settle it. */
function settledTown(address: GeocodedAddress, typed: string): string | null {
  const real = realTown(address);
  if (real) return real;
  const full = township(address);
  if (!full) return address.municipality || address.hamlet || '';
  const name = townshipName(full)!;
  if ([`${name} township`, `township of ${name}`].some((n) => endsWithPlace(typed, n, address))) return full;
  return [name, address.hamlet].find((n) => n && endsWithPlace(typed, n, address)) ?? null;
}

/** The town of an answer. `typed` is what was searched for, `postalTown` what the mail calls it, if known. */
export const geocodedTown = (address: GeocodedAddress, typed = '', postalTown?: string | null): string =>
  settledTown(address, typed) ?? (postalTown || township(address)!);

/**
 * When only the postal name can tell: the township, its short name, and the last part that was typed after a comma ("Mattawan"
 * in "5 Main St, Mattawan, MI", which lies in Antwerp Township). Null when the answer settles it.
 */
export function openQuestion(address: GeocodedAddress, typed: string): { township: string; name: string; typedTown: string } | null {
  if (settledTown(address, typed) !== null) return null;
  const full = township(address)!;
  const parts = withoutState(typed, address.state).split(' , ');
  const last = parts.length > 1 ? parts[parts.length - 1] : '';
  return { township: full, name: townshipName(full)!, typedTown: /\d/.test(last) ? '' : last };
}
