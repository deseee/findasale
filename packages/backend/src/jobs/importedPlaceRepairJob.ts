/**
 * Imported sales whose town isn't one: address pieces in its name ("Suite 101 Carlsbad"), the state of the city the importer
 * searched around ("Fort Myers, TX"), or a town abroad with a state code like ours ("Perth, WA"). New imports are checked as
 * they come in (services/scraper/importedPlace.ts), but only against the towns we already know. This asks the map service
 * about the rest, every night, and with it repairs what was stored before 2026-12-30.
 *
 *  - Only imports nobody has claimed, published or ended.
 *  - A limited number of towns and sales per run. Running it again changes nothing that is right.
 *  - Every change is written to SaleAuditLog in the same transaction, with the old values in `source`, see RepairNote.
 *  - A sale abroad is taken off the way scripts/cleanup-non-us-ca-sales.py does it, and that script's --revert undoes it.
 *  - A town that nothing could settle is left as it is, noted, and asked about again after a month.
 *  - A ZIP code in the sale's own state keeps it there, and keeps it from being taken off on its name alone.
 *  - A sale somebody has put back (the --revert above, or by hand) is left alone from then on.
 *  - Sales of ALTERED_DATE_SOURCES (GarageSaleFinder) are only counted, never changed or taken off: what such a listing says of
 *    its place can be as wrong as its dates, and what becomes of them is the owner's decision (2026-12-30).
 */
import cron from 'node-cron';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { NON_US_CA_MARKER } from '../lib/foreignListings';
import { cronGuard } from '../utils/cronGuard';
import { canonicalCitySlug } from '../utils/citySlug';
import { tidyCity } from '../utils/tidyCity';
import { ALTERED_DATE_SOURCES } from '../utils/saleTimeZone';
import { hasOwnListing } from '../services/cityCentreService';
import { geocodeCityStateWithStatus, townAbroad, townsNamed, CHECKED_PLACE_SOURCE, checkedPlaceWhere, isCheckedPlace } from '../services/geocodingService';
import { triggerRevalidation } from '../services/revalidationService';
import { milesBetween, onlyStateWith, placeOfListing, savedTowns, stateOfZip, zipStateOfListing, type Towns } from '../services/scraper/importedPlace';
import { nonUsCaReason } from '../services/scraper/countryGuard';

/** One lookup for a real town and up to five for the others, 15 s apart, behind visitors and in turn with the other jobs: 1 to 3 hours. */
const MAX_PLACES_PER_RUN = 200;
const MAX_SALES_PER_PLACE = 200;
const ASK_AGAIN_DAYS = 30;
/** Further than this from its new town, a pin was put on the map for the wrong one. The geocoding job sets it again. */
const PIN_MILES = 60;

export const PLACE_CORRECTED = 'PLACE_CORRECTED';
export const PLACE_HIDDEN = 'PLACE_HIDDEN';
export const PLACE_UNRESOLVED = 'PLACE_UNRESOLVED';

const NOTE = 'importedPlaceRepair|';
/** SaleAuditLog.source: NOTE and then this as JSON. */
interface RepairNote {
  fromSlug: string | null;
  toSlug?: string | null;
  city: string;
  state: string;
  lat?: number | null;
  lng?: number | null;
  organizerAddress?: string;
  why?: string;
}
const note = (n: RepairNote) => NOTE + JSON.stringify(n);

const SALE = {
  id: true, title: true, status: true, city: true, state: true, zip: true, address: true, lat: true, lng: true, sourceName: true,
  cancellationReason: true, scrapedMetadata: true, organizerId: true, organizer: { select: { address: true } },
} satisfies Prisma.SaleSelect;
type Row = Prisma.SaleGetPayload<{ select: typeof SALE }>;

const importedFrom = (sourceName: Prisma.StringNullableFilter) =>
  ({
    status: { in: ['PUBLISHED', 'ENDED'] },
    deletedAt: null,
    sourceName,
    organizer: { isClaimed: false },
  }) satisfies Prisma.SaleWhereInput;
/** The sales this job may change. Every read and every write below goes through it. A source that is null is in neither list. */
const importedWhere = importedFrom({ notIn: [...ALTERED_DATE_SOURCES] });

