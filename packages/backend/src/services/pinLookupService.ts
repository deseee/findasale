/**
 * Looks up the position of an address that was saved without one, after the response is sent. A published sale that isn't
 * found, or can't be looked up now, is tried again by jobs/geocodeBacklogJob.ts.
 */
import { prisma } from '../lib/prisma';
import { isTooFarForEntrance } from '../lib/addressPin';
import { geocodeAddress } from './geocodingService';
import { citySlugFromCityState, debouncedTriggerSaleAndCityRevalidation } from './revalidationService';

interface SaleToPlace {
  id: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  lat: number | null;
  entranceLat?: number | null;
  entranceLng?: number | null;
}

/** Under way, by sale and address: saving and then publishing a sale asks twice. */
const underWay = new Set<string>();

export async function lookUpSalePin(sale: SaleToPlace): Promise<void> {
  const { id, address, city, state, zip, entranceLat, entranceLng } = sale;
  if (sale.lat != null || !address || !city || !state) return;
  const key = [id, address, city, state, zip].join('|');
  if (underWay.has(key)) return;
  underWay.add(key);
  try {
    const found = await geocodeAddress(address, city, state, zip || null);
    if (!found) return;
    const pin = { lat: found.lat, lng: found.lng };
    // Not when the address was corrected during the lookup: this is the old one's position.
    const { count } = await prisma.sale.updateMany({ where: { id, lat: null, address, city, state, zip }, data: pin });
    if (count === 0) return;
    // The entrance pin was set at the address before this one, unless it is near this one too.
    if (entranceLat != null && entranceLng != null && isTooFarForEntrance({ lat: entranceLat, lng: entranceLng }, pin)) {
      await prisma.sale.updateMany({ where: { id, entranceLat, entranceLng }, data: { entranceLat: null, entranceLng: null } });
    }
    const now = await prisma.sale.findUnique({ where: { id }, select: { status: true } });
    if (now?.status === 'PUBLISHED') debouncedTriggerSaleAndCityRevalidation(id, citySlugFromCityState(city, state));
  } catch (err) {
    console.error(`[pinLookup] Sale ${id} could not be placed:`, err instanceof Error ? err.message : err);
  } finally {
    underWay.delete(key);
  }
}

/** An organizer's address is one line. Only a complete "street, city, ST ZIP" is looked up. */
const ADDRESS_LINE = /^(.+),\s*([^,\d]+?),\s*([A-Za-z]{2}),?(?:\s+(\d{5})(?:-\d{4})?)?(?:,?\s+(?:USA|US|United States))?$/;

export async function lookUpOrganizerPin(organizer: { id: string; address: string; lat: number | null }): Promise<void> {
  const [, street, city, state, zip] = ADDRESS_LINE.exec(organizer.address.trim()) ?? [];
  if (organizer.lat != null || !street) return;
  try {
    const found = await geocodeAddress(street, city, state.toUpperCase(), zip ?? null);
    if (!found) return;
    await prisma.organizer.updateMany({
      where: { id: organizer.id, address: organizer.address, lat: null },
      data: { lat: found.lat, lng: found.lng },
    });
  } catch (err) {
    console.error(`[pinLookup] Organizer ${organizer.id} could not be placed:`, err instanceof Error ? err.message : err);
  }
}
