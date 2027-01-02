/**
 * What the mail calls a place that the geocoder only knows as a township (utils/geocodedTown.ts). OpenStreetMap has no postal
 * names, but the sales on file carry them: which town they give for this ZIP code. Null when they don't tell.
 */
import { prisma } from '../lib/prisma';
import { openQuestion, type GeocodedAddress } from '../utils/geocodedTown';

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const capitals = (text: string) => text.replace(/(^|[\s-])([a-z])/g, (_m, gap: string, letter: string) => gap + letter.toUpperCase());

export async function postalTown(address: GeocodedAddress, typed: string): Promise<string | null> {
  const open = openQuestion(address, typed);
  const zip = /^\d{5}/.exec(address.postcode ?? '')?.[0];
  if (!open || !zip) return null;
  const { township, name } = open;
  const typedTown = capitals(open.typedTown);
  try {
    const rows = await prisma.sale.groupBy({
      by: ['city'],
      where: { city: { in: [township, name, typedTown].filter(Boolean) }, zip: { startsWith: zip }, deletedAt: null },
      _count: { _all: true },
    });
    const sales = (town: string) => rows.filter((r) => same(r.city, town)).reduce((sum, r) => sum + r._count._all, 0);
    if (typedTown && sales(typedTown) > 0) return typedTown;
    return sales(name) > sales(township) ? name : null;
  } catch (err) {
    console.error('[postalTown] lookup failed (the township keeps its name):', err instanceof Error ? err.message : err);
    return null;
  }
}
