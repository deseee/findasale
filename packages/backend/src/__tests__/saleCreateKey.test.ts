/**
 * create-sale sends a key with a new sale. When the answer to the first try got lost, the second one left an extra draft. Through
 * the real handlers and the test Postgres.
 */
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../services/geocodingService', () => ({ ...jest.requireActual('../services/geocodingService'), geocodeAddress: jest.fn(async () => null) }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(async () => undefined) }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => []) }));

import { prisma } from '../lib/prisma';
import { createSale, updateSale } from '../controllers/saleController';
import { sameHoursLine } from '../controllers/marketingKitController';
import { checkAndAward } from '../services/achievementService';
import { createKeyOf, saleIdOfKey } from '../utils/saleCreateKey';

const RUN = `sck${Date.now()}`;
const KEY = 'mbx1k2-a8f3kd92lq:0';
const base = { title: 'Yard sale', saleType: 'YARD', address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', lat: 42.2, lng: -85.9, startDate: '2099-02-20T14:00:00.000Z', endDate: '2099-02-21T20:00:00.000Z' };
const ids = ['one', 'two'].map((n) => ({ user: `${RUN}-${n}`, organizer: `${RUN}-${n}-o` }));

async function call(handler: any, body: any, { who = 0, id }: { who?: number; id?: string } = {}) {
  const organizerProfile = await prisma.organizer.findUnique({ where: { id: ids[who].organizer } });
  const user = { id: ids[who].user, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizerProfile };
  const res: any = { statusCode: 200, headersSent: false, set: () => res, setHeader: () => res };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  await handler({ params: { id }, headers: {}, query: {}, body, user, get: () => undefined }, res);
  return res;
}
const make = (over: object = {}, who = 0) => call(createSale, { ...base, idempotencyKey: KEY, ...over }, { who });
const count = (who = 0) => prisma.sale.count({ where: { organizerId: ids[who].organizer } });

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  for (const { user, organizer } of ids) {
    await prisma.user.create({ data: { id: user, email: `${user}@key.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'] } as any });
    await prisma.organizer.create({ data: { id: organizer, userId: user, businessName: 'Key', address: '' } as any });
  }
});
beforeEach(() => { (checkAndAward as jest.Mock).mockClear(); });
afterEach(async () => {
  const organizerId = { in: ids.map((i) => i.organizer) };
  await prisma.sale.deleteMany({ where: { organizerId } });
  await prisma.organizer.updateMany({ where: { id: organizerId }, data: { firstSaleFreeProUsedAt: null } });
});
afterAll(async () => {
  await prisma.organizer.deleteMany({ where: { id: { in: ids.map((i) => i.organizer) } } });
  await prisma.user.deleteMany({ where: { id: { in: ids.map((i) => i.user) } } });
  await prisma.$disconnect();
});

it('the same form sent twice is one draft, and the second answer says so', async () => {
  const first = await make();
  const again = await make({ title: 'Summer sale' });
  expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
  expect(first.body.id).toMatch(/^c[a-z0-9]{24}$/);
  expect(first.body.replay).toBeUndefined();
  expect(again.body).toMatchObject({ id: first.body.id, replay: true, title: 'Yard sale', status: 'DRAFT', achievements: [] });
  // The PRO pop-up of the first sale isn't lost with the first answer.
  expect([first.body.isFirstSaleFreePro, again.body.isFirstSaleFreePro]).toEqual([true, true]);
  expect(await count()).toBe(1);
  expect(checkAndAward).toHaveBeenCalledTimes(1);
  // What the page does next with what is in the form now.
  expect((await call(updateSale, { title: 'Summer sale', onlyIfDraft: true }, { id: first.body.id })).body.title).toBe('Summer sale');
});

it('two tries at the same moment are one draft too', async () => {
  const answers = await Promise.all([make(), make(), make()]);
  expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 200, 201]);
  expect(new Set(answers.map((a) => a.body.id)).size).toBe(1);
  expect(await count()).toBe(1);
});

it.each([['published', { status: 'PUBLISHED' }], ['deleted', { deletedAt: new Date() }]])('a sale that was %s is never handed out: the next one is new, once', async (_name, data) => {
  await prisma.organizer.update({ where: { id: ids[0].organizer }, data: { subscriptionTier: 'TEAMS' } });
  const first = await make();
  await prisma.sale.update({ where: { id: first.body.id }, data });
  const second = await make({ title: 'Summer sale' });
  expect([second.statusCode, second.body.title]).toEqual([201, 'Summer sale']);
  expect(second.body.id).not.toBe(first.body.id);
  expect((await make({ title: 'Summer sale' })).body).toMatchObject({ id: second.body.id, replay: true });
  expect(await count()).toBe(2);
});

it('a key is only good for its own organizer, and another form or no key makes another sale', async () => {
  const mine = await make();
  const theirs = await make({}, 1);
  expect([theirs.statusCode, theirs.body.organizerId]).toEqual([201, ids[1].organizer]);
  expect(theirs.body.id).not.toBe(mine.body.id);
  expect((await make({ idempotencyKey: 'mbx1k2-a8f3kd92lq:1' })).statusCode).toBe(201);
  for (const idempotencyKey of [undefined, 'short', 7, { a: 1 }, 'x'.repeat(65), "'; drop"]) expect((await make({ idempotencyKey })).statusCode).toBe(201);
  expect([await count(0), await count(1)]).toEqual([8, 1]);
});

it('ids made from a key look like all others and differ by organizer, key and turn', () => {
  const made = [saleIdOfKey('o1', KEY, 0), saleIdOfKey('o1', KEY, 1), saleIdOfKey('o2', KEY, 0), saleIdOfKey('o1', `${KEY}1`, 0)];
  expect(new Set(made).size).toBe(4);
  for (const id of made) expect(id).toMatch(/^c[a-z0-9]{24}$/);
  expect(saleIdOfKey('o1', KEY, 0)).toBe(made[0]);
  expect(createKeyOf({ idempotencyKey: 'before-keys-1767052800000:0' })).toBe('before-keys-1767052800000:0');
  expect(createKeyOf(undefined)).toBeNull();
});

it('the printed marketing kit gives the hours of each day too, only where they are known', async () => {
  const sale = { id: 'x', state: 'MI', sourceName: null, startDate: new Date(base.startDate), endDate: new Date(base.endDate) };
  expect(await sameHoursLine(sale)).toBe('Open 9:00 AM to 3:00 PM each day');
  expect(await sameHoursLine({ ...sale, sourceName: 'FacebookEvents' })).toBeNull();
  expect(await sameHoursLine({ ...sale, endDate: new Date('2099-02-20T20:00:00.000Z') })).toBeNull(); // one day
  expect(await sameHoursLine({ ...sale, startDate: new Date('2099-02-19T23:00:00.000Z'), endDate: new Date('2099-02-21T06:00:00.000Z') })).toBeNull(); // nights
});
