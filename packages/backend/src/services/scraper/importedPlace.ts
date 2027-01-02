/**
 * Where an imported listing really is. Importers send a town and a state that can hold pieces of an address ("Suite 101
 * Carlsbad") or the state of the city they were searching around ("Fort Myers, TX", "Upper Marlboro, DC").
 *
 * placeOfListing() decides from the listing's own ZIP code, address, title and coordinates, and never on a guess: another
 * state is only taken when it has a town of that name. The towns come from outside, so the import asks the saved ones
 * (savedTowns) and jobs/importedPlaceRepairJob.ts can ask the map service as well.
 */
import { prisma } from '../../lib/prisma';
import { canonicalCitySlug } from '../../utils/citySlug';
import { tidyCity } from '../../utils/tidyCity';
import { checkedPlaceWhere, isCheckedPlace } from '../geocodingService';
import { deriveCityStateFromDisplay, extractStatesFromTitle, US_STATE_CODES, CA_PROVINCE_CODES } from './sources/facebook-address';

export interface TownSpot {
  state: string;
  lat: number;
  lng: number;
  /** A city or town, not a hamlet or a part of a city. Only named() of the map service says so. */
  isCity?: boolean;
}

export interface Towns {
  /** True when a town that isn't found doesn't exist. False when it may only be one we haven't met yet. */
  complete: boolean;
  /** The town of this name in this state, or null when there is none (or none we know of). */
  find(city: string, state: string): Promise<TownSpot | null>;
  /** Every town of this name, in any state. */
  named(city: string): Promise<TownSpot[]>;
}

export interface ListingPlace {
  city: string;
  state: string;
  zip?: string | null;
  address?: string | null;
  title?: string | null;
  lat?: number | null;
  lng?: number | null;
}

export interface PlaceDecision {
  city: string;
  state: string;
  /** Whether a town of this name in this state is known. */
  known: boolean;
  /** Set when the coordinates that came along belong to the wrong place. */
  dropPin: boolean;
}

/** First ZIP3 to last ZIP3, and the state they are in. Military mail and the shared oddities are left out. */
const ZIP3: ReadonlyArray<readonly [number, number, string]> = (
  '5-5 NY,6-7 PR,8-8 VI,9-9 PR,10-27 MA,28-29 RI,30-38 NH,39-49 ME,50-54 VT,55-55 MA,56-59 VT,60-69 CT,70-89 NJ,100-149 NY,150-196 PA,197-199 DE,' +
  '200-200 DC,201-201 VA,202-205 DC,206-219 MD,220-246 VA,247-268 WV,270-289 NC,290-299 SC,300-319 GA,320-339 FL,341-349 FL,350-369 AL,370-385 TN,386-397 MS,' +
  '398-399 GA,400-427 KY,430-459 OH,460-479 IN,480-499 MI,500-528 IA,530-549 WI,550-567 MN,570-577 SD,580-588 ND,590-599 MT,600-629 IL,630-658 MO,660-679 KS,' +
  '680-693 NE,700-714 LA,716-729 AR,730-732 OK,733-733 TX,734-749 OK,750-799 TX,800-816 CO,820-831 WY,832-838 ID,840-847 UT,850-865 AZ,870-884 NM,885-885 TX,' +
  '889-898 NV,900-961 CA,967-968 HI,969-969 GU,970-979 OR,980-994 WA,995-999 AK'
).split(',').map((row) => {
  const [range, state] = row.split(' ');
  const [from, to] = range.split('-').map(Number);
  return [from, to, state] as const;
});

/** The state a US ZIP code is in, or null when it isn't one. */
export function stateOfZip(zip: string | null | undefined): string | null {
  const zip3 = /^\s*(\d{3})\d{2}(?:-\d{4})?\s*$/.exec(zip ?? '')?.[1];
  if (!zip3) return null;
  return ZIP3.find(([from, to]) => Number(zip3) >= from && Number(zip3) <= to)?.[2] ?? null;
}

/** What a wrong state may have come from: importers search around a city and take its state for the towns across the line. */
const NEIGHBOURS: Record<string, string> = {
  AL: 'FL GA MS TN', AZ: 'CA CO NM NV UT', AR: 'LA MO MS OK TN TX', CA: 'AZ NV OR', CO: 'AZ KS NE NM OK UT WY', CT: 'MA NY RI', DE: 'MD NJ PA', DC: 'MD VA',
  FL: 'AL GA', GA: 'AL FL NC SC TN', ID: 'MT NV OR UT WA WY', IL: 'IA IN KY MO WI', IN: 'IL KY MI OH', IA: 'IL MN MO NE SD WI', KS: 'CO MO NE OK',
  KY: 'IL IN MO OH TN VA WV', LA: 'AR MS TX', ME: 'NH', MD: 'DC DE PA VA WV', MA: 'CT NH NY RI VT', MI: 'IN OH WI', MN: 'IA ND SD WI', MS: 'AL AR LA TN',
  MO: 'AR IA IL KS KY NE OK TN', MT: 'ID ND SD WY', NE: 'CO IA KS MO SD WY', NV: 'AZ CA ID OR UT', NH: 'MA ME VT', NJ: 'DE NY PA', NM: 'AZ CO OK TX UT',
  NY: 'CT MA NJ PA VT', NC: 'GA SC TN VA', ND: 'MN MT SD', OH: 'IN KY MI PA WV', OK: 'AR CO KS MO NM TX', OR: 'CA ID NV WA', PA: 'DE MD NJ NY OH WV',
  RI: 'CT MA', SC: 'GA NC', SD: 'IA MN MT ND NE WY', TN: 'AL AR GA KY MO MS NC VA', TX: 'AR LA NM OK', UT: 'AZ CO ID NM NV WY', VT: 'MA NH NY',
  VA: 'DC KY MD NC TN WV', WA: 'ID OR', WV: 'KY MD OH PA VA', WI: 'IA IL MI MN', WY: 'CO ID MT NE SD UT',
};

