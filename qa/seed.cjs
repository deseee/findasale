// Own small data set for the PR 130 check. Invented people and places only.
const { createRequire } = require('module');
const path = require('path');
const fromBackend = createRequire(path.resolve('packages/backend/package.json'));
const { PrismaClient } = fromBackend('@prisma/client');
const bcrypt = fromBackend('bcryptjs');
const sharp = fromBackend('sharp');
if (!/@localhost:5432\/findasale_test$/.test(process.env.DATABASE_URL || '')) throw new Error('refusing: not the CI database');
const db = new PrismaClient();
const H = 3600000;
const t = (hours) => new Date(Date.now() + hours * H);
const photo = (n) => `https://res.cloudinary.com/qa/image/upload/v1/findasale/${n}.jpg`;
/** The day `n` days from now in Detroit, "2027-01-09". All of them are before the clocks change in March (UTC-5). */
const day = (n) => new Date(Date.now() + n * 24 * H).toLocaleDateString('en-CA', { timeZone: 'America/Detroit' });
const at = (n, clock) => new Date(`${day(n)}T${clock}-05:00`);

(async () => {
  const hash = await bcrypt.hash('Qa-Release-Check-1', 8);
  const user = (key, name, extra = {}) =>
    db.user.create({
      data: {
        id: `qa-${key}`, email: `qa-${key}@example.com`, name, password: hash, emailVerified: true, emailVerifiedAt: new Date(),
        ageVerifiedAt: new Date(), referralCode: `QA${key.replace(/-/g, '').toUpperCase()}`, createdAt: t(-24 * 90), ...extra,
      },
    });
  const organizer = async (key, name, tier) => {
    await user(key, name, { role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] });
    return db.organizer.create({
      data: {
        id: `qa-org-${key}`, userId: `qa-${key}`, businessName: `${name} Sales`, address: '100 Sample St, Grand Rapids, MI 49503', createdAt: t(-24 * 90),
        subscriptionTier: tier, timezone: 'America/Detroit', onboardingComplete: true, claimStatus: 'CLAIMED',
      },
    });
  };
  const sale = (id, org, title, extra = {}) =>
    db.sale.create({
      data: {
        id: `cqa${id}`.padEnd(25, '0'), organizerId: org.id, title, description: `${title}. Furniture, tools and kitchenware from one household.`,
        startDate: at(12, '09:00:00'), endDate: at(13, '15:00:00'), address: '100 Sample St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: 42.9634, lng: -85.6681,
        status: 'PUBLISHED', publishedAt: t(-48), photoUrls: [photo('seed1'), photo('seed2'), photo('seed3')], saleType: 'ESTATE', saleSubtype: 'estate', ...extra,
      },
    });
  // One organizer for every width and theme, so the sales of each can be counted.
  let first;
  for (const n of [1, 2, 3, 4]) {
    const o = await organizer(`org${n}`, `Orla Organizer ${n}`, 'TEAMS');
    first = first || o;
    // Hours in the evening: 7 PM in Detroit is midnight UTC, and the seconds are odd on purpose.
    const evenings = { 1: [at(12, '18:30:17'), at(12, '23:15:43')], 2: [at(12, '19:00:00'), at(12, '22:00:00')], 3: [at(12, '19:00:00'), at(13, '19:00:00')], 4: [at(12, '17:00:00'), at(14, '01:30:00')] };
    await sale(`evening${n}`, o, `Evening Lantern Sale ${n}`, { startDate: evenings[n][0], endDate: evenings[n][1] });
    const e = await sale(`evedays${n}`, o, `Two Evenings Sale ${n}`, { startDate: at(12, '18:00:00'), endDate: at(14, '00:30:00') });
    await db.saleDay.createMany({ data: [{ saleId: e.id, startsAt: at(12, '18:00:00'), endsAt: at(12, '22:00:00') }, { saleId: e.id, startsAt: at(13, '19:00:00'), endsAt: at(14, '00:30:00') }] });
  }
  // For the half-made sales: accounts without any sale.
  for (const n of [1, 2, 3, 4, 5]) await organizer(`draft${n}`, `Dora Draft ${n}`, 'TEAMS');
  // Storefronts.
  const simple = await organizer('simple', 'Simon Simple', 'SIMPLE');
  await sale('simplesale', simple, 'Cedar Court Garage Sale', { saleType: 'YARD', saleSubtype: 'yard' });
  const teams = await organizer('teams', 'Tess Teams', 'TEAMS');
  for (const n of [1, 2]) await sale(`teamssale${n}`, teams, `Birch Lane Estate Sale ${n}`);
  const shop = { saleType: 'RETAIL', saleSubtype: 'storefront', isOngoing: true, startDate: t(-24 * 40), endDate: t(-24 * 10) };
  for (const [key, name, tier] of [['oldshop', 'Olga Oldshop', 'SIMPLE'], ['proshop', 'Perry Proshop', 'PRO']]) await sale(key, await organizer(key, name, tier), `${name.split(' ')[0]}'s Corner Shop`, shop);
  // Shoppers: earned far more than they have left to spend.
  await user('spent', 'Sally Spent', { explorerRank: 'RANGER', guildXp: 120, lifetimeXpEarned: 2500 });
  await user('gmspent', 'Gus Spent', { explorerRank: 'GRANDMASTER', guildXp: 300, lifetimeXpEarned: 12600 });
  await user('plain', 'Nora New');
  await user('climb', 'Cleo Climb', { explorerRank: 'SCOUT', guildXp: 1300, lifetimeXpEarned: 1300 });
  await user('fell', 'Fay Fell', { explorerRank: 'RANGER', guildXp: 50, lifetimeXpEarned: 1800 });

  const colours = ['#7a4b2a', '#2f5d50', '#44507a', '#8a6d1f', '#6b2f4f'];
  for (let i = 1; i <= 5; i++) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"><rect width="1200" height="900" fill="${colours[i - 1]}"/><text x="600" y="540" font-size="320" font-family="DejaVu Sans, Arial" fill="#fff" text-anchor="middle">${i}</text></svg>`;
    const file = sharp(Buffer.from(svg)).jpeg({ quality: 80 });
    await file.clone().toFile(`qa/out/uploads/seed${i}.jpg`);
    await file.clone().toFile(`qa/out/photo-${i}.jpg`);
  }
  await db.item.create({ data: { id: 'qa-lamp', title: 'Brass Desk Lamp', description: 'Good condition.', saleId: 'cqateamssale1'.padEnd(25, '0'), organizerId: teams.id, price: 45, category: 'Furniture', condition: 'GOOD', photoUrls: [photo('seed4')], draftStatus: 'PUBLISHED', embedding: [], createdAt: t(-24) } });
  // One of the two shops has something to sell, the other is empty.
  await db.item.create({ data: { id: 'qa-clock', title: 'Oak Wall Clock', description: 'Runs well.', saleId: 'cqaproshop'.padEnd(25, '0'), organizerId: 'qa-org-proshop', price: 60, category: 'Furniture', condition: 'GOOD', photoUrls: [photo('seed5')], draftStatus: 'PUBLISHED', embedding: [], createdAt: t(-24) } });
  console.log('seeded', await db.user.count(), 'users', await db.sale.count(), 'sales');
  await db.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
