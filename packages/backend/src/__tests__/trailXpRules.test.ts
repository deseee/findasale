/**
 * Security fixes (2026-11-04, findings #188/#189) with the game designer's locked trail XP rules:
 *   1. stop XP is a server constant of 3 (client baseXp ignored on addStop; legacy stop.baseXp ignored at check-in)
 *   2. minStopsRequired / maxStops clamped to 3..7 on create (maxStops >= minStopsRequired)
 *   3. the trail's organizer and their workspace team may check in but earn 0 XP and no completion bonus
 *   4. check-in refused for a stop of another trail (404), an inactive trail, a private trail (unless owner),
 *      and an impossible jump since the user's previous trail check-in (QR-scan speed thresholds)
 *   5. at most 150 trail XP per user per UTC day, and MONTHLY_XP_CAPS.TRAIL a month; past a cap check-ins still count but
 *      award 0
 * Plus the legit path: a normal shopper completing a 3-stop trail earns 3 + 3 + 3 + 40.
 *
 * The database is a small in-memory model; awardXp is recorded, not executed.
 */
export {};

type Row = Record<string, any>;
const db: {
  stops: Row[];
  trails: Row[];
  checkIns: Row[];
  points: Row[];
  completions: Row[];
  photos: Row[];
  organizers: Row[];
  teamUserIds: Set<string>;
} = { stops: [], trails: [], checkIns: [], points: [], completions: [], photos: [], organizers: [], teamUserIds: new Set() };

let clock = 0;
const mockPrisma: any = {
  trailStop: {
    findUnique: jest.fn(async ({ where }: any) => db.stops.find((s) => s.id === where.id) ?? null),
    create: jest.fn(async ({ data }: any) => { const row = { id: `stop${db.stops.length + 1}`, ...data }; db.stops.push(row); return row; }),
  },
  treasureTrail: {
    findUnique: jest.fn(async ({ where }: any) => {
      const t = db.trails.find((x) => x.id === where.id);
      return t ? { ...t, organizer: db.organizers.find((o) => o.id === t.organizerId) ?? null, stops: db.stops.filter((s) => s.trailId === t.id).map((s) => ({ order: s.order ?? 0 })) } : null;
    }),
    create: jest.fn(async ({ data }: any) => ({ id: 'new-trail', ...data, stops: [] })),
    update: jest.fn(async () => ({})),
  },
  organizer: {
    findUnique: jest.fn(async ({ where }: any) => {
      const o = db.organizers.find((x) => x.userId === where.userId);
      return o ? { id: o.id, sales: [{ id: 'sale1' }] } : null;
    }),
  },
  workspaceMember: {
    findFirst: jest.fn(async ({ where }: any) => (where.OR.some((c: any) => c.userId && db.teamUserIds.has(c.userId)) ? { id: 'wm1' } : null)),
  },
  trailCheckIn: {
    findUnique: jest.fn(async ({ where }: any) => {
      const k = where.trailId_stopId_userId;
      return db.checkIns.find((c) => c.trailId === k.trailId && c.stopId === k.stopId && c.userId === k.userId) ?? null;
    }),
    findFirst: jest.fn(async ({ where, orderBy }: any) => {
      const rows = db.checkIns.filter((c) => c.userId === where.userId && (!where.trailId || c.trailId === where.trailId));
      if (rows.length === 0) return null;
      const sorted = [...rows].sort((a, b) => a.checkedInAt - b.checkedInAt);
      return orderBy.checkedInAt === 'desc' ? sorted[sorted.length - 1] : sorted[0];
    }),
    findMany: jest.fn(async ({ where }: any) => db.checkIns.filter((c) => c.trailId === where.trailId && c.userId === where.userId)),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `ci${db.checkIns.length + 1}`, checkedInAt: new Date(Date.now() + clock++), ...data };
      db.checkIns.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data }: any) => Object.assign(db.checkIns.find((c) => c.id === where.id) as Row, data)),
  },
  pointsTransaction: {
    aggregate: jest.fn(async ({ where }: any) => ({
      _sum: {
        points: db.points
          .filter((p) => p.userId === where.userId && where.type.in.includes(p.type) && p.createdAt >= where.createdAt.gte)
          .reduce((s, p) => s + p.points, 0),
      },
    })),
  },
  trailCompletion: {
    findUnique: jest.fn(async ({ where }: any) => db.completions.find((c) => c.trailId === where.trailId_userId.trailId && c.userId === where.trailId_userId.userId) ?? null),
    create: jest.fn(async ({ data }: any) => { db.completions.push(data); return data; }),
  },
  trailPhoto: {
    findFirst: jest.fn(async ({ where }: any) => db.photos.find((p) => p.stopId === where.stopId && p.userId === where.userId) ?? null),
    create: jest.fn(async ({ data }: any) => { db.photos.push(data); return data; }),
  },
  user: { findUnique: jest.fn(async () => ({ guildXp: 500 })) },
};
/** One member's locked work runs one after the other, as with the advisory lock. */
let mockLock: Promise<unknown> = Promise.resolve();
const mockWithLock = (_userId: string, fn: (tx: any) => Promise<any>) => {
  const run = mockLock.then(() => fn(mockPrisma));
  mockLock = run.catch(() => undefined);
  return run;
};
jest.mock('../lib/prisma', () => ({ prisma: mockPrisma }));

