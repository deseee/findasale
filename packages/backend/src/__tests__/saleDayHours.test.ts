/**
 * Different hours on different days, and a storefront that becomes another kind of sale, through the real handlers and the
 * test Postgres: create, edit, re-date, and what the sale page is sent.
 */
jest.mock('../lib/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
jest.mock('../services/geocodingService', () => ({ ...jest.requireActual('../services/geocodingService'), geocodeAddress: jest.fn(async () => null) }));
jest.mock('../services/commandCenterService', () => ({ invalidateCommandCenterCache: jest.fn(async () => undefined) }));
jest.mock('../services/achievementService', () => ({ checkAndAward: jest.fn(async () => []) }));
const revalidated = jest.fn();
jest.mock('../services/revalidationService', () => ({
  ...jest.requireActual('../services/revalidationService'),
  triggerSaleAndCityRevalidation: jest.fn(async () => undefined),
  debouncedTriggerSaleAndCityRevalidation: (...a: unknown[]) => revalidated(...a),
}));

import { prisma } from '../lib/prisma';
import { cloneSale, createSale, generateIcal, getSale, redateSale, updateSale } from '../controllers/saleController';
import { MAX_EXPLICIT_DAYS } from '../utils/saleDays';

const RUN = `sdh${Date.now()}`;
const user = { id: `${RUN}-u`, role: 'ORGANIZER', roles: ['ORGANIZER'], emailVerified: true, organizerProfile: undefined as any };
const base = { title: 'Moving sale', saleType: 'YARD', address: '1 Main St', city: 'Paw Paw', state: 'MI', zip: '49079', lat: 42.2, lng: -85.9 };

async function call(handler: any, body: any, id?: string) {
  const res: any = { statusCode: 200, headersSent: false, set: () => res, setHeader: () => res };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  await handler({ params: { id }, headers: {}, query: {}, body, user, get: () => undefined }, res);
  return res;
}
/** Hours in Detroit in winter: "2099-02-20 09:00-13:00" */
const day = (text: string) => {
  const [date, hours] = text.split(' ');
  const [from, to] = hours.split('-').map((t) => new Date(`${date}T${t}:00-05:00`).toISOString());
  return { startsAt: from, endsAt: to };
};
const WEEKEND = [day('2099-02-20 09:00-13:00'), day('2099-02-21 09:00-16:00'), day('2099-02-22 10:00-14:00')];
const shown = async (id: string) => {
  const { body } = await call(getSale, undefined, id);
  return { source: body.saleDaysSource, days: body.saleDays, startDate: body.startDate, endDate: body.endDate, isOngoing: body.isOngoing };
};
const threeDays = async (over: Record<string, unknown> = {}) => (await call(createSale, { ...base, saleDays: WEEKEND, ...over })).body.id as string;
/** As it is in the database, whatever put it there. */
const stored = async (data: Record<string, unknown>) =>
  (await prisma.sale.create({ data: { ...base, organizerId: `${RUN}-o`, startDate: new Date('2026-01-05T15:00:00Z'), endDate: new Date('2026-02-04T15:00:00Z'), ...data } as any })).id;

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  await prisma.user.create({ data: { id: user.id, email: `${RUN}@hours.test`, name: 'X', role: 'ORGANIZER', roles: ['ORGANIZER'] } as any });
  user.organizerProfile = await prisma.organizer.create({
    data: { id: `${RUN}-o`, userId: user.id, businessName: 'Hours', address: '', subscriptionTier: 'TEAMS', timezone: 'America/Detroit' } as any,
  });
});
beforeEach(() => revalidated.mockClear());
afterEach(async () => { await prisma.sale.deleteMany({ where: { organizerId: `${RUN}-o` } }); });
afterAll(async () => {
  await prisma.organizer.deleteMany({ where: { id: `${RUN}-o` } });
  await prisma.user.deleteMany({ where: { id: user.id } });
  await prisma.$disconnect();
});

