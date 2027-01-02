/**
 * The nightly repair of imported sales in a town that isn't one, the import that no longer makes them, and the old city
 * addresses, against a real Postgres. Needs DATABASE_URL to point at a throwaway database. Only this file's sales are seen.
 */
const RUN = `ipr${Date.now()}`;
jest.mock('../lib/prisma', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client');
  const mine = ({ args, query }: any) => query({ ...args, where: { AND: [args.where ?? {}, { organizerId: { startsWith: 'ipr' } }] } });
  return { prisma: new PrismaClient().$extends({ query: { sale: { groupBy: mine, findMany: mine } } }) };
});
jest.mock('../index', () => ({ __esModule: true, prisma: jest.requireMock('../lib/prisma').prisma }));
const revalidate = jest.fn();
jest.mock('../services/revalidationService', () => ({
  ...jest.requireActual('../services/revalidationService'),
  triggerRevalidation: (paths: string[]) => revalidate(paths),
  triggerSaleAndCityRevalidation: jest.fn(),
}));
jest.mock('../services/scraper/enrichment', () => ({ enrichOrganizer: jest.fn(async () => undefined) }));

/** The map service: these towns exist, and nothing else does. */
const TOWNS: [string, string, number, number][] = [
  ['Carlsbad', 'CA', 33.16, -117.35], ['Fort Myers', 'FL', 26.64, -81.87], ['Fredericksburg', 'VA', 38.3, -77.46], ['Fredericksburg', 'TX', 30.28, -98.87],
  ['Springfield', 'MO', 37.21, -93.29], ['Springfield', 'IL', 39.8, -89.65], ['Paw Paw', 'MI', 42.22, -85.89],
];
let down = false;
const asked: string[] = [];
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
jest.mock('../services/geocodingService', () => ({
  ...jest.requireActual('../services/geocodingService'),
  geocodeCityStateWithStatus: async (city: string, state: string) => {
    asked.push(`${city}, ${state}`);
    if (down) return { result: null, status: 'error' };
    const t = TOWNS.find((x) => same(x[0], city) && x[1] === state);
    return t ? { status: 'ok', result: { lat: t[2], lng: t[3], displayName: city, source: 'nominatim-place' } } : { result: null, status: 'not_found' };
  },
  townsNamed: async (city: string) => (down ? null : TOWNS.filter((t) => same(t[0], city)).map(([, state, lat, lng]) => ({ state, lat, lng, isCity: true }))),
  townAbroad: async (city: string, state: string) => (down ? null : city === 'Perth' && state === 'WA' ? { country: 'AU', displayName: 'Perth, Western Australia, Australia' } : undefined),
}));

import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { prisma } from '../lib/prisma';
import { runImportedPlaceRepair } from '../jobs/importedPlaceRepairJob';
import { NON_US_CA_MARKER } from '../lib/foreignListings';
import { ingestScrapedListing } from '../services/scraper';
import salesRoutes from '../routes/sales';

