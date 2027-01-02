/**
 * Through the real handlers and the test Postgres:
 *  - a draft answers its owner and an admin, with an answer no cache may keep, and is not there for anybody else;
 *  - the sales list read page by page has every sale once, also when many start at the same moment;
 *  - a sale whose end is before its start can't be made, saved, given new dates or published;
 *  - the hourly job repairs imported ones, and leaves an organizer's own and claimed sales as they are.
 */
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(async () => undefined) }));
jest.mock('../services/revalidationService', () => ({
  ...jest.requireActual('../services/revalidationService'),
  triggerSaleAndCityRevalidation: jest.fn(async () => undefined),
  debouncedTriggerSaleAndCityRevalidation: jest.fn(),
}));

import { prisma } from '../lib/prisma';
import { createSale, getSale, listSales, redateSale, updateSale, updateSaleStatus } from '../controllers/saleController';
import { repairReversedSaleDates } from '../jobs/saleAutoCloseCron';

const RUN = `dos${Date.now()}`;
const ORG = `${RUN}-o`;
const DIRECTORY = `${RUN}-d`;
const owner = { id: `${RUN}-u`, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true };
const admin = { id: `${RUN}-a`, role: 'ADMIN', roles: ['USER', 'ADMIN'], emailVerified: true };
const shopper = { id: `${RUN}-s`, role: 'USER', roles: ['USER'], emailVerified: true };