describe('the calendar file', () => {
  /** The start and end of every event in it. */
  const events = async (id: string) => {
    const res = { setHeader: jest.fn(), send: jest.fn() } as any;
    await generateIcal({ params: { id }, headers: {}, query: {} } as any, res);
    const ics: string = res.send.mock.calls[0][0];
    return ics.split('BEGIN:VEVENT').slice(1).map((event) => ['DTSTART', 'DTEND', 'SEQUENCE'].map((name) => new RegExp(`${name}[:;]([^\\r]+)`).exec(event)?.[1]));
  };
  // Saturday 9 AM to Sunday 3 PM
  const weekend = { startDate: new Date('2099-02-21T14:00:00Z'), endDate: new Date('2099-02-22T20:00:00Z'), status: 'PUBLISHED' };
  const [SAT, SUN] = [['20990221T140000Z', '20990221T200000Z', '1'], ['20990222T140000Z', '20990222T200000Z', '1']];

  it('has the hours of each day of a sale made here', async () => {
    expect(await events(await stored(weekend))).toEqual([SAT, SUN]);
  });

  it('says of an import only when it starts and ends, like the sale page, and replaces an earlier download', async () => {
    const id = await stored({ ...weekend, sourceName: 'FacebookEvents' });
    expect(await events(id)).toEqual([['20990221T140000Z', '20990222T200000Z', '1']]);
    expect(await shown(id)).toMatchObject({ source: 'single' });
  });

  it('has the hours that an import gave for each day', async () => {
    const id = await stored({ ...weekend, sourceName: 'EstateSales.NET' });
    await prisma.saleDay.createMany({ data: [
      { saleId: id, startsAt: weekend.startDate, endsAt: new Date('2099-02-21T18:00:00Z') },
      { saleId: id, startsAt: new Date('2099-02-22T15:00:00Z'), endsAt: weekend.endDate },
    ] });
    expect(await events(id)).toEqual([['20990221T140000Z', '20990221T180000Z', '1'], ['20990222T150000Z', '20990222T200000Z', '1']]);
  });
});

