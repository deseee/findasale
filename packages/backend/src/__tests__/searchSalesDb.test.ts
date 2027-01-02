/**
 * GET /api/search against a real Postgres with the migrations applied: which sales it finds, their order, and that every
 * part of the search has an index (Sentry FINDASALE-NODEJS-68, 4Z). Needs DATABASE_URL to point at a throwaway database.
 */
import { randomUUID } from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import express from 'express';

const mockWheres: any[] = [];
jest.mock('../lib/prisma', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client');
  const db = new PrismaClient();
  return {
    prisma: db.$extends({
      query: { sale: { findMany({ args, query }: any) { mockWheres.push(args.where); return query(args); } } },
    }),
  };
});
jest.mock('../index', () => ({ prisma: jest.requireMock('../lib/prisma').prisma }));
jest.mock('../services/cloudAIService', () => ({ getVisionLabels: jest.fn() }));
jest.mock('../controllers/uploadController', () => ({ upload: { single: () => (_q: any, _r: any, n: any) => n() } }));
jest.mock('../controllers/searchNotificationController', () => ({ notifyOnSearch: jest.fn() }));
jest.mock('../services/unmetDemandService', () => ({ captureUnmetDemand: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../middleware/rateLimiter', () => ({ searchLimiter: (_q: any, _r: any, n: any) => n() }));

import { prisma } from '../lib/prisma';
import searchRouter from '../routes/search';

const RUN = randomUUID().slice(0, 8);
const WORD = `zq${RUN}`; // a word nothing else in the database has
const id = (s: string) => `ssdb-${RUN}-${s}`;
const day = 86_400_000;
let server: http.Server;

async function seller(key: string, businessName: string, role = 'ORGANIZER') {
  await prisma.user.create({
    data: {
      id: id(`u-${key}`), email: `${id(key)}@findasale.test`, name: key, role, roles: [role],
      organizer: { create: { id: id(`o-${key}`), businessName, phone: '', address: '' } },
    },
  });
}
let age = 0;
const sale = (key: string, sellerKey: string, over: Record<string, unknown> = {}) =>
  prisma.sale.create({
    data: {
      id: id(key), title: 'Plain title', description: 'Nothing special', address: '', city: 'Paw Paw', state: 'MI', zip: '',
      status: 'PUBLISHED', organizerId: id(`o-${sellerKey}`), startDate: new Date(Date.now() - day), endDate: new Date(Date.now() + day),
      createdAt: new Date(Date.now() - ++age * 1000), ...over,
    },
  });

async function search(q: string, more = ''): Promise<string[]> {
  mockWheres.length = 0;
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/?type=sales&limit=20&q=${encodeURIComponent(q)}${more}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as any).sales.map((s: any) => s.id.replace(`ssdb-${RUN}-`, ''));
}

beforeAll(async () => {
  server = http.createServer(express().use(searchRouter));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  await seller('other', 'Someone Else');
  await seller('named', `${WORD} Auctions`);
  await seller('exact', WORD.toUpperCase());
  await seller('shopper', `${WORD} Shopper`, 'USER');
  await sale('by-title', 'other', { title: `A ${WORD.toUpperCase()} sale` });
  await sale('by-description', 'other', { description: `Lots of ${WORD}s here` });
  await sale('by-city', 'other', { city: `${WORD}ville` });
  await sale('by-seller', 'named');
  await sale('by-exact-seller', 'exact'); // the oldest that counts
  await sale('not-an-organizer', 'shopper');
  await sale('nothing', 'other');
  await sale('over', 'other', { title: WORD, endDate: new Date(Date.now() - day / 2) });
  await sale('deleted', 'other', { title: WORD, deletedAt: new Date() });
  await sale('draft', 'other', { title: WORD, status: 'DRAFT' });
});

afterAll(async () => {
  await prisma.sale.deleteMany({ where: { id: { startsWith: `ssdb-${RUN}` } } });
  await prisma.organizer.deleteMany({ where: { id: { startsWith: `ssdb-${RUN}` } } });
  await prisma.user.deleteMany({ where: { id: { startsWith: `ssdb-${RUN}` } } });
  await prisma.$disconnect();
  await new Promise((done) => server.close(done));
});

it('finds a sale by its title, description, city or seller, with the exact seller first and the rest newest first', async () => {
  expect(await search(WORD)).toEqual(['by-exact-seller', 'by-title', 'by-description', 'by-city', 'by-seller']);
});

it('leaves the exact seller in its own place when the sort is by end date', async () => {
  expect((await search(WORD, '&sortBy=ending_soon')).sort()).toEqual(['by-city', 'by-description', 'by-exact-seller', 'by-seller', 'by-title']);
});

it('looks the sellers up first instead of joining every organizer to every sale', async () => {
  await search(WORD);
  expect(mockWheres).toHaveLength(2);
  expect(JSON.stringify(mockWheres)).not.toContain('"organizer"');
  expect(JSON.stringify(mockWheres)).toContain(id('o-named'));
});

it('still finds every sale of a word that more than 200 sellers have in their name', async () => {
  const many = Array.from({ length: 201 }, (_, i) => i);
  await prisma.user.createMany({ data: many.map((i) => ({ id: id(`u-m${i}`), email: `${id(`m${i}`)}@findasale.test`, name: 'm', role: 'ORGANIZER', roles: ['ORGANIZER'] })) });
  await prisma.organizer.createMany({ data: many.map((i) => ({ id: id(`o-m${i}`), userId: id(`u-m${i}`), businessName: `Many${WORD} ${i}`, phone: '', address: '' })) });
  await sale('by-many', 'm200');
  expect(await search(`many${WORD}`)).toEqual(['by-many']);
});

it.each([
  ['idx_sale_search_text_trgm', 'Sale', ['title', 'description', 'city']],
  ['idx_organizer_businessname_trgm', 'Organizer', ['"businessName"']],
  ['idx_organizer_address_trgm', 'Organizer', ['address']],
])('%s serves text anywhere in a column of %s', async (name, table, columns) => {
  const [index] = await prisma.$queryRaw<{ indexdef: string; valid: boolean }[]>`
    SELECT i.indexdef, x.indisvalid AS valid FROM pg_indexes i JOIN pg_index x ON x.indexrelid = to_regclass(quote_ident(i.indexname))
    WHERE i.indexname = ${name} AND i.tablename = ${table}`;
  expect(index?.valid).toBe(true);
  for (const column of columns) expect(index.indexdef).toContain(`${column} gin_trgm_ops`);
});