async function call(handler: any, over: any = {}) {
  const res: any = { statusCode: 200, headers: {}, locals: {} };
  res.setHeader = (name: string, value: string) => { res.headers[name] = value; return res; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  await handler({ params: {}, headers: {}, query: {}, body: {}, user: owner, get: () => undefined, ...over }, res, () => undefined);
  return res;
}
const sale = (id: string, over: object = {}) => ({
  id: `${RUN}-${id}`, title: id, organizerId: ORG, status: 'PUBLISHED', saleType: 'YARD', address: '1 Main St', city: RUN, state: 'MI', zip: '49079', photoUrls: [],
  startDate: new Date('2099-01-05T14:00:00Z'), endDate: new Date('2099-01-05T20:00:00Z'), ...over,
});

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const [user, org, isClaimed] of [[owner.id, ORG, true], [`${RUN}-du`, DIRECTORY, false]] as const) {
    await prisma.user.create({ data: { id: user, email: `${user}@order.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true } as any });
    await prisma.organizer.create({ data: { id: org, userId: user, businessName: org, address: '', subscriptionTier: 'TEAMS', isClaimed } as any });
  }
});
afterEach(async () => {
  await prisma.sale.deleteMany({ where: { organizerId: { in: [ORG, DIRECTORY] } } });
});
afterAll(async () => {
  await prisma.organizer.deleteMany({ where: { id: { in: [ORG, DIRECTORY] } } });
  await prisma.user.deleteMany({ where: { id: { in: [owner.id, `${RUN}-du`] } } });
  await prisma.$disconnect();
});

it('a draft is there for its owner and an admin only, and never for a cache', async () => {
  await prisma.sale.create({ data: sale('draft', { status: 'DRAFT' }) as any });
  const look = (user?: object) => call(getSale, { params: { id: `${RUN}-draft` }, user });
  for (const who of [owner, admin]) {
    const res = await look(who);
    expect([res.statusCode, res.body.title, res.headers['Cache-Control']]).toEqual([200, 'draft', 'private, no-store']);
  }
  for (const who of [shopper, undefined]) {
    const res = await look(who);
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ message: 'Sale not found' });
  }
});

it('the list has every sale once, over all its pages', async () => {
  // Rows are found in the order they were last written, so touching some of them between two pages moves the ties around.
  const ids = Array.from({ length: 25 }, (_, i) => `tie${String(i).padStart(2, '0')}`);
  await prisma.sale.createMany({ data: ids.map((id) => sale(id, { photoUrls: ['https://example.com/a.jpg'] })) as any });
  const seen: string[] = [];
  for (let page = 1; page <= 5; page++) {
    const res = await call(listSales, { query: { city: RUN, page: String(page), limit: '5' }, user: undefined });
    seen.push(...res.body.sales.map((s: any) => s.title));
    for (const id of ids.slice(page * 3, page * 3 + 3)) await prisma.sale.update({ where: { id: `${RUN}-${id}` }, data: { qrScanCount: page } });
  }
  expect(seen).toEqual(ids);
});

it('an end before the start is refused wherever an organizer can send one', async () => {
  const dates = { startDate: '2099-01-06T14:00:00Z', endDate: '2099-01-05T14:00:00Z' };
  await prisma.sale.create({ data: sale('mine', { status: 'DRAFT' }) as any });
  const params = { id: `${RUN}-mine` };
  expect((await call(createSale, { body: { title: 'New', saleType: 'YARD', city: 'Paw Paw', state: 'MI', ...dates } })).body.code).toBe('SALE_DATES_INVALID');
  expect((await call(updateSale, { params, body: dates })).body.code).toBe('SALE_DATES_INVALID');
  expect((await call(updateSale, { params, body: { endDate: '2099-01-01' } })).body.code).toBe('SALE_DATES_INVALID');
  expect((await call(redateSale, { params, body: dates })).statusCode).toBe(400);
  // One from before these checks.
  await prisma.sale.update({ where: params, data: { endDate: new Date('2099-01-01') } });
  const publish = await call(updateSaleStatus, { params, body: { status: 'PUBLISHED', allowEmpty: true } });
  expect([publish.statusCode, publish.body.code]).toEqual([400, 'SALE_DATES_INVALID']);
  expect(await prisma.sale.count({ where: { organizerId: ORG } })).toBe(1);
});

it('the job repairs what nobody claimed, and nothing else', async () => {
  const wrong = { startDate: new Date('2099-01-06T00:00:00Z'), endDate: new Date('2026-12-30T23:59:59Z'), sourceName: 'Facebook Events' };
  const imported = (id: string, over: object = {}) => sale(id, { ...wrong, organizerId: DIRECTORY, sourceUrl: `https://example.com/${RUN}/${id}`, ...over });
  await prisma.sale.createMany({
    data: [
      imported('live'),
      imported('closed', { status: 'ENDED' }),
      imported('over', { status: 'ENDED', startDate: new Date('2026-01-06T00:00:00Z'), endDate: new Date('2025-12-30T23:59:59Z') }),
      imported('fine', { endDate: new Date('2099-01-06T23:59:59Z') }),
      imported('deleted', { deletedAt: new Date() }),
      imported('claimed', { organizerId: ORG, status: 'ENDED' }),
      imported('gsf', { sourceName: 'GarageSaleFinder' }), // its dates are altered: no end is worked out from them
      imported('gsf closed', { sourceName: 'GarageSaleFinder', status: 'ENDED' }),
      imported('unnamed', { sourceName: null }),
      sale('own', { ...wrong, sourceName: null }),
    ] as any,
  });
  expect((await repairReversedSaleDates()).filter((id) => id.startsWith(RUN)).sort()).toEqual([`${RUN}-closed`, `${RUN}-live`, `${RUN}-over`, `${RUN}-unnamed`]);
  const rows = await prisma.sale.findMany({ where: { organizerId: { in: [ORG, DIRECTORY] } }, orderBy: { title: 'asc' } });
  expect(rows.map((s) => [s.title, s.status, s.endDate.toISOString().slice(0, 19)])).toEqual([
    ['claimed', 'ENDED', '2026-12-30T23:59:59'],
    ['closed', 'PUBLISHED', '2099-01-06T23:59:59'],
    ['deleted', 'PUBLISHED', '2026-12-30T23:59:59'],
    ['fine', 'PUBLISHED', '2099-01-06T23:59:59'],
    ['gsf', 'PUBLISHED', '2026-12-30T23:59:59'],
    ['gsf closed', 'ENDED', '2026-12-30T23:59:59'],
    ['live', 'PUBLISHED', '2099-01-06T23:59:59'],
    ['over', 'ENDED', '2026-01-06T23:59:59'],
    ['own', 'PUBLISHED', '2026-12-30T23:59:59'],
    ['unnamed', 'PUBLISHED', '2099-01-06T23:59:59'],
  ]);
});