describe('hours per day', () => {
  it('are stored on create, set the start and end, and reach the sale page', async () => {
    // A start and end that say something else lose from the days.
    const id = await threeDays({ startDate: '2099-02-19T14:00:00.000Z', endDate: '2099-02-25T20:00:00.000Z' });
    expect(await shown(id)).toMatchObject({ source: 'explicit', days: WEEKEND, startDate: WEEKEND[0].startsAt, endDate: WEEKEND[2].endsAt });
  });

  it('survive an edit that does not mention them, and follow one that does', async () => {
    const id = await threeDays();
    const now = await shown(id);
    expect((await call(updateSale, { title: 'New title', startDate: now.startDate, endDate: now.endDate }, id)).statusCode).toBe(200);
    expect(await shown(id)).toEqual(now);

    const shorter = [WEEKEND[0], day('2099-02-21 12:00-20:00')];
    await call(updateSale, { saleDays: shorter }, id);
    expect(await shown(id)).toMatchObject({ source: 'explicit', days: shorter, endDate: shorter[1].endsAt });

    await call(updateSale, { saleDays: null, startDate: '2099-02-20T14:00:00.000Z', endDate: '2099-02-21T20:00:00.000Z' }, id);
    expect(await shown(id)).toMatchObject({ source: 'derived', endDate: '2099-02-21T20:00:00.000Z' });
  });

  it('that did not change still win from a start and end that did', async () => {
    const id = await threeDays();
    await call(updateSale, { saleDays: WEEKEND, startDate: '2099-03-01T14:00:00.000Z', endDate: '2099-03-02T20:00:00.000Z' }, id);
    expect(await shown(id)).toMatchObject({ days: WEEKEND, startDate: WEEKEND[0].startsAt, endDate: WEEKEND[2].endsAt });
  });

  it.each([
    ['closes before it opens', [WEEKEND[0], { startsAt: WEEKEND[1].endsAt, endsAt: WEEKEND[1].startsAt }]],
    ['overlaps the day before', [WEEKEND[0], day('2099-02-20 12:00-15:00')]],
  ])('are refused when a day %s, instead of dropping that day', async (_name, saleDays) => {
    const id = await threeDays();
    for (const res of [await call(createSale, { ...base, saleDays }), await call(updateSale, { saleDays }, id)]) {
      expect([res.statusCode, res.body.code]).toEqual([400, 'SALE_DAYS_INVALID']);
    }
    expect((await shown(id)).days).toEqual(WEEKEND);
  });

  it(`are taken for up to ${MAX_EXPLICIT_DAYS} days`, async () => {
    const days = Array.from({ length: MAX_EXPLICIT_DAYS + 1 }, (_, i) => {
      const at = Date.UTC(2099, 0, 1 + i, 14);
      return { startsAt: new Date(at).toISOString(), endsAt: new Date(at + 3600000).toISOString() };
    });
    expect((await call(createSale, { ...base, saleDays: days })).statusCode).toBe(400);
    const id = (await call(createSale, { ...base, saleDays: days.slice(1) })).body.id;
    expect((await shown(id)).days).toHaveLength(MAX_EXPLICIT_DAYS);
  });

  it('move along when the sale is re-dated, on the same clock after the clocks change', async () => {
    const id = await threeDays();
    // Four weeks later it is summer time: 9 AM is 13:00 UTC.
    expect((await call(redateSale, { startDate: '2099-03-20T13:00:00.000Z', endDate: '2099-03-22T18:00:00.000Z' }, id)).statusCode).toBe(200);
    const after = await shown(id);
    expect(after).toMatchObject({ source: 'explicit', startDate: '2099-03-20T13:00:00.000Z', endDate: '2099-03-22T18:00:00.000Z' });
    expect(after.days).toEqual([
      { startsAt: '2099-03-20T13:00:00.000Z', endsAt: '2099-03-20T17:00:00.000Z' },
      { startsAt: '2099-03-21T13:00:00.000Z', endsAt: '2099-03-21T20:00:00.000Z' },
      { startsAt: '2099-03-22T14:00:00.000Z', endsAt: '2099-03-22T18:00:00.000Z' },
    ]);
    // Another number of days: the old hours fit no day, so the sale has the same hours each day again.
    await call(redateSale, { startDate: '2099-04-03T13:00:00.000Z', endDate: '2099-04-04T19:00:00.000Z' }, id);
    expect(await shown(id)).toMatchObject({ source: 'derived', startDate: '2099-04-03T13:00:00.000Z', endDate: '2099-04-04T19:00:00.000Z' });
  });

  it('move along with only a new start, on the same clock after the clocks change', async () => {
    const id = await threeDays();
    // Four weeks later, 9 AM in summer time. This cleared the hours.
    expect((await call(updateSale, { startDate: '2099-03-20T13:00:00.000Z' }, id)).statusCode).toBe(200);
    const MARCH = [
      { startsAt: '2099-03-20T13:00:00.000Z', endsAt: '2099-03-20T17:00:00.000Z' },
      { startsAt: '2099-03-21T13:00:00.000Z', endsAt: '2099-03-21T20:00:00.000Z' },
      { startsAt: '2099-03-22T14:00:00.000Z', endsAt: '2099-03-22T18:00:00.000Z' },
    ];
    expect(await shown(id)).toMatchObject({ source: 'explicit', days: MARCH, startDate: MARCH[0].startsAt, endDate: MARCH[2].endsAt });

    // Two hours later on the same day moves all of them two hours.
    await call(updateSale, { startDate: '2099-03-20T15:00:00.000Z' }, id);
    const later = MARCH.map((w) => ({ startsAt: new Date(Date.parse(w.startsAt) + 7200000).toISOString(), endsAt: new Date(Date.parse(w.endsAt) + 7200000).toISOString() }));
    expect(await shown(id)).toMatchObject({ source: 'explicit', days: later, startDate: later[0].startsAt, endDate: later[2].endsAt });

    // The start it has already changes nothing, and neither does a title.
    await call(updateSale, { startDate: later[0].startsAt, title: 'Same start' }, id);
    expect((await shown(id)).days).toEqual(later);
  });

  it('keep their clock when the new start is a day without a time', async () => {
    const id = await threeDays();
    expect((await call(updateSale, { startDate: '2099-02-27' }, id)).statusCode).toBe(200);
    const days = [day('2099-02-27 09:00-13:00'), day('2099-02-28 09:00-16:00'), day('2099-03-01 10:00-14:00')];
    expect(await shown(id)).toMatchObject({ source: 'explicit', days, startDate: days[0].startsAt, endDate: days[2].endsAt });
  });

  it('are refused instead of losing a day that no longer fits: 24 hours in the night the clocks go back', async () => {
    const id = (await call(createSale, { ...base, saleDays: [day('2099-02-20 09:00-13:00'), { startsAt: '2099-02-21T14:00:00.000Z', endsAt: '2099-02-22T14:00:00.000Z' }] })).body.id;
    const now = await shown(id);
    const res = await call(updateSale, { startDate: '2099-10-30T13:00:00.000Z' }, id); // the clocks go back on Nov 1
    expect([res.statusCode, res.body.code]).toEqual([400, 'SALE_DAYS_INVALID']);
    expect(await shown(id)).toEqual(now);
  });

  it('are not kept for a storefront', async () => {
    const made = await call(createSale, { ...base, saleType: 'RETAIL', startDate: new Date().toISOString(), saleDays: WEEKEND });
    expect(made.statusCode).toBe(201);
    expect(await shown(made.body.id)).toMatchObject({ source: 'single', isOngoing: true });

    const id = await threeDays();
    await call(updateSale, { saleType: 'RETAIL' }, id);
    expect(await shown(id)).toMatchObject({ source: 'single', isOngoing: true });
  });
});