/** Sales this job changed whose town and state are again what they were before: somebody undid it, and that stands. */
async function putBackSales(): Promise<string[]> {
  const rows = await prisma.saleAuditLog.findMany({
    where: { action: { in: [PLACE_CORRECTED, PLACE_HIDDEN] }, source: { startsWith: NOTE } },
    select: { saleId: true, source: true },
  });
  if (rows.length === 0) return [];
  const now = await prisma.sale.findMany({
    where: { ...importedWhere, id: { in: rows.map((r) => r.saleId) } },
    select: { id: true, city: true, state: true },
  });
  const current = new Map(now.map((s) => [s.id, s]));
  const back = rows.filter((row) => {
    const sale = current.get(row.saleId);
    if (!sale) return false;
    const before = JSON.parse(row.source!.slice(NOTE.length)) as RepairNote;
    return sale.city === before.city && sale.state === before.state;
  });
  return [...new Set(back.map((r) => r.saleId))];
}

/** The map service couldn't be asked: stop, and go on tomorrow. */
class NoAnswer extends Error {}

/** The towns we know, and behind them the map service. What it finds is saved for the city pages. */
export function askedTowns(): Towns {
  const found = new Map<string, Promise<Awaited<ReturnType<Towns['find']>>>>();
  const find = async (city: string, state: string) => {
    const saved = await savedTowns.find(city, state);
    if (saved) return saved;
    const slug = canonicalCitySlug(city, state);
    if (!slug) return null;
    const { result, status } = await geocodeCityStateWithStatus(city, state, 'job');
    if (status === 'error') throw new NoAnswer();
    if (!result) return null;
    const spot = { lat: result.lat, lng: result.lng, source: CHECKED_PLACE_SOURCE };
    await prisma.cityCoordinate.upsert({ where: { slug }, create: { slug, city, state, ...spot }, update: { ...spot, geocodedAt: new Date() } });
    return { state, lat: result.lat, lng: result.lng };
  };
  return {
    complete: true,
    find(city, state) {
      const key = `${city}|${state}`.toLowerCase();
      if (!found.has(key)) found.set(key, find(city, state));
      return found.get(key)!;
    },
    async named(city) {
      const towns = await townsNamed(city);
      if (!towns) throw new NoAnswer();
      return towns;
    },
  };
}

interface Place {
  city: string;
  state: string;
  slug: string | null;
  /** For a real town: only its sales with these ZIP codes are looked at, which are in another state. */
  zips?: string[];
  /** How many sales that is. */
  sales: number;
}

/**
 * The towns on imported sales that carry a piece of an address, that have a ZIP code of another state, or that aren't on file
 * as a real town, in this order; the ones we have no coordinates for at all before the rest, and those with the latest sales first.
 */
async function suspectPlaces(where: Prisma.SaleWhereInput = importedWhere): Promise<Place[]> {
  const rows = await prisma.sale.groupBy({ by: ['city', 'state', 'zip'], where, _max: { endDate: true }, _count: { _all: true } });
  const onFile = new Map((await prisma.cityCoordinate.findMany({ select: { slug: true, source: true, geocodedAt: true } })).map((r) => [r.slug, r]));
  const settled = await prisma.saleAuditLog.findMany({
    where: { action: PLACE_UNRESOLVED, createdAt: { gt: new Date(Date.now() - ASK_AGAIN_DAYS * 86_400_000) } },
    select: { source: true },
  });
  const asked = new Set(settled.map((r) => r.source));

  const places = new Map<string, Place & { rank: number; until: number; zips: string[]; zipSales: number }>();
  for (const { city, state, zip, _max, _count } of rows) {
    if (!city.trim() || !state.trim()) continue;
    const key = JSON.stringify([city, state]);
    let place = places.get(key);
    if (!place) {
      const slug = canonicalCitySlug(city, state);
      const saved = slug ? onFile.get(slug) : undefined;
      const rank = tidyCity(city, state).city !== city.trim().replace(/\s+/g, ' ') ? 0 : !saved ? 2 : !isCheckedPlace(saved) ? 3 : REAL_TOWN;
      places.set(key, (place = { city, state, slug, rank, until: 0, zips: [], sales: 0, zipSales: 0 }));
    }
    place.until = Math.max(place.until, _max.endDate?.getTime() ?? 0);
    place.sales += _count._all;
    const zipState = stateOfZip(zip);
    if (zipState && place.slug && !place.slug.endsWith(`-${zipState.toLowerCase()}`)) {
      place.zips.push(zip);
      place.zipSales += _count._all;
    }
  }
  return [...places.values()]
    .map(({ zips, zipSales, ...p }) => (p.rank === REAL_TOWN && zips.length > 0 ? { ...p, rank: 1, zips: zips.sort(), sales: zipSales } : p))
    .filter((p) => p.rank < REAL_TOWN && !asked.has(unresolvedNote(p)))
    .sort((a, b) => a.rank - b.rank || b.until - a.until);
}
const REAL_TOWN = 4;

