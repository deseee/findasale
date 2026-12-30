// Sellers, shoppers and purchases for the returns journey. Runs after qa/seed.cjs; all addresses end at qa/standin.cjs.
const path = require('path');
const { createRequire } = require('module');
const fromBackend = createRequire(path.resolve('packages/backend/package.json'));
const { PrismaClient } = fromBackend('@prisma/client');
const bcrypt = fromBackend('bcryptjs');
if (!/@localhost:5432\/findasale_test$/.test(process.env.DATABASE_URL || '')) throw new Error('refusing: not the CI database');
const db = new PrismaClient();
const D = 24 * 3600000, t = (d) => new Date(Date.now() + d * D);
(async () => {
  const hash = await bcrypt.hash('Qa-Release-Check-1', 8);
  const user = (key, name, extra = {}) => db.user.create({ data: { id: `qa-${key}`, email: `qa-${key}@qa-standin.app`, name, password: hash, emailVerified: true, emailVerifiedAt: new Date(), ageVerifiedAt: new Date(), referralCode: `QA${key.toUpperCase()}`, createdAt: t(-90), ...extra } });
  const organizer = async (key, name, extra = {}) => {
    await user(key, name, { role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] });
    await db.organizer.create({ data: { id: `qa-org-${key}`, userId: `qa-${key}`, businessName: `${name} Sales`, address: '100 Sample St, Grand Rapids, MI 49503', createdAt: t(-90), subscriptionTier: 'TEAMS', timezone: 'America/Detroit', onboardingComplete: true, claimStatus: 'CLAIMED', ...extra } });
  };
  const sale = (key, org, title, from, to, extra = {}) => db.sale.create({ data: { id: `cqa${key}`.padEnd(25, '0'), organizerId: `qa-org-${org}`, title, description: title, startDate: t(from), endDate: t(to), address: '100 Sample St', city: 'Grand Rapids', state: 'MI', zip: '49503', lat: 42.9634, lng: -85.6681, status: to < 0 && !extra.isOngoing ? 'ENDED' : 'PUBLISHED', publishedAt: t(from - 5), photoUrls: [], saleType: 'ESTATE', saleSubtype: 'estate', ...extra } });
  for (const n of [1, 2, 3, 4]) {
    await organizer(`seller${n}`, `Selma Seller ${n}`); await organizer(`other${n}`, `Otto Other ${n}`); await organizer(`gone${n}`, `Listed Only ${n}`, { isClaimed: false });
    await user(`buyer${n}`, `Bella Buyer ${n}`);
    const s = {
      open: await sale(`rtopen${n}`, `seller${n}`, `Lilac Lane Estate Sale ${n}`, -1, 1),
      stale: await sale(`rtstale${n}`, `seller${n}`, `Poplar Court Estate Sale ${n}`, -1, 1),
      over: await sale(`rtover${n}`, `seller${n}`, `Quarry Road Estate Sale ${n}`, -12, -10),
      late: await sale(`rtlate${n}`, `seller${n}`, `Orchard Hill Auction ${n}`, -6, -5),
      long: await sale(`rtlong${n}`, `seller${n}`, `Heron Pond Estate Sale ${n}`, -5, -2.5, { returnWindowHours: 72 }),
      shop: await sale(`rtshop${n}`, `seller${n}`, `Selma's Corner Shop ${n}`, -40, -10, { saleType: 'RETAIL', saleSubtype: 'storefront', isOngoing: true, status: 'PUBLISHED' }),
      gone: await sale(`rtgone${n}`, `gone${n}`, `Unclaimed Attic Sale ${n}`, -1, 1),
      other: await sale(`rtother${n}`, `other${n}`, `Otto's Barn Sale ${n}`, -1, 1),
    };
    const buy = async (key, title, on, ago, extra = {}, price = 40) => {
      await db.item.create({ data: { id: `qa-rt-${key}${n}`, title, description: title, saleId: on.id, organizerId: on.organizerId, price, category: 'Furniture', condition: 'GOOD', photoUrls: [], status: 'SOLD', draftStatus: 'PUBLISHED', embedding: [] } });
      await db.purchase.create({ data: { id: `qa-rtbuy-${key}${n}`, amount: price, platformFeeAmount: Math.round(price * 8) / 100, status: 'PAID', userId: `qa-buyer${n}`, itemId: `qa-rt-${key}${n}`, saleId: on.id, processor: 'SQUARE', squarePaymentId: `qa-rtpay-${key}${n}`, createdAt: t(-ago), ...extra } });
    };
    // One of the orders still has to be handed over, so the Orders badge has a number of its own before any return.
    await buy('one', `Oak Rocking Chair ${n}`, s.open, 0.2, { deliveryMethod: 'LOCAL_PICKUP' }, 120);
    const cart = { squarePaymentId: `qa-rtpay-cart${n}` };
    await buy('vase', `Blue Glass Vase ${n}`, s.open, 0.1, cart, 18);
    await buy('brass', `Brass Candle Holders ${n}`, s.open, 0.1, cart, 26.5);
    await buy('linen', `Linen Tablecloth With Twelve Hand Embroidered Napkins And A Matching Runner For A Long Table ${n}`, s.open, 0.1, cart, 35);
    await buy('stale', `Painted Milk Jug ${n}`, s.stale, 0.3);
    await buy('over', `Walnut Bookcase ${n}`, s.over, 11);
    await buy('late', `Auctioned Oil Lamp ${n}`, s.late, 1);
    await buy('long', `Hooked Wool Rug ${n}`, s.long, 4);
    await buy('today', `Shop Teapot ${n}`, s.shop, 0.25);
    await buy('shopold', `Shop Mirror ${n}`, s.shop, 3);
    await buy('shop31', `Shop Lantern ${n}`, s.shop, 31);
    await buy('shop29', `Shop Birdcage ${n}`, s.shop, 29.9, { processor: 'CASH', stripePaymentIntentId: `cash_qa_shop29_${n}` });
    // Big figures and a long name in the Payouts table; paid in cash, so the real Refund button works here without Square.
    await buy('grand', `Grand Piano With Its Bench, The Original Sheet Music, A Humidity Control System And All The Restoration Papers ${n}`, s.open, 0.15, { processor: 'CASH', stripePaymentIntentId: `cash_qa_grand_${n}` }, 12480.5);
    // Auction wins: the row is written when the auction closes, the Square link is paid later. The receipt dates from the payment.
    await buy('win', `Won Silver Tray ${n}`, s.late, 4.9, { squareOrderId: `qa-order-win${n}`, squarePaymentLinkId: `qa-link-win${n}` });
    await buy('winold', `Won Pewter Jug ${n}`, s.late, 4.9, { squareOrderId: `qa-order-winold${n}`, squarePaymentLinkId: `qa-link-winold${n}` });
    for (const [k, ago] of [['win', 1], ['winold', 3]]) await db.digitalReceipt.create({ data: { purchaseId: `qa-rtbuy-${k}${n}`, items: [], total: 40, issuedAt: t(-ago), createdAt: t(-ago) } });
    await buy('gone', `Attic Trunk ${n}`, s.gone, 0.2);
    await buy('refunded', `Refunded Stool ${n}`, s.open, 0.4, { status: 'REFUNDED', refundedAmount: 40, refundedAt: t(-0.1) });
    await buy('foreign', `Otto's Anvil ${n}`, s.other, 0.2, { userId: `qa-other${n}` });
    await db.item.create({ data: { id: `qa-rt-shelf${n}`, title: `Pine Shelf ${n}`, description: 'Good.', saleId: s.open.id, organizerId: `qa-org-seller${n}`, price: 25, category: 'Furniture', condition: 'GOOD', photoUrls: [], draftStatus: 'PUBLISHED', embedding: [] } });
  }
  // Without a workspace the dashboard of a TEAMS organizer opens with a welcome window over everything.
  for (const n of [1, 2, 3, 4]) for (const o of [`seller${n}`, `other${n}`, `org${n}`]) await db.organizerWorkspace.create({ data: { name: `Workspace ${o}`, slug: `qa-ws-${o}`, ownerId: `qa-org-${o}` } });
  console.log('returns data ready');
  await db.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