const DAY = 86_400_000;
let n = 0;
const org = async (over: Record<string, unknown> = {}) => {
  const id = `${RUN}-o${++n}`;
  await prisma.user.create({ data: { id: `${id}-u`, email: `${id}@places.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'] } as any });
  await prisma.organizer.create({ data: { id, userId: `${id}-u`, businessName: `Seller ${id}`, phone: '', address: '', isClaimed: false, ...over } as any });
  return id;
};
const sale = async (organizerId: string, city: string, state: string, over: Record<string, unknown> = {}) => {
  const id = `${RUN}-s${++n}`;
  await prisma.sale.create({
    data: { id, title: `Sale ${id}`, startDate: new Date(), endDate: new Date(Date.now() + DAY), address: '', city, state, zip: '', organizerId, status: 'PUBLISHED', sourceName: 'FacebookEvents', ...over } as any,
  });
  return id;
};
const read = (id: string) => prisma.sale.findUniqueOrThrow({ where: { id } });
const where = async (id: string) => { const s = await read(id); return `${s.city}, ${s.state}`; };
const audit = (saleId: string) => prisma.saleAuditLog.findMany({ where: { saleId, source: { startsWith: 'importedPlaceRepair|' } } });
const old = (row: { source: string | null }) => JSON.parse(row.source!.slice('importedPlaceRepair|'.length));

const clean = async () => {
  await prisma.sale.deleteMany({ where: { organizerId: { startsWith: 'ipr' } } });
  await prisma.saleAuditLog.deleteMany({ where: { source: { startsWith: 'importedPlaceRepair|' } } });
  await prisma.organizer.deleteMany({ where: { id: { startsWith: 'ipr' } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: 'ipr' } } });
  await prisma.cityCoordinate.deleteMany({ where: { OR: [...TOWNS.map((t) => t[0]), 'Suite 101 Carlsbad', 'Perth', 'Fort Myers'].map((city) => ({ city })) } });
};
beforeAll(() => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
beforeEach(async () => { await clean(); down = false; asked.length = 0; revalidate.mockReset(); });
afterAll(async () => { await clean(); await (prisma as any).$disconnect(); });

it('puts sales in their town, keeps the old values, and does nothing the second time', async () => {
  const carlsbad = await org({ address: 'Suite 101 Carlsbad, CA' });
  const a = await sale(carlsbad, 'Suite 101 Carlsbad', 'CA', { lat: 33.1, lng: -117.3 });
  const b = await sale(await org(), 'Fort Myers', 'TX', { zip: '33901', status: 'ENDED', lat: 32.78, lng: -96.8 });
  const c = await sale(await org(), 'Fredericksburg', 'DC');
  const right = await sale(await org(), 'Paw Paw', 'MI');
  await prisma.cityCoordinate.create({ data: { slug: 'suite-101-carlsbad-ca', city: 'Suite 101 Carlsbad', state: 'CA', lat: 1, lng: 1, source: 'nominatim-freetext' } });

  expect(await runImportedPlaceRepair()).toEqual({ suspects: 4, corrected: 3, hidden: 0, unresolved: 0, skipped: 0 });
  expect([await where(a), await where(b), await where(c), await where(right)]).toEqual(['Carlsbad, CA', 'Fort Myers, FL', 'Fredericksburg, VA', 'Paw Paw, MI']);
  expect(await read(a)).toMatchObject({ lat: 33.1, status: 'PUBLISHED', deletedAt: null });
  expect(await read(b)).toMatchObject({ lat: null, lng: null, status: 'ENDED' }); // it was pinned in Dallas
  expect((await prisma.organizer.findUniqueOrThrow({ where: { id: carlsbad } })).address).toBe('Carlsbad, CA');
  expect((await audit(a)).map(old)).toEqual([{ fromSlug: 'suite-101-carlsbad-ca', toSlug: 'carlsbad-ca', city: 'Suite 101 Carlsbad', state: 'CA', organizerAddress: 'Suite 101 Carlsbad, CA' }]);
  expect((await audit(b)).map(old)).toEqual([{ fromSlug: 'fort-myers-tx', toSlug: 'fort-myers-fl', city: 'Fort Myers', state: 'TX', lat: 32.78, lng: -96.8 }]);
  expect(await audit(right)).toEqual([]);
  expect(await prisma.cityCoordinate.findUnique({ where: { slug: 'suite-101-carlsbad-ca' } })).toBeNull();
  expect(revalidate.mock.calls[0][0]).toEqual(expect.arrayContaining(['/city/suite-101-carlsbad-ca', '/city/carlsbad-ca', `/sales/${a}`]));

  asked.length = 0;
  expect(await runImportedPlaceRepair()).toEqual({ suspects: 0, corrected: 0, hidden: 0, unresolved: 0, skipped: 0 });
  expect(asked).toEqual([]);
});

it('takes a sale abroad off the way the earlier cleanup does, so that its --revert brings it back', async () => {
  const perth = await sale(await org(), 'Perth', 'WA');
  await prisma.cityCoordinate.create({ data: { slug: 'perth-wa', city: 'Perth', state: 'WA', lat: 1, lng: 1, source: 'nominatim-freetext' } });
  expect(await runImportedPlaceRepair()).toMatchObject({ hidden: 1, corrected: 0 });
  const s = await read(perth);
  expect(s).toMatchObject({ status: 'CANCELLED', city: 'Perth', state: 'WA' });
  expect(s.deletedAt).toBeInstanceOf(Date);
  expect(JSON.parse(s.cancellationReason!.slice(NON_US_CA_MARKER.length))).toEqual({ status: 'PUBLISHED', deletedAt: null, reason: null });
  expect(old((await audit(perth))[0])).toMatchObject({ fromSlug: 'perth-wa', why: expect.stringContaining('Australia') });
  expect(await prisma.cityCoordinate.findUnique({ where: { slug: 'perth-wa' } })).toBeNull();
  expect(await runImportedPlaceRepair()).toMatchObject({ suspects: 0 });
});

it('leaves a sale somebody has put back as they put it', async () => {
  const moved = await sale(await org(), 'Fredericksburg', 'DC');
  const perth = await sale(await org(), 'Perth', 'WA');
  expect(await runImportedPlaceRepair()).toMatchObject({ corrected: 1, hidden: 1 });
  // Undone: the town by hand, the removal as the cleanup's --revert does it.
  await prisma.sale.update({ where: { id: moved }, data: { city: 'Fredericksburg', state: 'DC' } });
  await prisma.sale.update({ where: { id: perth }, data: { status: 'PUBLISHED', deletedAt: null, cancellationReason: null } });

  expect(await runImportedPlaceRepair()).toMatchObject({ suspects: 0, corrected: 0, hidden: 0 });
  expect(await where(moved)).toBe('Fredericksburg, DC');
  expect(await read(perth)).toMatchObject({ status: 'PUBLISHED', deletedAt: null });
});

it('never touches a claimed seller, a sale that was not imported, or a deleted one', async () => {
  const ids = [
    await sale(await org({ isClaimed: true }), 'Suite 101 Carlsbad', 'CA'),
    await sale(await org(), 'Suite 101 Carlsbad', 'CA', { sourceName: null }),
    await sale(await org(), 'Suite 101 Carlsbad', 'CA', { deletedAt: new Date() }),
    await sale(await org(), 'Suite 101 Carlsbad', 'CA', { status: 'DRAFT' }),
  ];
  expect(await runImportedPlaceRepair()).toMatchObject({ suspects: 0, corrected: 0 });
  for (const id of ids) expect(await where(id)).toBe('Suite 101 Carlsbad, CA');
});

it('changes no sale of GarageSaleFinder, not in its town, its state or its status, and says how many there are', async () => {
  const gsf = { sourceName: 'GarageSaleFinder' };
  const seller = await org({ address: 'Suite 101 Carlsbad, CA' });
  const kept = [
    await sale(seller, 'Suite 101 Carlsbad', 'CA', gsf),
    await sale(await org(), 'Suite 101 Carlsbad', 'CA', { ...gsf, status: 'ENDED' }),
    await sale(await org(), 'Fort Myers', 'TX', { ...gsf, zip: '33901', lat: 32.78, lng: -96.8 }), // pinned in Dallas
    await sale(await org(), 'Perth', 'WA', gsf),
    await sale(await org(), 'Jackson County Fairgrounds', 'OR', gsf),
  ];
  const other = await sale(await org(), 'Suite 101 Carlsbad', 'CA');
  await prisma.cityCoordinate.create({ data: { slug: 'suite-101-carlsbad-ca', city: 'Suite 101 Carlsbad', state: 'CA', lat: 1, lng: 1, source: 'nominatim-freetext' } });
  const before = await Promise.all(kept.map(read));

  expect(await runImportedPlaceRepair()).toEqual({ suspects: 1, corrected: 1, hidden: 0, unresolved: 0, skipped: 5 });
  expect(jest.mocked(console.log).mock.calls.flat().join('\n')).toContain('5 sale(s) of GarageSaleFinder in such towns skipped');
  expect(await where(other)).toBe('Carlsbad, CA'); // the same town from another source
  expect(await Promise.all(kept.map(read))).toEqual(before);
  expect(await prisma.saleAuditLog.count({ where: { saleId: { in: kept } } })).toBe(0);
  expect((await prisma.organizer.findUniqueOrThrow({ where: { id: seller } })).address).toBe('Suite 101 Carlsbad, CA');
  expect(await prisma.cityCoordinate.findUnique({ where: { slug: 'suite-101-carlsbad-ca' } })).not.toBeNull(); // their page stays
  expect(asked).toEqual(['Carlsbad, CA']); // nothing is looked up for them
});

it('an import of GarageSaleFinder that comes in again leaves the stored sale in the town it was stored with', async () => {
  const sourceUrl = `https://www.example.com/gsf/${RUN}`;
  const id = await sale(await org(), 'Suite 101 Carlsbad', 'CA', { sourceName: 'GarageSaleFinder', sourceUrl });
  const { title, startDate, endDate } = await read(id);
  const again = { title, startDate, endDate, address: '', city: 'Suite 101 Carlsbad', state: 'CA', zip: '', sourceName: 'GarageSaleFinder', sourceUrl, scrapedMetadata: {} };
  expect(await ingestScrapedListing(again as any, await org())).toMatchObject({ saleId: id, status: 'skipped' });
  expect(await where(id)).toBe('Suite 101 Carlsbad, CA');
});

it('leaves what nothing settles, says so once, and asks no more for a month', async () => {
  const lost = await sale(await org(), 'Jackson County Fairgrounds', 'OR');
  const good = await sale(await org(), 'Springfield', 'MO');
  const otherZip = await sale(await org(), 'Springfield', 'MO', { zip: '62701' }); // may be the seller's own ZIP code
  await runImportedPlaceRepair();
  expect(await where(lost)).toBe('Jackson County Fairgrounds, OR');
  expect((await audit(lost)).map((r) => r.action)).toEqual(['PLACE_UNRESOLVED']);
  // Springfield, MO is on file now, and one of its sales has a ZIP code of Illinois: looked at once, and kept.
  expect(await runImportedPlaceRepair()).toMatchObject({ suspects: 1, corrected: 0 });
  expect([await where(good), await where(otherZip)]).toEqual(['Springfield, MO', 'Springfield, MO']);
  expect(await runImportedPlaceRepair()).toMatchObject({ suspects: 0 });
  await prisma.saleAuditLog.updateMany({ where: { saleId: lost }, data: { createdAt: new Date(Date.now() - 31 * DAY) } });
  expect(await runImportedPlaceRepair()).toMatchObject({ suspects: 1, unresolved: 1 });
});

it('stops when the map service is down, and at its limit, and goes on the next time', async () => {
  const c = await sale(await org(), 'Fredericksburg', 'DC');
  const a = await sale(await org(), 'Suite 101 Carlsbad', 'CA');
  down = true;
  expect(await runImportedPlaceRepair()).toMatchObject({ suspects: 2, corrected: 0, hidden: 0, unresolved: 0, skipped: 0 });
  down = false;
  expect(await runImportedPlaceRepair(1)).toMatchObject({ suspects: 2, corrected: 1 });
  expect([await where(a), await where(c)]).toEqual(['Carlsbad, CA', 'Fredericksburg, DC']);
  expect(await runImportedPlaceRepair(1)).toMatchObject({ suspects: 1, corrected: 1 });
});

describe('the import', () => {
  const listing = (over: Record<string, unknown>): any => ({
    title: `Two day sale ${RUN}`, address: '', city: 'Paw Paw', state: 'MI', zip: '', startDate: new Date(Date.now() + DAY), endDate: new Date(Date.now() + 2 * DAY),
    sourceName: 'FacebookEvents', sourceUrl: `https://www.example.com/events/${RUN}-${++n}`, scrapedMetadata: {}, ...over,
  });
  it('stores the town without the suite, and in the state of its ZIP code, and notes what was sent', async () => {
    await prisma.cityCoordinate.create({ data: { slug: 'fort-myers-fl', city: 'Fort Myers', state: 'FL', lat: 26.64, lng: -81.87, source: 'nominatim-place' } });
    const seller = await org();
    const got = [];
    for (const over of [{ city: 'Suite 101 Carlsbad', state: 'CA' }, { city: 'Fort Myers', state: 'TX', zip: '33901', sourceName: 'EstateSalesNet' }]) {
      const item = listing(over);
      expect(await ingestScrapedListing(item, seller)).toMatchObject({ status: expect.stringMatching(/ingest|creat/i) });
      const s = await prisma.sale.findFirstOrThrow({ where: { sourceUrl: item.sourceUrl } });
      got.push([`${s.city}, ${s.state}`, (s.scrapedMetadata as any).placeAsSent]);
    }
    expect(got).toEqual([['Carlsbad, CA', { city: 'Suite 101 Carlsbad', state: 'CA' }], ['Fort Myers, FL', { city: 'Fort Myers', state: 'TX' }]]);
  });
  it('turns Perth, WA, Australia away', async () => {
    const item = listing({ city: 'Perth', state: 'WA', scrapedMetadata: { rawPlaceText: 'Perth, WA, Australia' } });
    expect(await ingestScrapedListing(item, await org())).toMatchObject({ status: 'skipped', reason: expect.stringContaining('Outside US/Canada') });
  });
});

it('an old city address forwards to the right town, or is not found', async () => {
  const app = express().use('/sales', salesRoutes);
  const server = await new Promise<http.Server>((done) => { const s = app.listen(0, '127.0.0.1', () => done(s)); });
  const page = async (slug: string) => {
    const body: any = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/sales/by-city/${slug}`)).json();
    return [body.geocoderStatus, body.movedTo ?? null];
  };
  try {
    const c = await sale(await org(), 'Fredericksburg', 'DC');
    await sale(await org(), 'Suite 101 Carlsbad', 'CA');
    expect(await page('fredericksburg-dc')).toEqual(['ok', null]); // its sale still says so
    await runImportedPlaceRepair();
    expect(await where(c)).toBe('Fredericksburg, VA');
    expect(await page('fredericksburg-dc')).toEqual(['not_found', 'fredericksburg-va']);
    expect(await page('suite-101-carlsbad-ca')).toEqual(['not_found', 'carlsbad-ca']);
    expect(await page('po-box-12-carlsbad-ca')).toEqual(['not_found', 'carlsbad-ca']); // its sale is long gone
    expect(await page('perth-wa')).toEqual(['not_found', null]);
    const listed: any = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/sales/city-slugs`)).json();
    expect(listed.slugs.map((s: any) => s.slug)).not.toContain('fredericksburg-dc');
  } finally {
    await new Promise((done) => server.close(done));
  }
});