/** The same place gives the same text, so that it is found again. */
const unresolvedNote = (p: Place) => note({ fromSlug: p.slug, city: p.city, state: p.state, ...(p.zips ? { why: `ZIP ${p.zips.join(',')}` } : {}) });

const listingOf = (sale: Row) => ({ ...sale, zip: sale.zip || null });

async function hide(sale: Row, place: Place, why: string): Promise<boolean> {
  const previous = { status: sale.status, deletedAt: null, reason: sale.cancellationReason };
  return write(sale, { status: 'CANCELLED', deletedAt: new Date(), cancellationReason: NON_US_CA_MARKER + JSON.stringify(previous) }, PLACE_HIDDEN, {
    fromSlug: place.slug, city: sale.city, state: sale.state, why,
  });
}

/** Changes the sale and writes the old values down, both or neither. False when it was claimed or changed meanwhile. */
function write(sale: Row, data: Prisma.SaleUpdateManyMutationInput, action: string, old: RepairNote, organizerAddress?: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.sale.updateMany({ where: { ...importedWhere, id: sale.id, city: sale.city, state: sale.state }, data });
    if (count === 0) return false;
    if (organizerAddress) {
      await tx.organizer.updateMany({ where: { id: sale.organizerId, isClaimed: false, address: old.organizerAddress }, data: { address: organizerAddress } });
    }
    await tx.saleAuditLog.create({ data: { saleId: sale.id, organizerId: sale.organizerId, title: sale.title, status: sale.status, action, source: note(old) } });
    return true;
  });
}

export interface PlaceRepairResult {
  suspects: number;
  corrected: number;
  hidden: number;
  unresolved: number;
  /** Sales of ALTERED_DATE_SOURCES in a town that would have been looked at. */
  skipped: number;
}

export async function runImportedPlaceRepair(maxPlaces: number = MAX_PLACES_PER_RUN, towns: Towns = askedTowns()): Promise<PlaceRepairResult> {
  const putBack = await putBackSales();
  const where = { ...importedWhere, id: { notIn: putBack } } satisfies Prisma.SaleWhereInput;
  const suspects = await suspectPlaces(where);
  const result: PlaceRepairResult = { suspects: suspects.length, corrected: 0, hidden: 0, unresolved: 0, skipped: 0 };
  result.skipped = (await suspectPlaces(importedFrom({ in: [...ALTERED_DATE_SOURCES] }))).reduce((sum, p) => sum + p.sales, 0);
  const pages = new Set<string>();

  try {
    for (const place of suspects.slice(0, maxPlaces)) await repairPlace(place, towns, result, pages, where);
  } catch (err) {
    if (!(err instanceof NoAnswer)) throw err;
    console.warn('[importedPlaceRepair] the map service is not answering; the rest waits for the next run');
  }
  if (pages.size > 0) await triggerRevalidation([...pages]);
  console.log(
    `[importedPlaceRepair] ${result.suspects} town name(s) to look at; sales corrected: ${result.corrected}, taken off as abroad: ${result.hidden}, towns left as they are: ${result.unresolved}; ` +
      `${result.skipped} sale(s) of ${ALTERED_DATE_SOURCES.join(', ')} in such towns skipped`
  );
  return result;
}

