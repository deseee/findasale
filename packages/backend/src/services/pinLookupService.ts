/**
 * Looks up the position of an address that was saved without one, after the response is sent. A published sale that isn't
 * found, or can't be looked up now, is tried again by jobs/geocodeBacklogJob.ts.
 */
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { isAtCityPin, isTooFarForEntrance } from '../lib/addressPin';
import { geocodeAddress, US_STATE_NAMES } from './geocodingService';
import { citySlugFromCityState, debouncedTriggerSaleAndCityRevalidation } from './revalidationService';

interface SaleToPlace {
  id: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  lat: number | null;
}

/**
 * Published sales that wait for a lookup: without a position, or still at the middle of the city though their street is known
 * by now (isAtCityPin). `where` narrows both.
 */
export async function salesToPlace(where: Prisma.SaleWhereInput = {}): Promise<Prisma.SaleWhereInput> {
  const atCityPin = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Sale"
    WHERE "status" = 'PUBLISHED' AND "deletedAt" IS NULL AND "lat" IS NOT NULL
      AND ("scrapedMetadata" #>> '{cityPin,lat}')::float8 = "lat" AND ("scrapedMetadata" #>> '{cityPin,lng}')::float8 = "lng"`;
  return {
    OR: [{ lat: null }, { id: { in: atCityPin.map((s) => s.id) } }],
    status: 'PUBLISHED',
    deletedAt: null,
    city: { not: '' },
    state: { not: '' },
    ...where,
  };
}

/**
 * Stores the position found for a sale's address, unless the sale got another address or position during the lookup: `sale` is
 * as it was before. An entrance pin that is far from here was set at an address before this one, so it goes.
 */
export async function placeSale(
  sale: { id: string; address: string; city: string; state: string; zip: string; lat: number | null; lng?: number | null },
  { lat, lng }: { lat: number; lng: number }
): Promise<boolean> {
  const { id, address, city, state, zip } = sale;
  const before = sale.lat === null ? { lat: null } : { lat: sale.lat, lng: sale.lng };
  const { count } = await prisma.sale.updateMany({ where: { id, address, city, state, zip, ...before }, data: { lat, lng } });
  if (count === 0) return false;
  await dropFarEntrance(id, { lat, lng });
  return true;
}

export async function dropFarEntrance(id: string, pin: { lat: number; lng: number }): Promise<void> {
  const sale = await prisma.sale.findUnique({ where: { id }, select: { entranceLat: true, entranceLng: true } });
  if (sale?.entranceLat == null || sale.entranceLng == null) return;
  const { entranceLat, entranceLng } = sale;
  if (!isTooFarForEntrance({ lat: entranceLat, lng: entranceLng }, pin)) return;
  await prisma.sale.updateMany({ where: { id, entranceLat, entranceLng }, data: { entranceLat: null, entranceLng: null } });
}

/** Under way, by sale and address: saving and then publishing a sale asks twice. */
const underWay = new Set<string>();

export async function lookUpSalePin(sale: SaleToPlace): Promise<void> {
  const { id, address, city, state, zip } = sale;
  if (sale.lat != null || !address || !city || !state) return;
  const key = [id, address, city, state, zip].join('|');
  if (underWay.has(key)) return;
  underWay.add(key);
  try {
    const found = await geocodeAddress(address, city, state, zip || null);
    if (!found) return;
    if (!(await placeSale(sale, found))) return;
    const now = await prisma.sale.findUnique({ where: { id }, select: { status: true } });
    if (now?.status === 'PUBLISHED') debouncedTriggerSaleAndCityRevalidation(id, citySlugFromCityState(city, state));
  } catch (err) {
    console.error(`[pinLookup] Sale ${id} could not be placed:`, err instanceof Error ? err.message : err);
  } finally {
    underWay.delete(key);
  }
}

const ZIP = '(\\d{5}|[A-Za-z]\\d[A-Za-z] ?\\d[A-Za-z]\\d)(?:-\\d{4})?';
const COUNTRY = '(?:,?\\s+(?:USA|US|United States|Canada))?';
/** An organizer's address is one line. Only a complete "street, city, ST ZIP" is looked up; the ZIP or the last comma may lack. */
const ADDRESS_LINES = [
  new RegExp(`^(.+),\\s*([^,\\d]+?),\\s*([A-Za-z]{2}|[A-Za-z]{3,}(?: [A-Za-z]{4,})?),?(?:\\s+${ZIP})?${COUNTRY}$`),
  new RegExp(`^(.+),\\s*([^,\\d]+?)\\s+([A-Za-z]{2}),?\\s+${ZIP}${COUNTRY}$`),
];

function readAddressLine(line: string) {
  for (const pattern of ADDRESS_LINES) {
    const [, street, city, region, zip] = pattern.exec(line.trim()) ?? [];
    if (!street) continue;
    const name = region.toLowerCase();
    const state = region.length === 2 ? region.toUpperCase() : Object.keys(US_STATE_NAMES).find((k) => US_STATE_NAMES[k].toLowerCase() === name);
    if (state) return { street, city, state, zip: zip ?? null };
  }
  return null;
}

/** Call it after every save of the address: it does nothing while there is a position, and an incomplete line waits. */
export async function lookUpOrganizerPin(organizer: { id: string; address: string; lat: number | null }): Promise<void> {
  const line = organizer.lat == null && organizer.address ? readAddressLine(organizer.address) : null;
  if (!line) return;
  try {
    const found = await geocodeAddress(line.street, line.city, line.state, line.zip);
    if (!found) return;
    await prisma.organizer.updateMany({
      where: { id: organizer.id, address: organizer.address, lat: null },
      data: { lat: found.lat, lng: found.lng },
    });
  } catch (err) {
    console.error(`[pinLookup] Organizer ${organizer.id} could not be placed:`, err instanceof Error ? err.message : err);
  }
}