const mockAwardXp = jest.fn(async (userId: string, type: string, points: number) => {
  db.points.push({ userId, type, points, createdAt: new Date() });
  return {};
});
let mockLeftThisMonth = Number.MAX_SAFE_INTEGER;
jest.mock('../services/xpService', () => ({
  checkMonthlyXpCap: jest.fn(async (_userId: string, type: string) => (type === 'TRAIL' ? mockLeftThisMonth : 0)),
  awardXp: (...a: any[]) => (mockAwardXp as any)(...a),
  awardCappedXp: (...a: any[]) => (mockAwardXp as any)(...a),
  XP_AWARDS: { ORG_TRAIL_COMPLETION: 15 },
  withUserXpLock: (userId: string, fn: any) => mockWithLock(userId, fn),
  spendXp: jest.fn(async () => true),
  getSpendableXp: jest.fn(async () => 500),
}));
jest.mock('../services/referralTrancheService', () => ({ referralTrancheService: { recordTrailCompletion: jest.fn(async () => undefined) } }));
jest.mock('../services/qrScanGuardService', () => ({ qrScanConfig: () => ({ maxSpeedMps: 70, minSpeedCheckDistanceM: 1000 }) }));
jest.mock('../lib/publicSaleGate', () => ({ GATE_ORGANIZER_SELECT: {}, gateSalesForViewer: jest.fn() }));
jest.mock('../lib/saleLocationPrivacy', () => ({ redactSaleLocation: jest.fn() }));

import { checkInAtStop, addStop, createTrail, estimatedTrailXp, getMyTrails, getTrail, listTrails, postStopPhoto } from '../controllers/trailController';

const HERE = { latitude: 42.2178, longitude: -85.8911 }; // Paw Paw, MI
const FAR = { latitude: 41.8781, longitude: -87.6298 }; // Chicago, ~170 km away

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = jest.fn((c: number) => { res.statusCode = c; return res; });
  res.json = jest.fn((b: unknown) => { res.body = b; return res; });
  return res;
};
const checkIn = async (userId: string, trailId: string, stopId: string, at = HERE) => {
  const res = makeRes();
  await checkInAtStop({ params: { trailId, stopId }, body: { ...at }, user: { id: userId } } as any, res);
  return res;
};
const pointsFor = (userId: string) => db.points.filter((p) => p.userId === userId).map((p) => `${p.type}:${p.points}`);