const NEAR_MILES = 40; // a listing this close to a town's centre can be in it
const FAR_MILES = 100; // and this far from it can't

export function milesBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 3959 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The state of the listing's ZIP code, from its own field or else from the end of its address. */
export function zipStateOfListing(listing: Pick<ListingPlace, 'zip' | 'address'>): string | null {
  return stateOfZip(listing.zip) ?? stateOfZip(/\b\d{5}(?:-\d{4})?(?=\D*$)/.exec(listing.address ?? '')?.[0]);
}

const isRegion = (state: string) => US_STATE_CODES.has(state) || CA_PROVINCE_CODES.has(state);

export async function placeOfListing(listing: ListingPlace, towns: Towns): Promise<PlaceDecision> {
  const state = listing.state.trim();
  const tidied = tidyCity(listing.city, state);
  let { city } = tidied;
  let town = await towns.find(city, state);
  if (!town && tidied.maybe && towns.complete) {
    const shorter = await towns.find(tidied.maybe, state);
    if (shorter) [city, town] = [tidied.maybe, shorter];
  }

  const { lat, lng } = listing;
  const pin = typeof lat === 'number' && typeof lng === 'number' && !(lat === 0 && lng === 0) ? { lat, lng } : null;
  const here = { city, state, known: !!town, dropPin: false };
  const isFar = !!pin && !!town && milesBetween(pin, town) > FAR_MILES;
  const inAddress = deriveCityStateFromDisplay(listing.address ?? '')?.state;
  const zipState = zipStateOfListing(listing);
  // The listing's own ZIP code is in this state: neither a pin nor a name takes it out of it.
  if (zipState === state) return here;
  const agreeing = zipState && inAddress === zipState ? zipState : null;
  // A known town that nothing speaks against stays where it is.
  if (town && !isFar && (!agreeing || agreeing === state)) return here;

  const moved = (to: TownSpot, dropPin: boolean): PlaceDecision => ({ city, state: to.state, known: true, dropPin });
  const inTitle = towns.complete ? extractStatesFromTitle(listing.title) : [];
  const evidence = new Set([agreeing, zipState, inAddress, ...inTitle].filter((s): s is string => !!s && s !== state && isRegion(s)));
  for (const other of evidence) {
    const there = await towns.find(city, other);
    if (!there) continue;
    const near = !pin || milesBetween(pin, there) <= NEAR_MILES;
    // Without the coordinates' support only a ZIP code counts, and only for a town its own state doesn't have.
    if (near ? !town || isFar || other === agreeing : !town && other === zipState) return moved(there, !near);
  }

  // The coordinates alone, when the town isn't in this state, or is a day's drive from them.
  if (pin && (isFar || (!town && towns.complete))) {
    const near = (await towns.named(city))
      .filter((t) => t.state !== state && milesBetween(pin, t) <= NEAR_MILES)
      .sort((a, b) => milesBetween(pin, a) - milesBetween(pin, b))[0];
    if (near) return moved(near, false);
  }
  return here;
}

/**
 * With nothing to go by but the name, for a town its state doesn't have: the only one of that name across the line, or the
 * only one there is when it is a city. "Fredericksburg, DC" can only be the one in Virginia, and "Fort Myers" is in Florida.
 * A hamlet far away is no reason to move a sale: its own small place may just not be on the map.
 */
export async function onlyStateWith(city: string, state: string, towns: Towns): Promise<TownSpot | null> {
  const others = (await towns.named(city)).filter((t) => t.state !== state);
  const inOneState = (among: TownSpot[]) => (new Set(among.map((t) => t.state)).size === 1 ? among[0] : null);
  const across = (NEIGHBOURS[state] ?? '').split(' ');
  const far = inOneState(others);
  return inOneState(others.filter((t) => across.includes(t.state))) ?? (far && others.some((t) => t.isCity) ? far : null);
}

const REGIONS = [...US_STATE_CODES, ...CA_PROVINCE_CODES];

/** The towns that a city page was looked up for and found: CityCoordinate rows checked to be a place of that name. */
export const savedTowns: Towns = {
  complete: false,
  async find(city, state) {
    const slug = canonicalCitySlug(city, state);
    if (!slug) return null;
    const row = await prisma.cityCoordinate.findUnique({ where: { slug } });
    return row && isCheckedPlace(row) ? { state: row.state, lat: row.lat, lng: row.lng } : null;
  },
  async named(city) {
    const slugs = REGIONS.map((state) => canonicalCitySlug(city, state)).filter((s): s is string => !!s);
    return prisma.cityCoordinate.findMany({ where: { slug: { in: slugs }, ...checkedPlaceWhere }, select: { state: true, lat: true, lng: true } });
  },
};
