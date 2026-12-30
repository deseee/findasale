// Own small data set for the QA run. Invented people and places only.
const { createRequire } = require('module');
const path = require('path');
const fromBackend = createRequire(path.resolve('packages/backend/package.json'));
const { PrismaClient } = fromBackend('@prisma/client');
const bcrypt = fromBackend('bcryptjs');
if (!/@localhost:5432\/findasale_test$/.test(process.env.DATABASE_URL || '')) throw new Error('refusing: not the CI database');
const db = new PrismaClient();
const H = 3600000;
const now = Date.now();
const t = (hours) => new Date(now + hours * H);
const PASSWORD = 'Qa-Release-Check-1';
const LAT = 42.9634, LNG = -85.6681;

(async () => {
  const hash = await bcrypt.hash(PASSWORD, 8);
  const user = (key, name, extra = {}) =>
    db.user.create({
      data: {
        id: `qa-${key}`, email: `qa-${key}@example.com`, name, password: hash, emailVerified: true, emailVerifiedAt: new Date(),
        ageVerifiedAt: new Date(), referralCode: `QA${key.replace(/-/g, '').toUpperCase()}`, createdAt: t(-24 * 90), ...extra,
      },
    });
  const paid = { huntPassActive: true, huntPassExpiry: t(24 * 20), huntPassBillingProcessor: 'square', huntPassSquareCustomerId: 'qa-cust', huntPassSquareCardId: 'qa-card' };
  await user('new', 'Nora New');
  await user('scout', 'Sam Scout', { explorerRank: 'SCOUT', guildXp: 700, lifetimeXpEarned: 700 });
  await user('ranger', 'Rita Ranger', { explorerRank: 'RANGER', guildXp: 2500, lifetimeXpEarned: 2500 });
  await user('sage', 'Seth Sage', { explorerRank: 'SAGE', guildXp: 6000, lifetimeXpEarned: 6000 });
  await user('payer', 'Paula Payer', { ...paid, guildXp: 120, lifetimeXpEarned: 120 });
  await user('gm', 'Gina Master', { explorerRank: 'GRANDMASTER', guildXp: 12500, lifetimeXpEarned: 12500 });
  await user('gmspent', 'Gus Spent', { explorerRank: 'GRANDMASTER', guildXp: 3000, lifetimeXpEarned: 12600 });
  await user('gmpay', 'Greg Payer', { ...paid, explorerRank: 'GRANDMASTER', guildXp: 13000, lifetimeXpEarned: 13000 });
  await user('gmtrial', 'Greta Trial', { explorerRank: 'GRANDMASTER', guildXp: 12800, lifetimeXpEarned: 12800, huntPassActive: true, huntPassExpiry: t(24 * 5) });
  await user('gmfraud', 'Fred Flagged', { explorerRank: 'GRANDMASTER', guildXp: 12600, lifetimeXpEarned: 12600, fraudSuspect: true });
  await user('crosser', 'Carl Crosser', { explorerRank: 'SAGE', guildXp: 11997, lifetimeXpEarned: 11997 });
  await user('xpday', 'Dana Daily', { guildXp: 40 });
  await user('xppass', 'Pat Pass', { ...paid, guildXp: 40 });
  await user('xpmonth', 'Mona Monthly', { guildXp: 140 });
  await user('xpviews', 'Vera Viewer');
  await user('station', 'Stan Station');
  await user('rsvp', 'Rory Going');
  await user('rsvppass', 'Penny Going', { ...paid });
  // For the boards: one member in good standing and one flagged, one suspended and one deleted, all at the top.
  const shown = { notificationPrefs: { showNameInGoingList: true }, explorerRank: 'GRANDMASTER', ...paid };
  await user('bdgood', 'Bonnie Board', { ...shown, guildXp: 21001, lifetimeXpEarned: 21001 });
  await user('bdflag', 'Flora Flagged', { ...shown, guildXp: 21002, lifetimeXpEarned: 21002, fraudSuspect: true });
  await user('bdsusp', 'Sully Suspended', { ...shown, guildXp: 21003, lifetimeXpEarned: 21003, suspendedAt: t(-30), suspendReason: 'COLLUSION_SUSPECT' });
  await user('bddel', 'Delia Deleted', { ...shown, guildXp: 21004, lifetimeXpEarned: 21004, deletedAt: t(-30) });
  for (const n of [1, 2, 3, 4, 5, 6]) await user(`line${n}`, `Line Shopper ${n}`);
  await user('admin', 'Ada Admin', { role: 'ADMIN', roles: ['USER', 'ADMIN'] });

  const organizer = async (key, name, tier, extra = {}) => {
    await user(key, name, { role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] });
    return db.organizer.create({
      data: {
        id: `qa-org-${key}`, userId: `qa-${key}`, businessName: `${name} Sales`, address: '100 Sample St, Grand Rapids, MI 49503',
        subscriptionTier: tier, timezone: 'America/Detroit', onboardingComplete: true, claimStatus: 'CLAIMED', ...extra,
      },
    });
  };
  const pro = await organizer('pro', 'Olive Pro', 'PRO');
  const up = await organizer('simpleup', 'Uma Upgraded', 'SIMPLE');
  const simple = await organizer('simple', 'Simon Simple', 'SIMPLE');

  await user('team', 'Terry Team');
  await db.organizerWorkspace.create({
    data: {
      id: 'qa-ws', name: 'Olive Pro Workspace', slug: 'qa-olive-pro', ownerId: pro.id,
      members: { create: [{ userId: 'qa-team', role: 'MEMBER', acceptedAt: t(-240) }] },
    },
  });

  const sale = (id, org, title, extra = {}) =>
    db.sale.create({
      data: {
        id, organizerId: org.id, title, description: `${title}. Furniture, tools and kitchenware from one household.`,
        startDate: t(-3), endDate: t(6), address: '100 Sample St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: LAT, lng: LNG,
        status: 'PUBLISHED', publishedAt: t(-48), photoUrls: ['https://res.cloudinary.com/demo/qa-sale.jpg'], ...extra,
      },
    });
  const upgraded = { purchaseModel: 'ALA_CARTE', alaCarte: true, alaCarteFeePaid: true };
  await sale('cqaline000000000000000000', pro, 'Maple Street Estate Sale', { startDate: t(0.5), endDate: t(8) });
  await sale('cqalineup0000000000000000', up, 'Harbor Road Tag Sale', { ...upgraded, startDate: t(0.5), endDate: t(8) });
  await sale('cqalinenoup00000000000000', up, 'Birch Lane Yard Sale');
  await sale('cqasimple0000000000000000', simple, 'Cedar Court Garage Sale');
  // Two-day sale: day one closed three hours ago, day two opens in twenty hours.
  await sale('cqalinedays00000000000000', pro, 'Elm Avenue Two Day Sale', { startDate: t(-9), endDate: t(28) });
  await db.saleDay.createMany({ data: [
    { saleId: 'cqalinedays00000000000000', startsAt: t(-9), endsAt: t(-3) },
    { saleId: 'cqalinedays00000000000000', startsAt: t(20), endsAt: t(28) },
  ] });
  await sale('cqalineover00000000000000', pro, 'Oak Hill Estate Sale', { startDate: t(-8), endDate: t(-1) });
  for (const n of [1, 2, 3, 4]) await sale(`cqaxp${n}0000000000000000000`, simple, `Pine Street Sale ${n}`);
  for (let n = 10; n < 24; n++) await sale(`cqarsvp${n}${'0'.repeat(16)}`, simple, `Walnut Street Sale ${n}`);
  await sale('cqamain000000000000000000', pro, 'Willow Farm Estate Sale', { startDate: t(-3), endDate: t(48) });
  await sale('cqadraft00000000000000000', pro, 'Draft Sale', { status: 'DRAFT', publishedAt: null, startDate: t(48), endDate: t(56) });

  const item = (id, title, extra = {}) =>
    db.item.create({
      data: {
        id, title, description: `${title} in good condition.`, saleId: 'cqamain000000000000000000', organizerId: pro.id, price: 45, category: 'Furniture', condition: 'GOOD',
        photoUrls: ['https://res.cloudinary.com/demo/qa-item.jpg'], draftStatus: 'PUBLISHED', embedding: [], createdAt: t(-24), ...extra,
      },
    });
  await item('qa-lamp', 'Brass Desk Lamp');
  await item('qa-lot-ok', 'Blue Willow Dinner Plates', { quantity: 8, userEditedFields: ['quantity'] });
  await item('qa-lot-old', 'Vintage Drill Bits', { quantity: 5, createdAt: new Date('2026-06-01T12:00:00Z') });
  await item('qa-lot-photo', 'Grouped Photo Vases', { quantity: 4, isSet: true });
  await item('qa-lot-one', 'Oak Side Chair', { quantity: 1 });
  await item('qa-kit-a', 'Garden Trowel', { price: 6, stockTotal: 9 });
  await item('qa-kit-b', 'Pruning Shears', { price: 9, stockTotal: 9 });
  await item('qa-kit-hidden', 'Hidden Brass Sprayer', { price: 12, isActive: false, stockTotal: 9 });
  await item('qa-kit-held', 'Held Copper Watering Can', { price: 800, rarity: 'LEGENDARY', isLegendary: true, stockTotal: 9, createdAt: new Date() });
  await item('qa-kit-draft', 'Draft Seed Tin', { price: 4, draftStatus: 'DRAFT', stockTotal: 9 });
  await item('qa-kit', 'Gardener Starter Kit', { listingType: 'KIT', price: 30 });
  await item('qa-kit2', 'Mixed Shed Kit', { listingType: 'KIT', price: 40 });
  const part = (kitItemId, componentItemId, quantity) => db.itemKitComponent.create({ data: { kitItemId, componentItemId, quantity } });
  await part('qa-kit', 'qa-kit-a', 1);
  await part('qa-kit', 'qa-kit-b', 2);
  await part('qa-kit2', 'qa-kit-a', 1);
  await part('qa-kit2', 'qa-kit-hidden', 1);
  await part('qa-kit2', 'qa-kit-held', 1);
  await part('qa-kit2', 'qa-kit-draft', 2);
  // For the early access journey: drafts the organizer publishes or switches in the browser.
  await item('qa-draft-gold', 'Gold Pocket Watch', { draftStatus: 'DRAFT', price: 650, createdAt: new Date() });
  await item('qa-switch', 'Signed Studio Vase', { price: 60 });
  await item('qa-rare', 'Rare Silver Teapot', { price: 250, rarity: 'RARE', createdAt: new Date() });
  await item('qa-auction', 'Live Auction Clock', { price: 80, listingType: 'AUCTION', auctionStartPrice: 80, currentBid: 90, auctionEndTime: t(20) });

  // This month's visit XP for the member who is at the monthly limit.
  await db.pointsTransaction.createMany({ data: Array.from({ length: 20 }, (_, i) => ({
    userId: 'qa-xpmonth', type: 'VISIT', points: 5, saleId: null, description: 'Visited a sale', createdAt: new Date(Math.min(now - (i + 25) * H, now - 25 * H)),
  })) });
  const isoWeek = (date) => { const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())); d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7)); return `${d.getUTCFullYear()}-W${String(Math.ceil(((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7)).padStart(2, '0')}`; };
  let place = 0;
  for (const k of ['bdgood', 'bdflag', 'bdsusp', 'bddel']) {
    place += 1;
    await db.visitStreak.create({ data: { userId: `qa-${k}`, currentStreak: 30 + place, longestStreak: 40 + place, lastVisitWeek: isoWeek(new Date()) } });
    await db.pointsTransaction.create({ data: { userId: `qa-${k}`, type: 'PURCHASE', points: 9000 + place, description: 'Bought at a sale', createdAt: new Date(Math.max(now - 48 * H, Date.UTC(new Date().getUTCFullYear(), 0, 1) + 60000)) } });
  }
  await require('./photos.cjs')();
  console.log('seeded', await db.user.count(), 'users', await db.sale.count(), 'sales', await db.item.count(), 'items');
  await db.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