describe('a storefront that becomes another kind of sale', () => {
  const NEW = { startDate: '2099-02-20T14:00:00.000Z', endDate: '2099-02-21T20:00:00.000Z' };

  it('is no longer always open, and has the dates it was given', async () => {
    const id = await stored({ saleType: 'RETAIL', isOngoing: true, status: 'PUBLISHED' });
    expect((await call(updateSale, { saleType: 'YARD', ...NEW }, id)).statusCode).toBe(200);
    expect(await shown(id)).toMatchObject({ isOngoing: false, ...NEW });
    expect(revalidated).toHaveBeenCalled();
  });

  it('can get hours per day in the same step', async () => {
    const id = await stored({ saleType: 'RETAIL', isOngoing: true, status: 'PUBLISHED' });
    expect((await call(updateSale, { saleType: 'YARD', saleDays: WEEKEND }, id)).statusCode).toBe(200);
    expect(await shown(id)).toMatchObject({ isOngoing: false, source: 'explicit', days: WEEKEND });
  });

  it.each([
    ['no dates', {}],
    ['the placeholder dates it had', { startDate: '2026-01-05T15:00:00.000Z', endDate: '2026-02-04T15:00:00.000Z' }],
    ['only a start', { startDate: '2026-01-06T15:00:00.000Z' }],
    ['dates that are over', { startDate: '2026-01-06T15:00:00.000Z', endDate: '2026-01-07T15:00:00.000Z' }],
  ])('is asked for dates while shoppers see it, given %s', async (_name, dates) => {
    const id = await stored({ saleType: 'RETAIL', isOngoing: true, status: 'PUBLISHED' });
    const res = await call(updateSale, { saleType: 'YARD', ...dates }, id);
    expect([res.statusCode, res.body.code]).toEqual([400, 'SALE_DATES_REQUIRED']);
    expect(await prisma.sale.findUnique({ where: { id } })).toMatchObject({ saleType: 'RETAIL', isOngoing: true });
  });

  it('as a draft without dates gets those of any new sale', async () => {
    const id = await stored({ saleType: 'RETAIL', isOngoing: true, status: 'DRAFT' });
    expect((await call(updateSale, { saleType: 'YARD' }, id)).statusCode).toBe(200);
    const row = (await prisma.sale.findUnique({ where: { id } }))!;
    expect(row.isOngoing).toBe(false);
    expect(Math.abs(row.startDate.getTime() - Date.now())).toBeLessThan(60000);
    expect(row.endDate.getTime() - row.startDate.getTime()).toBeGreaterThan(2.9 * 86400000);
  });

  it('stays always open while only its title changes', async () => {
    const id = await stored({ saleType: 'RETAIL', isOngoing: true, status: 'PUBLISHED' });
    expect((await call(updateSale, { title: 'Corner shop' }, id)).statusCode).toBe(200);
    expect(await prisma.sale.findUnique({ where: { id } })).toMatchObject({ title: 'Corner shop', saleType: 'RETAIL', isOngoing: true });
  });

  it('and was left always open before is put right once it gets dates; an imported venue is not touched', async () => {
    const id = await stored({ saleType: 'YARD', isOngoing: true, status: 'PUBLISHED' });
    await call(updateSale, { title: 'Yard' }, id);
    expect((await shown(id)).isOngoing).toBe(true);
    await call(updateSale, NEW, id);
    expect(await shown(id)).toMatchObject({ isOngoing: false, ...NEW });

    const venue = await stored({ saleType: 'FLEA_MARKET', isOngoing: true, status: 'PUBLISHED', sourceName: 'Foursquare' });
    await call(updateSale, NEW, venue);
    expect((await shown(venue)).isOngoing).toBe(true);
  });

  it('and a copy of a storefront is always open too', async () => {
    const id = await stored({ saleType: 'RETAIL', isOngoing: true, status: 'PUBLISHED' });
    expect((await call(cloneSale, {}, id)).body).toMatchObject({ saleType: 'RETAIL', isOngoing: true, status: 'DRAFT' });
  });
});
