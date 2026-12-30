/**
 * The lists behind the sitemap and the pages they lead to, asked over HTTP against the test Postgres (2026-12-29).
 *  1. /companies/oklahoma-city-ok was in the sitemap while its page answered 404: list and page counted by different rules.
 *  2. St. Louis had two pages, st-louis-mo and saint-louis-mo.
 */
jest.mock('../index', () => ({ __esModule: true, prisma: jest.requireActual('../lib/prisma').prisma }));
const geocode = jest.fn();
jest.mock('../services/geocodingService', () => ({
  ...jest.requireActual('../services/geocodingService'),
  geocodeCityStateWithStatus: (...a: unknown[]) => geocode(...a),
}));

import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { prisma } from '../lib/prisma';
import salesRoutes from '../routes/sales';
import companyRoutes from '../routes/companies';
import citiesRoutes from '../routes/cities';

const RUN = `cpl${Date.now()}`;
const DAY = 86400000;
let server: http.Server;
let base: string;
let n = 0;

const get = async (path: string) => {
  const res = await fetch(base + path);
  return { status: res.status, body: (await res.json()) as any };
};
const org = async (businessName: string, over: Record<string, unknown> = {}) => {
  const id = `${RUN}-o${++n}`;
  await prisma.user.create({ data: { id: `${id}-u`, email: `${id}@cities.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'] } as any });
  await prisma.organizer.create({ data: { id, userId: `${id}-u`, businessName, address: '1 Main St', ...over } as any });
  return id;
};
const sale = async (organizerId: string, city: string, state: string, over: Record<string, unknown> = {}) => {
  const id = `${RUN}-s${++n}`;
  await prisma.sale.create({
    data: { id, title: `Sale ${id}`, startDate: new Date(), endDate: new Date(Date.now() + DAY), address: '1 Main St', city, state, zip: '00000',
      organizerId, status: 'PUBLISHED', saleType: 'ESTATE', ...over } as any,
  });
  return id;
};
const listed = async (path: string, slug: string) => (await get(path)).body.slugs.filter((s: any) => s.slug === slug);

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  const app = express();
  app.use('/sales', salesRoutes);
  app.use('/companies', companyRoutes);
  app.use('/cities', citiesRoutes);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => geocode.mockReset().mockResolvedValue({ result: null, status: 'error' }));
afterEach(async () => {
  await prisma.sale.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.organizer.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
  await prisma.cityCoordinate.deleteMany({ where: { slug: { endsWith: '-louis-mo' } } });
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await prisma.$disconnect();
});

describe('/companies: the list and the page agree', () => {
  it('a junk business does not bring a city into the list', async () => {
    for (const name of ['Tulsa Road Estates', 'Smith & Co Auctions', 'Corner Coffee Roasters']) await sale(await org(name), 'Oklahoma City', 'OK');
    expect((await get('/companies/by-city/oklahoma-city-ok')).body.totalCount).toBe(2);
    expect(await listed('/companies/city-slugs', 'oklahoma-city-ok')).toEqual([]);

    await sale(await org('Third Estate Sales'), 'Oklahoma City', 'OK', { saleType: 'AUCTION' });
    expect((await get('/companies/by-city/oklahoma-city-ok')).body.totalCount).toBe(3);
    expect(await listed('/companies/city-slugs', 'oklahoma-city-ok')).toEqual([{ slug: 'oklahoma-city-ok', city: 'Oklahoma City', state: 'OK', companyCount: 3 }]);
  });

  it('every listed city has a page with that many companies, whatever the name looks like', async () => {
    const orgs = [];
    for (const name of ['One Estates', 'Two Estates', 'Three Estates']) orgs.push(await org(name));
    const junk = [await org('  '), await org('Grace Church'), await org('Yard Only')];
    const spots: Array<[string, string]> = [['Winston-Salem', 'NC'], ["Coeur d'Alene", 'ID'], ['Washington', 'D.C.'], ['Brooklyn', 'NY'], ['Brooklyn', 'MI'], ['Ft. Worth', 'tx'], ['St Marys', 'GA']];
    for (const [city, state] of spots) {
      for (const o of [...orgs, junk[0], junk[1]]) await sale(o, city, state);
      await sale(junk[2], city, state, { saleType: 'YARD' });
    }
    for (const o of orgs.slice(0, 2)) await sale(o, 'Temple', 'TX');
    await sale(orgs[2], 'Temple', 'TX', { deletedAt: new Date() });
    await sale(orgs[2], 'Temple', 'TX', { status: 'ENDED' });

    const { slugs } = (await get('/companies/city-slugs')).body;
    for (const row of slugs) {
      const page = await get(`/companies/by-city/${row.slug}`);
      expect([row.slug, page.status, page.body.totalCount]).toEqual([row.slug, 200, Math.min(row.companyCount, 50)]);
    }
    const names = slugs.map((s: any) => s.slug);
    expect(names).toEqual(expect.arrayContaining(['winston-salem-nc', 'coeur-dalene-id', 'washington-dc', 'brooklyn-ny', 'new-york-ny', 'brooklyn-mi', 'fort-worth-tx', 'st-marys-ga']));
    expect(names).not.toContain('temple-tx');
    expect(names).not.toContain('new-york-mi');
  });
});

describe('St. Louis is one city', () => {
  const spellings = ['St. Louis', 'Saint Louis', 'St Louis'];

  it('one company page holds the companies of every spelling', async () => {
    const twice = await org('Alpha Estates');
    await sale(twice, 'St. Louis', 'MO');
    await sale(twice, 'Saint Louis', 'MO');
    await sale(await org('Beta Auctions'), 'Saint Louis', 'MO', { saleType: 'AUCTION' });
    await sale(await org('Gamma Estates'), 'St Louis', 'MO');
    const rows = (await get('/companies/city-slugs')).body.slugs.filter((s: any) => /louis/.test(s.slug));
    expect(rows).toEqual([{ slug: 'st-louis-mo', city: 'Saint Louis', state: 'MO', companyCount: 3 }]);
    for (const asked of ['st-louis-mo', 'saint-louis-mo']) {
      const { body } = await get(`/companies/by-city/${asked}`);
      expect([body.slug, body.totalCount]).toEqual(['st-louis-mo', 3]);
      expect(body.companies.find((c: any) => c.businessName === 'Alpha Estates').totalSaleCount).toBe(2);
    }
  });

  it('the city page finds every spelling by name while the geocoder is down, and leaves other towns alone', async () => {
    const o = await org('Alpha Estates');
    const ids = [];
    for (const city of spellings) ids.push(await sale(o, city, 'MO'));
    await sale(o, 'East Saint Louis', 'IL');
    await sale(o, 'Saint Louis', 'MI');
    for (const asked of ['st-louis-mo', 'saint-louis-mo']) {
      const { body } = await get(`/sales/by-city/${asked}`);
      expect([body.slug, body.matchMode, body.sales.map((s: any) => s.id).sort()]).toEqual(['st-louis-mo', 'exact-fallback', [...ids].sort()]);
      expect(body.sales.map((s: any) => s.city).sort()).toEqual(['Saint Louis', 'St Louis', 'St. Louis']); // as entered
    }
  });

  it('is listed once, with the active sales of all spellings', async () => {
    const o = await org('Alpha Estates');
    for (const city of [...spellings, 'Saint Louis']) await sale(o, city, 'MO', { lat: 38.6, lng: -90.2 });
    await sale(o, 'Saint Louis', 'MO', { endDate: new Date(Date.now() - DAY), startDate: new Date(Date.now() - 2 * DAY), lat: 38.6, lng: -90.2 });
    const { slugs } = (await get('/sales/city-slugs')).body;
    expect(slugs.filter((s: any) => /louis/.test(s.slug))).toEqual([
      { slug: 'st-louis-mo', city: 'Saint Louis', state: 'MO', count: 5, activeCount: 4, activeByType: { ESTATE: 4 }, hasShownSale: true },
    ]);
  });

  it('takes over the centre saved for the other spelling, without asking the geocoder', async () => {
    await prisma.cityCoordinate.create({ data: { slug: 'saint-louis-mo', city: 'Saint Louis', state: 'MO', lat: 38.6, lng: -90.2, source: 'nominatim-place' } });
    const id = await sale(await org('Alpha Estates'), 'Clayton', 'MO', { lat: 38.65, lng: -90.3 });
    const { body } = await get('/sales/by-city/st-louis-mo');
    expect([body.matchMode, body.sales.map((s: any) => s.id)]).toEqual(['radius', [id]]);
    expect(await prisma.cityCoordinate.findUnique({ where: { slug: 'st-louis-mo' } })).toMatchObject({ lat: 38.6, source: 'nominatim-place' });
    expect(geocode).not.toHaveBeenCalled();
  });

  it('the directory finds an address in either spelling', async () => {
    const a = await org('Alpha Resale', { isUnmanagedListing: true, address: '1 Elm, Saint Louis, MO 63101' });
    const b = await org('Beta Resale', { isUnmanagedListing: true, address: 'St. Louis, MO' });
    await org('Gamma Resale', { isUnmanagedListing: true, address: 'Saint Louis, MI' });
    const { body } = await get('/cities/saint-louis-mo/directory');
    expect(body.organizers.map((o: any) => o.id).sort()).toEqual([a, b].sort());
  });
});

it('a city whose only sales are hidden or have no place on the map is not offered to the sitemap', async () => {
  const o = await org('Alpha Estates');
  const at = { lat: 40, lng: -80 };
  await sale(o, 'Hiddenville', 'OH', { ...at, saleType: 'RETAIL', title: 'Joe Bar' });
  await sale(o, 'Wrongtown', 'OH', { ...at, scrapedMetadata: { geoConfidence: 'unresolved' } });
  await sale(o, 'Nomap', 'OH');
  await sale(o, 'Shopville', 'OH', { ...at, saleType: 'RETAIL', title: 'Old Things — Antique Mall in Shopville, OH' });
  await sale(o, 'Fairtown', 'OH', { ...at, isOngoing: true, endDate: new Date(Date.now() - DAY), startDate: new Date(Date.now() - 2 * DAY) });
  const seen = async (slug: string) => { const [r] = await listed('/sales/city-slugs', slug); return [r.activeCount, r.hasShownSale]; };
  expect(await seen('hiddenville-oh')).toEqual([1, false]);
  expect(await seen('wrongtown-oh')).toEqual([1, false]);
  expect(await seen('nomap-oh')).toEqual([0, false]);
  expect(await seen('shopville-oh')).toEqual([1, true]);
  expect(await seen('fairtown-oh')).toEqual([1, true]);
});