async function repairPlace(place: Place, towns: Towns, result: PlaceRepairResult, pages: Set<string>, where: Prisma.SaleWhereInput): Promise<void> {
  const sales = await prisma.sale.findMany({
    where: { ...where, city: place.city, state: place.state, ...(place.zips ? { zip: { in: place.zips } } : {}) },
    select: SALE,
    orderBy: [{ endDate: 'desc' }, { id: 'asc' }],
    take: MAX_SALES_PER_PLACE,
  });
  const { corrected, hidden } = result;
  let open: Row | null = null;
  let abroad: Awaited<ReturnType<typeof townAbroad>> | false = false; // false: not asked yet
  let only: Awaited<ReturnType<typeof onlyStateWith>> | undefined;

  for (const sale of sales) {
    const listing = listingOf(sale);
    const meta = sale.scrapedMetadata as Record<string, any> | null;
    const outside = nonUsCaReason({ ...listing, placeText: meta?.rawPlaceText ?? meta?.rawPlaceAddress ?? meta?.rejectedPageLocation });
    let to = outside ? null : await placeOfListing(listing, towns);
    let why = outside;

    if (to && !to.known && zipStateOfListing(listing) !== to.state) {
      // Nothing in the listing says where it is. The name alone may: a town abroad, or a name only one state has.
      if (abroad === false) abroad = await townAbroad(to.city, to.state);
      if (abroad === null) throw new NoAnswer();
      const inUs = listing.lat != null && listing.lng != null; // the guard let these coordinates through
      if (abroad && !inUs && !stateOfZip(listing.zip)) {
        why = `the only ${to.city} is ${abroad.displayName}`;
        to = null;
      } else {
        if (only === undefined) only = await onlyStateWith(to.city, to.state, towns);
        if (only && !inUs) to = { city: to.city, state: only.state, known: true, dropPin: false };
      }
    }

    if (!to) {
      if (!(await hide(sale, place, why!))) continue;
      result.hidden++;
      if (sale.status === 'PUBLISHED') pages.add(`/sales/${sale.id}`);
    } else if (to.city !== sale.city || to.state !== sale.state) {
      if (!(await move(sale, place, to, towns, pages))) continue;
      result.corrected++;
    } else {
      if (!to.known || place.zips) open ??= sale;
      continue;
    }
    if (place.slug) pages.add(`/city/${place.slug}`);
  }

  if (open) {
    result.unresolved++;
    await prisma.saleAuditLog.create({
      data: { saleId: open.id, organizerId: open.organizerId, title: open.title, status: open.status, action: PLACE_UNRESOLVED, source: unresolvedNote(place) },
    });
    console.warn(`[importedPlaceRepair] left as it is: "${place.city}, ${place.state}" ${place.zips ? ` with ZIP code ${place.zips.join(', ')}` : ': no such town, and nothing says where it is'}`);
  } else if (place.slug && result.corrected + result.hidden > corrected + hidden && !(await hasOwnListing(place.slug, place.state))) {
    // The old name has no sale left: without its saved centre the page answers 404, or forwards (services/movedCity.ts).
    await prisma.cityCoordinate.deleteMany({ where: { slug: place.slug, NOT: checkedPlaceWhere } });
  }
}

async function move(sale: Row, place: Place, to: { city: string; state: string; dropPin: boolean }, towns: Towns, pages: Set<string>): Promise<boolean> {
  const toSlug = canonicalCitySlug(to.city, to.state);
  const town = await towns.find(to.city, to.state);
  const pin = sale.lat != null && sale.lng != null ? { lat: sale.lat, lng: sale.lng } : null;
  const wrongPin = to.dropPin || (!!pin && !!town && milesBetween(pin, town) > PIN_MILES);
  const address = sale.organizer.address === `${sale.city}, ${sale.state}` ? `${to.city}, ${to.state}` : undefined;
  const done = await write(
    sale,
    { city: to.city, state: to.state, ...(wrongPin ? { lat: null, lng: null } : {}) },
    PLACE_CORRECTED,
    {
      fromSlug: place.slug, toSlug, city: sale.city, state: sale.state,
      ...(wrongPin ? { lat: sale.lat, lng: sale.lng } : {}),
      ...(address ? { organizerAddress: sale.organizer.address ?? undefined } : {}),
    },
    address
  );
  if (!done) return false;
  console.log(`[importedPlaceRepair] ${sale.id}: "${sale.city}, ${sale.state}" -> "${to.city}, ${to.state}" (${sale.sourceName})${wrongPin ? ', pin reset' : ''}`);
  if (sale.status === 'PUBLISHED') pages.add(`/sales/${sale.id}`);
  if (toSlug) pages.add(`/city/${toSlug}`);
  return true;
}

/** Old city addresses whose sales were corrected, and where they are now. */
export async function correctedCitySlugs(): Promise<Map<string, string>> {
  const rows = await prisma.saleAuditLog.findMany({ where: { action: PLACE_CORRECTED }, orderBy: { createdAt: 'asc' }, distinct: ['source'], select: { source: true } });
  const moved = new Map<string, string>();
  for (const { source } of rows) {
    if (!source?.startsWith(NOTE)) continue;
    const { fromSlug, toSlug } = JSON.parse(source.slice(NOTE.length)) as RepairNote;
    if (fromSlug && toSlug && fromSlug !== toSlug) moved.set(fromSlug, toSlug);
  }
  return moved;
}

/** After the night's imports (midnight and 03:00 UTC, hours long). */
export function scheduleImportedPlaceRepairCron(): void {
  cron.schedule('45 9 * * *', cronGuard({ jobName: 'importedPlaceRepair' }, async () => void (await runImportedPlaceRepair())));
  console.log('[importedPlaceRepair] Scheduled — runs daily at 09:45 UTC');
}