beforeEach(() => {
  jest.clearAllMocks();
  clock = 0;
  mockLeftThisMonth = Number.MAX_SAFE_INTEGER;
  db.stops = [
    { id: 's1', trailId: 't1', ...HERE, baseXp: 3, order: 0 },
    { id: 's2', trailId: 't1', ...HERE, baseXp: 3, order: 1 },
    { id: 's3', trailId: 't1', ...HERE, baseXp: 1000000, order: 2 }, // legacy row from before the clamp
    { id: 'other-stop', trailId: 't2', ...HERE, baseXp: 3, order: 0 },
  ];
  db.trails = [
    { id: 't1', organizerId: 'org1', userId: 'owner-user', minStopsRequired: 3, windowDays: 7, isActive: true, isPublic: true },
    { id: 't2', organizerId: 'org1', userId: 'owner-user', minStopsRequired: 3, windowDays: 7, isActive: true, isPublic: true },
    { id: 't-off', organizerId: 'org1', userId: 'owner-user', minStopsRequired: 3, windowDays: 7, isActive: false, isPublic: true },
    { id: 't-private', organizerId: 'org1', userId: 'owner-user', minStopsRequired: 3, windowDays: 7, isActive: true, isPublic: false },
  ];
  db.stops.push({ id: 'off-stop', trailId: 't-off', ...HERE, baseXp: 3 }, { id: 'priv-stop', trailId: 't-private', ...HERE, baseXp: 3 });
  db.checkIns = [];
  db.points = [];
  db.completions = [];
  db.photos = [];
  db.organizers = [{ id: 'org1', userId: 'owner-user' }];
  db.teamUserIds = new Set(['staff-user']);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('legit path', () => {
  it('a normal shopper completing a 3-stop trail earns 3 + 3 + 3 + 40', async () => {
    const r1 = await checkIn('shopper', 't1', 's1');
    const r2 = await checkIn('shopper', 't1', 's2');
    const r3 = await checkIn('shopper', 't1', 's3');
    expect([r1.body.xpAwarded, r2.body.xpAwarded, r3.body.xpAwarded]).toEqual([3, 3, 3]);
    expect(r3.body).toEqual(expect.objectContaining({ completionTriggered: true, completionBonusXp: 40 }));
    expect(pointsFor('shopper')).toEqual(['TRAIL_STOP_CHECKIN:3', 'TRAIL_STOP_CHECKIN:3', 'TRAIL_STOP_CHECKIN:3', 'TRAIL_COMPLETION:40']);
    expect(db.completions[0]).toEqual(expect.objectContaining({ completionBonusXp: 40, totalXpEarned: 49 }));
    // The organizer's per-completion reward goes to their account (never to the Organizer row id), as its own type.
    expect(pointsFor('owner-user')).toEqual(['ORG_TRAIL_COMPLETION:15']);
    expect(pointsFor('org1')).toEqual([]);
  });
});

describe('the XP shown before the walk', () => {
  it('is what a shopper is paid for walking the whole trail, whether it has more stops than it takes to finish or not', async () => {
    for (const [trailId, minStopsRequired, stops] of [['t1', 3, 3], ['t1', 3, 5], ['t1', 5, 5], ['t1', 5, 4]] as const) {
      db.checkIns = []; db.points = []; db.completions = [];
      db.trails.find((t) => t.id === trailId)!.minStopsRequired = minStopsRequired;
      db.stops = Array.from({ length: stops }, (_, i) => ({ id: `w${i}`, trailId, ...HERE, baseXp: 3, order: i }));
      for (const stop of db.stops) await checkIn('shopper', trailId, stop.id);
      const paid = db.points.filter((p) => p.userId === 'shopper').reduce((sum, p) => sum + p.points, 0);
      expect([stops, minStopsRequired, estimatedTrailXp(stops, minStopsRequired)]).toEqual([stops, minStopsRequired, paid]);
    }
    expect(estimatedTrailXp(3, 3)).toBe(49);
  });

  it('comes with every trail that is listed or opened, and each stop says 3', async () => {
    const trail = { id: 't1', isPublic: true, minStopsRequired: 3, organizer: null, sale: null, stops: [{ id: 's1', baseXp: 1000000 }, { id: 's2', baseXp: 3 }, { id: 's3', baseXp: 3 }] };
    mockPrisma.treasureTrail.findMany = jest.fn(async () => [trail]);
    mockPrisma.treasureTrail.count = jest.fn(async () => 1);
    mockPrisma.treasureTrail.findUnique.mockResolvedValueOnce(trail);
    const open = async (handler: any) => {
      const res = makeRes();
      await handler({ params: { trailId: 't1' }, query: {}, user: { id: 'shopper' } }, res);
      return res.body;
    };
    expect((await open(listTrails)).trails[0].estimatedXp).toBe(49);
    expect(await open(getMyTrails)).toMatchObject({ total: 1, trails: [{ estimatedXp: 49 }] });
    const opened = await open(getTrail);
    expect(opened.estimatedXp).toBe(49);
    expect(opened.stops.map((stop: Row) => stop.baseXp)).toEqual([3, 3, 3]);
  });
});

describe('a completion that failed after its last check-in', () => {
  const failOnce = () => mockPrisma.trailCompletion.create.mockRejectedValueOnce(new Error('connection lost'));

  it('is made up for by the next try, and paid once', async () => {
    await checkIn('shopper', 't1', 's1');
    await checkIn('shopper', 't1', 's2');
    failOnce();
    expect((await checkIn('shopper', 't1', 's3')).statusCode).toBe(500);
    expect(db.checkIns).toHaveLength(3); // the check-in itself was stored
    expect(db.completions).toHaveLength(0);

    const again = await checkIn('shopper', 't1', 's3');
    expect(again.statusCode).toBe(200);
    expect(again.body).toEqual({ xpAwarded: 0, completionTriggered: true, completionBonusXp: 40, totalXpAtStop: 0 });
    expect(db.completions[0]).toEqual(expect.objectContaining({ completionBonusXp: 40, totalXpEarned: 49 }));

    for (const stop of ['s1', 's3']) expect((await checkIn('shopper', 't1', stop)).statusCode).toBe(409);
    expect(db.checkIns).toHaveLength(3);
    expect(db.completions).toHaveLength(1);
    expect(pointsFor('shopper')).toEqual(['TRAIL_STOP_CHECKIN:3', 'TRAIL_STOP_CHECKIN:3', 'TRAIL_STOP_CHECKIN:3', 'TRAIL_COMPLETION:40']);
    expect(pointsFor('owner-user')).toEqual(['ORG_TRAIL_COMPLETION:15']);
  });

  it('two tries at the same moment pay it once', async () => {
    for (const stop of ['s1', 's2']) await checkIn('shopper', 't1', stop);
    failOnce();
    await checkIn('shopper', 't1', 's3');
    const tries = await Promise.all([checkIn('shopper', 't1', 's3'), checkIn('shopper', 't1', 's3')]);
    expect(tries.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    expect(pointsFor('shopper').filter((paid) => paid.startsWith('TRAIL_COMPLETION'))).toEqual(['TRAIL_COMPLETION:40']);
  });

  it('a repeat before the trail is done stays a 409', async () => {
    await checkIn('shopper', 't1', 's1');
    const again = await checkIn('shopper', 't1', 's1');
    expect(again.statusCode).toBe(409);
    expect(again.body).toEqual({ message: 'Already checked in at this stop.' });
    expect(db.completions).toHaveLength(0);
  });
});

describe('rule 1: stop XP is a server constant of 3', () => {
  it('addStop ignores a client baseXp', async () => {
    const res = makeRes();
    await addStop({ params: { trailId: 't1' }, body: { stopName: 'Diner', latitude: '42.2', longitude: '-85.9', baseXp: 1000000 }, user: { id: 'owner-user' } } as any, res);
    expect(res.statusCode).toBe(201);
    expect(mockPrisma.trailStop.create.mock.calls[0][0].data.baseXp).toBe(3);
  });

  it('a legacy stop row holding a huge baseXp still pays 3', async () => {
    const res = await checkIn('shopper', 't1', 's3');
    expect(res.body.xpAwarded).toBe(3);
    expect(db.checkIns[0].baseXpAwarded).toBe(3);
  });
});

describe('rule 2: stop counts clamped to 3..7', () => {
  const create = async (body: Record<string, unknown>) => {
    const res = makeRes();
    await createTrail({ body: { saleId: 'sale1', name: 'Trail', ...body }, user: { id: 'owner-user' } } as any, res);
    return mockPrisma.treasureTrail.create.mock.calls.at(-1)[0].data;
  };
  it('clamps out-of-range values and keeps maxStops >= minStopsRequired', async () => {
    expect(await create({ minStopsRequired: 1, maxStops: 50 })).toEqual(expect.objectContaining({ minStopsRequired: 3, maxStops: 7 }));
    expect(await create({ minStopsRequired: 6, maxStops: 4 })).toEqual(expect.objectContaining({ minStopsRequired: 6, maxStops: 6 }));
    expect(await create({})).toEqual(expect.objectContaining({ minStopsRequired: 3, maxStops: 7 }));
  });
});

describe("rule 3: the trail's organizer and team earn nothing", () => {
  it('the owner can check in and complete but earns 0 XP and no bonus, and no organizer reward fires', async () => {
    for (const s of ['s1', 's2', 's3']) {
      const res = await checkIn('owner-user', 't1', s);
      expect(res.statusCode).toBe(200);
      expect(res.body.xpAwarded).toBe(0);
    }
    expect(db.checkIns.map((c) => c.baseXpAwarded)).toEqual([0, 0, 0]);
    expect(db.completions[0]).toEqual(expect.objectContaining({ completionBonusXp: 0, totalXpEarned: 0 }));
    expect(mockAwardXp).not.toHaveBeenCalled();
  });

  it("a member of the organizer's workspace team earns 0 XP", async () => {
    const res = await checkIn('staff-user', 't1', 's1');
    expect(res.statusCode).toBe(200);
    expect(res.body.xpAwarded).toBe(0);
    expect(mockAwardXp).not.toHaveBeenCalled();
  });
});

describe('rule 4: check-in guards', () => {
  it('refuses a stop that belongs to another trail (404, nothing recorded)', async () => {
    const res = await checkIn('shopper', 't1', 'other-stop');
    expect(res.statusCode).toBe(404);
    expect(db.checkIns).toHaveLength(0);
    expect(mockAwardXp).not.toHaveBeenCalled();
  });

  it('refuses an inactive trail', async () => {
    const res = await checkIn('shopper', 't-off', 'off-stop');
    expect(res.statusCode).toBe(400);
    expect(db.checkIns).toHaveLength(0);
  });

  it('refuses a private trail for a shopper but lets the owner walk it', async () => {
    expect((await checkIn('shopper', 't-private', 'priv-stop')).statusCode).toBe(404);
    const owner = await checkIn('owner-user', 't-private', 'priv-stop');
    expect(owner.statusCode).toBe(200);
    expect(owner.body.xpAwarded).toBe(0);
  });

  it('refuses an impossible jump since the previous trail check-in', async () => {
    db.stops.push({ id: 'far-stop', trailId: 't2', ...FAR, baseXp: 3 });
    expect((await checkIn('shopper', 't1', 's1')).statusCode).toBe(200);
    const res = await checkIn('shopper', 't2', 'far-stop', FAR); // ~170 km a moment later
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('IMPLAUSIBLE_MOVEMENT');
    expect(db.checkIns).toHaveLength(1);
  });
});

describe('rule 5: 150 trail XP per UTC day', () => {
  it('awards only what is left of the cap, then 0, while check-ins still count toward completion', async () => {
    db.points.push({ userId: 'shopper', type: 'TRAIL_COMPLETION', points: 146, createdAt: new Date() });
    const r1 = await checkIn('shopper', 't1', 's1');
    const r2 = await checkIn('shopper', 't1', 's2');
    const r3 = await checkIn('shopper', 't1', 's3');
    expect([r1.body.xpAwarded, r2.body.xpAwarded, r3.body.xpAwarded]).toEqual([3, 1, 0]);
    expect(r3.body.completionTriggered).toBe(true);
    expect(r3.body.completionBonusXp).toBe(0);
    expect(db.completions).toHaveLength(1);
    const today = db.points.filter((p) => p.userId === 'shopper').reduce((s, p) => s + p.points, 0);
    expect(today).toBe(150);
  });

  it('check-ins at the same moment share one cap, and the last two stops complete the trail once', async () => {
    db.points.push({ userId: 'shopper', type: 'TRAIL_COMPLETION', points: 146, createdAt: new Date() });
    const results = await Promise.all(['s1', 's2', 's3'].map((stop) => checkIn('shopper', 't1', stop)));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(db.points.filter((p) => p.userId === 'shopper').reduce((sum, p) => sum + p.points, 0)).toBe(150);
    expect(db.completions).toHaveLength(1);
    expect(results.filter((r) => r.body.completionTriggered)).toHaveLength(1);
    expect(pointsFor('owner-user')).toEqual(['ORG_TRAIL_COMPLETION:15']);
  });

  it('two uploads of a stop photo at the same moment pay once', async () => {
    await checkIn('shopper', 't1', 's1');
    const post = async () => {
      const res = makeRes();
      await postStopPhoto({ params: { trailId: 't1', stopId: 's1' }, body: { cloudinaryUrl: 'u', cloudinaryId: 'c' }, user: { id: 'shopper' } } as any, res);
      return res;
    };
    const [first, second] = await Promise.all([post(), post()]);
    expect([first.statusCode, second.statusCode]).toEqual([201, 409]);
    expect(first.body.xpAwarded).toBe(2);
    expect(pointsFor('shopper')).toEqual(['TRAIL_STOP_CHECKIN:3', 'TRAIL_STOP_CHECKIN:2']);
  });

  it('the monthly limit holds the same way: what is left is paid, and the trail still completes', async () => {
    mockLeftThisMonth = 2;
    const r1 = await checkIn('shopper', 't1', 's1');
    mockLeftThisMonth = 0;
    const r2 = await checkIn('shopper', 't1', 's2');
    const r3 = await checkIn('shopper', 't1', 's3');
    expect([r1.body.xpAwarded, r2.body.xpAwarded, r3.body.xpAwarded]).toEqual([2, 0, 0]);
    expect(r3.body).toMatchObject({ completionTriggered: true, completionBonusXp: 0 });
  });

  it('XP earned before today does not count against the cap', async () => {
    db.points.push({ userId: 'shopper', type: 'TRAIL_COMPLETION', points: 500, createdAt: new Date(Date.now() - 2 * 86400000) });
    const res = await checkIn('shopper', 't1', 's1');
    expect(res.body.xpAwarded).toBe(3);
  });
});
