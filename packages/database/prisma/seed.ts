import { PrismaClient } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';

const prisma = new PrismaClient();

// Seed configuration — override via environment variables to seed any region
const SEED_CONFIG = {
  city: process.env.SEED_CITY || 'Grand Rapids',
  state: process.env.SEED_STATE || 'MI',
  centerLat: parseFloat(process.env.SEED_CENTER_LAT || '42.96'),
  centerLng: parseFloat(process.env.SEED_CENTER_LNG || '-85.66'),
  zips: (process.env.SEED_ZIPS || '49503,49504,49505,49506,49507,49508,49509,49512,49525,49534').split(','),
};

// ─── Data pools ───────────────────────────────────────────────────────────────

const firstNames = [
  'Alice', 'Bob', 'Carol', 'David', 'Emma', 'Frank', 'Grace', 'Henry', 'Iris', 'Jack',
  'Karen', 'Leo', 'Maya', 'Noah', 'Olivia', 'Paul', 'Quinn', 'Rachel', 'Sam', 'Tina',
  'Uma', 'Victor', 'Wendy', 'Xavier', 'Yara', 'Zoe', 'Aaron', 'Bella', 'Chris', 'Diana',
  'Ethan', 'Fiona', 'George', 'Hannah', 'Ian', 'Julia', 'Kevin', 'Lisa', 'Marcus', 'Nina',
  'Oscar', 'Patricia', 'Quincy', 'Rebecca', 'Steven', 'Tabitha', 'Ulysses', 'Violet', 'Walter', 'Xena',
  'Yusuf', 'Zara', 'Adrian', 'Amelia', 'Austin', 'Ava', 'Benjamin', 'Bianca', 'Bradley', 'Brooke',
  'Caleb', 'Chloe', 'Daniel', 'Danielle', 'Derek', 'Destiny', 'Drew', 'Evan', 'Eva', 'Felix',
  'Felicity', 'Garrett', 'Gabriella', 'Gregory', 'Giselle', 'Hayden', 'Helena', 'Ivan', 'Jordan', 'Jasmine',
  'Keith', 'Kayla', 'Lance', 'Lena', 'Miles', 'Mia', 'Neil', 'Natalie', 'Owen', 'Penny',
];

const lastNames = [
  'Johnson', 'Smith', 'Williams', 'Jones', 'Brown', 'Davis', 'Miller', 'Wilson', 'Moore', 'Taylor',
  'Anderson', 'Thomas', 'Jackson', 'White', 'Harris', 'Martin', 'Garcia', 'Rodriguez', 'Lee', 'Martinez',
  'Hernandez', 'Lopez', 'Gonzalez', 'Allen', 'King', 'Wright', 'Scott', 'Green', 'Baker', 'Adams',
  'Nelson', 'Carter', 'Roberts', 'Phillips', 'Campbell', 'Parker', 'Evans', 'Edwards', 'Collins', 'Reeves',
  'Stewart', 'Sanchez', 'Morris', 'Rogers', 'Morgan', 'Peterson', 'Cooper', 'Reed', 'Bell', 'Gomez',
  'Murray', 'Freeman', 'Wells', 'Webb', 'Simpson', 'Stevens', 'Tucker', 'Porter', 'Hunter', 'Barnes',
];

// Organizer data arrays — index-aligned across all four.
// 8 Michigan, 1 N. Indiana, 1 Toledo OH for mild regional color.
const businessNames = [
  "Kelly's Estate Sales",
  'Barn Door Consignment',
  'Up North Flea Market Booth',
  'Martin Family Auctions',
  'Attic Finds Kalamazoo',
  'Cherry Street Antiques',
  'Lansing Estate & Downsizing',
  'Holland Home Clearouts',
  'South Bend Sale Co',
  'Toledo Estate Group',
  'Sunrise Consignment & Collectibles', // Unclaimed listing for feature #361 testing
];

const citiesByOrganizer = [
  'Grand Rapids',
  'Kalamazoo',
  'Holland',
  'Traverse City',
  'Kalamazoo',
  'Ann Arbor',
  'Lansing',
  'Holland',
  'South Bend',
  'Toledo',
  'Muskegon',
];

const statesByOrganizer = [
  'MI', 'MI', 'MI', 'MI', 'MI', 'MI', 'MI', 'MI', 'IN', 'OH', 'MI',
];

// Per-state zip code pools so IN/OH organizers don't get Michigan zips
const zipsByState: Record<string, string[]> = {
  MI: ['49503', '49504', '49505', '49506', '49007', '49009', '49423', '49424', '48103', '48104', '48906', '48912', '49684', '49686'],
  IN: ['46601', '46614', '46615', '46616', '46619', '46628', '46637'],
  OH: ['43604', '43606', '43607', '43609', '43610', '43612', '43613'],
};

// Sale type per organizer — index-aligned with businessNames
const saleTypesByOrganizer: Array<'ESTATE' | 'YARD' | 'CONSIGNMENT' | 'AUCTION' | 'FLEA_MARKET'> = [
  'ESTATE',       // Kelly's Estate Sales
  'CONSIGNMENT',  // Barn Door Consignment
  'FLEA_MARKET',  // Up North Flea Market Booth
  'AUCTION',      // Martin Family Auctions
  'ESTATE',       // Attic Finds Kalamazoo
  'CONSIGNMENT',  // Cherry Street Antiques
  'ESTATE',       // Lansing Estate & Downsizing
  'ESTATE',       // Holland Home Clearouts
  'ESTATE',       // South Bend Sale Co
  'ESTATE',       // Toledo Estate Group
  'CONSIGNMENT',  // Sunrise Consignment & Collectibles (unclaimed)
];

// Realistic sale titles by type
const saleTitlesByType: Record<string, string[]> = {
  ESTATE: [
    'Three-Generation Estate Sale — Furniture, Tools, Jewelry',
    'Complete Home Contents — Downsizing After 40 Years',
    'Estate Liquidation: Quality Furniture and Collectibles',
    'Multi-Room Estate Sale',
    'Estate Sale: Vintage Textiles, Books, Home Furnishings',
  ],
  YARD: [
    'Moving Sale: Tools, Sporting Goods, Kitchen',
    'Garage Clean-Out: Furniture, Electronics, Books',
    'Moving Day Sale — Vintage Finds and Furniture',
  ],
  CONSIGNMENT: [
    'Curated Consignment: Vintage and Antiques',
    'Rotating Consignment — New Inventory This Week',
  ],
  AUCTION: [
    'Regional Estate Auction: Furniture and Jewelry',
    'Fine Art & Antiques Auction',
  ],
  FLEA_MARKET: [
    'Booth Restock — Vintage Tools and Collectibles',
    'Vendor Booth: Mid-Century Modern Finds',
  ],
};

const biosByOrganizer = [
  'Running estate sales around Grand Rapids since 2018. Mostly downsizing clients and full home cleanouts.',
  'Small consignment shop. Rotate inventory weekly. Take most furniture and vintage.',
  'Part-time flea market booth, eight years in. I try to keep the junk out.',
  'Family-run auction house, three generations. We run live and online.',
  'Two-person shop. We do estate sales and occasional auctions. Based in Kalamazoo.',
  'Small antique store on Ann Arbor\'s west side. Mix of mid-century and Victorian.',
  'Estate sales only. I don\'t do consignment, don\'t do appraisals, just sales.',
  'I do probate estates and full home cleanouts. Solo operator, word of mouth.',
  'South Bend and surrounding towns. Estate sales, some downsizing, the occasional moving sale.',
  'Toledo-area estate and auction work. Twenty-plus years. Still figuring out the internet.',
  'Curated consignment and collectibles near Muskegon. Specialty in mid-century modern and quality vintage.',
];

const streetNames = [
  'Wealthy St', 'Lake Dr', 'Division Ave', 'Cherry St', 'Fulton St',
  'Ionia Ave', 'Pearl St', 'Cass Ave', 'Sheldon Ave', 'Jefferson Ave',
  'Leonard St', 'College Ave', 'Lyon St', 'Madison Ave', 'Monroe Ave',
];

// Item catalog — title paired with category so photo lookup matches content.
// Category maps to photosByCategory pool below.
type ItemDef = { title: string; cat: keyof typeof photosByCategory };
const itemCatalog: ItemDef[] = [
  // Furniture
  { title: 'Mid-Century Walnut Credenza', cat: 'furniture' },
  { title: 'Victorian Settee with Velvet Upholstery', cat: 'furniture' },
  { title: 'Pair of Teak Nightstands', cat: 'furniture' },
  { title: 'Leather Wingback Chair', cat: 'furniture' },
  { title: 'Antique Roll-Top Desk', cat: 'furniture' },
  { title: 'Hand-Caned Parsons Chair', cat: 'furniture' },
  { title: 'MCM Dining Table with Two Leaves', cat: 'furniture' },
  { title: 'Oak Farmhouse Table', cat: 'furniture' },
  { title: 'Chinoiserie Wall Cabinet', cat: 'furniture' },
  { title: 'Queen Anne Side Table', cat: 'furniture' },
  // Kitchenware
  { title: 'Set of 6 Pyrex Mixing Bowls', cat: 'kitchenware' },
  { title: 'Vintage Cast Iron Cookware Lot', cat: 'kitchenware' },
  { title: 'Copper Bottom Saute Pans, 8 piece', cat: 'kitchenware' },
  { title: 'Roseville Pottery Pitcher', cat: 'kitchenware' },
  { title: 'Wedgwood China Dinnerware, 12 place setting', cat: 'kitchenware' },
  { title: 'Le Creuset Enameled Dutch Oven', cat: 'kitchenware' },
  { title: 'Hand-Painted Ceramic Serving Bowls', cat: 'kitchenware' },
  // Tools
  { title: 'Vintage Craftsman Hand Tools Lot', cat: 'tools' },
  { title: 'Antique Wooden Tool Chest', cat: 'tools' },
  { title: 'Stanley Bailey Bench Planes, set of 3', cat: 'tools' },
  { title: 'Makita Power Drill Set with Case', cat: 'tools' },
  { title: 'DeWalt Cordless Circular Saw', cat: 'tools' },
  { title: 'Vintage Socket Set, 100+ pieces', cat: 'tools' },
  // Jewelry
  { title: 'Gold and Diamond Estate Jewelry Lot', cat: 'jewelry' },
  { title: '14K Gold Charm Bracelet', cat: 'jewelry' },
  { title: 'Vintage Pearl Necklace', cat: 'jewelry' },
  { title: 'Antique Pocket Watch', cat: 'jewelry' },
  // Books & Media
  { title: 'Vintage Book Collection, 50+ volumes', cat: 'books' },
  { title: 'Signed First Edition Books, 3 titles', cat: 'books' },
  { title: 'LP Record Collection, 100+ albums', cat: 'books' },
  { title: 'First Edition Signed Literature Collection', cat: 'books' },
  { title: 'Vintage Board Games Lot, 8 titles', cat: 'books' },
  // Clothing & Accessories
  { title: 'Vintage Wool Coat Collection, 4 pieces', cat: 'clothing' },
  { title: 'Hermès Silk Scarf Lot, 8 scarves', cat: 'clothing' },
  { title: 'Vintage Leather Jackets, 3 pieces', cat: 'clothing' },
  // Art
  { title: 'Signed Ansel Adams Photography Print', cat: 'art' },
  { title: 'Framed Oil Painting, 24 by 36', cat: 'art' },
  { title: 'Antique Map Collection, framed', cat: 'art' },
  // Decor / home goods
  { title: 'Tiffany-Style Stained Glass Lamp', cat: 'decor' },
  { title: 'Royal Doulton Character Jugs, set of 12', cat: 'decor' },
  { title: 'Antique Brass Candlesticks, pair', cat: 'decor' },
  { title: 'Cast Iron Floor Lamp', cat: 'decor' },
  { title: 'Antique Mirror with Ornate Gilt Frame', cat: 'decor' },
  { title: 'Vintage Persian Rug, 9 by 12', cat: 'decor' },
  { title: 'Native American Pottery Vessel', cat: 'decor' },
  { title: 'Crystal Chandelier with 12 Lights', cat: 'decor' },
  { title: 'Vintage Lionel Train Set with Tracks', cat: 'decor' },
];

const saleDescriptions = [
  'Complete household estate sale including furniture, electronics, and collectibles.',
  'Multi-family estate sale featuring antique furniture, vintage collectibles, and household items.',
  'Large estate with quality furniture, artwork, and home décor.',
  'Collectors estate sale featuring vintage items and antiques.',
  'Downsizing estate sale with quality household furnishings.',
  'Complete home contents sale including all furniture and décor.',
  'Estate liquidation featuring furniture, art, and collectibles.',
  'Multi-room estate sale with furniture and household items.',
];

const categories = [
  'furniture', 'housewares', 'vintage', 'textiles', 'collectibles',
  'art', 'antiques', 'jewelry', 'books', 'tools', 'electronics', 'clothing',
];

const conditions = ['mint', 'excellent', 'good', 'fair', 'poor'];

// Cloudinary-hosted category-matched photos. Each photo was hand-selected from
// Unsplash via description matching (e.g., "a box filled with lots of different
// types of tools" → tools pool) then uploaded to the FindA.Sale Cloudinary
// account. That means every photoUrl on an item actually depicts an item of
// that category — no more "silk scarf" items showing a chair.
const photosByCategory = {
  furniture: [
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/furniture/furniture-1.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/furniture/furniture-2.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/furniture/furniture-3.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/furniture/furniture-4.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/furniture/furniture-5.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/furniture/furniture-6.jpg',
  ],
  kitchenware: [
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/kitchenware/kitchenware-1.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/kitchenware/kitchenware-2.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/kitchenware/kitchenware-3.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/kitchenware/kitchenware-4.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/kitchenware/kitchenware-5.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/kitchenware/kitchenware-6.jpg',
  ],
  tools: [
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/tools/tools-1.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/tools/tools-2.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/tools/tools-3.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/tools/tools-4.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/tools/tools-5.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/tools/tools-6.jpg',
  ],
  jewelry: [
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/jewelry/jewelry-1.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/jewelry/jewelry-2.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/jewelry/jewelry-3.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/jewelry/jewelry-4.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/jewelry/jewelry-5.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/jewelry/jewelry-6.jpg',
  ],
  books: [
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/books/books-1.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/books/books-2.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/books/books-3.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/books/books-4.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/books/books-5.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/books/books-6.jpg',
  ],
  clothing: [
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/clothing/clothing-1.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/clothing/clothing-3.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/clothing/clothing-5.jpg',
  ],
  art: [
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/art/art-1.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/art/art-2.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/art/art-3.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/art/art-4.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/art/art-5.jpg',
  ],
  decor: [
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/decor/decor-1.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/decor/decor-2.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/decor/decor-3.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/decor/decor-4.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/decor/decor-5.jpg',
    'https://res.cloudinary.com/db8yhzjdq/image/upload/findasale/seed/decor/decor-6.jpg',
  ],
} as const;

// Sale card photos — grab one representative from each category so sale cards
// are varied and never show the same photo as an item on the same sale.
const salePhotoUrls = [
  photosByCategory.furniture[0],
  photosByCategory.furniture[2],
  photosByCategory.decor[0],
  photosByCategory.decor[2],
  photosByCategory.books[0],
  photosByCategory.tools[2],
  photosByCategory.kitchenware[1],
];

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  // ── LOCAL DATABASES ONLY ──────────────────────────────────────────────────
  // This seed CLEARS data and upserts accounts, so it only runs against a database on this machine. The address decides,
  // not NODE_ENV: packages/database/.env can point at the live database. There is no override.
  let databaseHost = '';
  try {
    databaseHost = new URL(process.env.DATABASE_URL || '').hostname;
  } catch { /* unset or unreadable: refused below */ }
  if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1', '[::1]'].includes(databaseHost)) {
    console.error(
      '\n❌ REFUSING TO SEED: this seed clears data and only runs against a database on this machine.\n' +
      '   Set DATABASE_URL to your local database (localhost) and run it again.\n'
    );
    process.exit(1);
  }

  // The password every seeded account gets. It is never written in the code: this repository is public.
  const seedPassword = process.env.SEED_PASSWORD || '';
  if (seedPassword.length < 12) {
    console.error('\n❌ REFUSING TO SEED: set SEED_PASSWORD to a password of your own, 12 characters or more.\n');
    process.exit(1);
  }

  // ── REQUIRED ENV VARS (defense-in-depth — no hardcoded real account emails) ─
  // ADMIN_SEED_EMAIL / TEST_ORGANIZER_EMAIL must be set locally (see .env.example)
  // so this script never needs a real address hardcoded in a public file.
  const adminSeedEmail = process.env.ADMIN_SEED_EMAIL;
  const testOrganizerEmail = process.env.TEST_ORGANIZER_EMAIL;
  if (!adminSeedEmail || !testOrganizerEmail) {
    console.error(
      '\n❌ REFUSING TO SEED: ADMIN_SEED_EMAIL and/or TEST_ORGANIZER_EMAIL not set.\n' +
      '   Set both in packages/database/.env before running this script — see .env.example.\n'
    );
    process.exit(1);
  }

  console.log('🌱 Starting database seed...');
  const defaultPassword = await bcrypt.hash(seedPassword, 10);

  // ── Clear data, preserving the protected admin + test organizer accounts ───
  console.log('🗑️  Clearing existing data (preserving protected accounts)...');

  const preservedEmails = [testOrganizerEmail, adminSeedEmail];
  const preserved = await prisma.user.findMany({
    where: { email: { in: preservedEmails } },
    select: { id: true },
  });
  const preservedIds = preserved.map(u => u.id);

  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET session_replication_role = 'replica'`);
    try {
      // Delete all non-preserved organizers and their sales/items
      const nonPreservedOrgs = await tx.organizer.findMany({
        where: { userId: { notIn: preservedIds } },
        select: { id: true },
      });
      const orgIdsToDelete = nonPreservedOrgs.map(o => o.id);

      if (orgIdsToDelete.length > 0) {
        const salesToDelete = await tx.sale.findMany({
          where: { organizerId: { in: orgIdsToDelete } },
          select: { id: true },
        });
        const saleIdsToDelete = salesToDelete.map(s => s.id);

        if (saleIdsToDelete.length > 0) {
          await tx.item.deleteMany({ where: { saleId: { in: saleIdsToDelete } } });
          await tx.sale.deleteMany({ where: { id: { in: saleIdsToDelete } } });
        }

        await tx.organizer.deleteMany({ where: { id: { in: orgIdsToDelete } } });
      }

      // Delete non-preserved users (except protected accounts)
      await tx.user.deleteMany({ where: { id: { notIn: preservedIds } } });

      // Delete OrganizerWorkspace rows — Artifact/deseee are SIMPLE tier, not TEAMS,
      // so they have no workspaces. Wipe all to avoid slug unique-constraint collision.
      await (tx as any).organizerWorkspace.deleteMany({});

      // Delete badges and achievements (safe — not tied to preserved accounts)
      await tx.badge.deleteMany({});
      await tx.achievement.deleteMany({});

      console.log(`✅ Cleared data (preserved ${preservedIds.length} accounts)`);
    } finally {
      await tx.$executeRawUnsafe(`SET session_replication_role = 'origin'`);
    }
  });

  // ── Badges ────────────────────────────────────────────────────────────────
  console.log('⭐ Creating badges...');
  await prisma.badge.createMany({
    data: [
      { name: 'First Purchase',      description: 'Made your first purchase',    iconUrl: null, criteria: { type: 'purchases_made', count: 1 } },
      { name: 'Regular Shopper',     description: 'Made 5 purchases',            iconUrl: null, criteria: { type: 'purchases_made', count: 5 } },
      { name: 'Dedicated Collector', description: 'Made 20 purchases',           iconUrl: null, criteria: { type: 'purchases_made', count: 20 } },
      { name: 'Social Butterfly',    description: 'Referred 3 friends',          iconUrl: null, criteria: { type: 'referrals_made', count: 3 } },
      { name: 'Community Champion',  description: 'Earned 1000 points',          iconUrl: null, criteria: { type: 'points_earned', count: 1000 } },
      { name: 'Sale Scout',          description: 'Attended 5 different sales',  iconUrl: null, criteria: { type: 'sales_attended', count: 5 } },
      { name: 'Trail Blazer',        description: 'Completed a treasure trail',  iconUrl: null, criteria: { type: 'trails_completed', count: 1 } },
      { name: 'Auction Winner',      description: 'Won an auction item',         iconUrl: null, criteria: { type: 'auctions_won', count: 1 } },
    ],
  });
  const allBadges = await prisma.badge.findMany();
  const badgeMap = new Map(allBadges.map((b: any) => [b.name, b.id]));
  console.log(`✅ Created ${allBadges.length} badges`);

  // ── FeeStructure ──────────────────────────────────────────────────────────
  await prisma.feeStructure.upsert({
    where: { id: 1 },
    update: {},
    create: { listingType: '*', feeRate: 0.10 },
  });

  // ── Users (100 total) ─────────────────────────────────────────────────────
  console.log('👥 Creating 100 users...');
  const users: any[] = [];


  // 23 users: 11 organizers (user1-11, includes unclaimed user11) + 12 shoppers (user12-23). user1 is TEAMS organizer (no longer ADMIN — the seeded ADMIN_SEED_EMAIL account is the only admin).
  // The shoppers cover hardcoded references for bids, Hunt Pass, and completed-sale purchases.
  // user11 = unclaimed organizer for #361 Claim-This-Listing test (isClaimed=false).
  for (let i = 0; i < 23; i++) {
    const firstName = firstNames[i % firstNames.length];
    const lastName  = lastNames[i % lastNames.length];
    const email     = `user${i + 1}@example.com`;
    const isOrg     = i < 11; // Now includes user11
    const isShopper = i >= 11;

    // Compute roles array based on user type
    const rolesArray: string[] = isOrg ? ['USER', 'ORGANIZER'] : ['USER'];

    const user = await prisma.user.create({
      data: {
        email,
        password: defaultPassword,
        name: `${firstName} ${lastName}`,
        role:  isOrg ? 'ORGANIZER' : 'USER',
        roles: rolesArray,

        phone: `616-555-${String(i).padStart(4, '0')}`,
        referralCode: `REF-${uuidv4().substring(0, 8).toUpperCase()}`,
        huntPassActive: i === 11, // user12 has Hunt Pass
        emailVerified: true, // seed accounts skip email verification banner
      },
    });
    users.push(user);
  }
  console.log(`✅ Created ${users.length} users`);

  // ── Organizers (11 total, from users 1–12, user11 unclaimed) ─────────────────
  console.log('🏢 Creating 11 organizers...');
  const organizers: any[] = [];
  // Subscription tiers by organizer index (0-based): 0=TEAMS, 1=PRO, 2=SIMPLE, rest=SIMPLE
  // user1 = TEAMS organizer, user2 = PRO, user3 = SIMPLE, user11 = unclaimed for #361 test. Admin = the seeded ADMIN_SEED_EMAIL account only.
  const orgTiers: Record<number, string> = { 0: 'TEAMS', 1: 'PRO', 2: 'SIMPLE' };

  for (let i = 0; i < 11; i++) {
    const street = streetNames[i % streetNames.length];
    const number = 1000 + i * 123;
    const city = citiesByOrganizer[i];
    const state = statesByOrganizer[i];
    const stateZips = zipsByState[state];
    const zip = stateZips[i % stateZips.length];

    // TD-01: user1 (i=0) and user2 (i=1) get real Stripe test account IDs
    let stripeConnectId: string | null = null;
    if (i === 0) stripeConnectId = 'acct_1T6f2DLlmra0eowv';
    else if (i === 1) stripeConnectId = 'acct_1TF0UsLTUdLTeyio';
    else if (i === 2) stripeConnectId = 'acct_test_user3';
    else if (i < 8) stripeConnectId = `acct_test_${uuidv4().substring(0, 16)}`;

    const organizer = await prisma.organizer.create({
      data: {
        userId:          users[i].id,
        businessName:    businessNames[i],
        phone:           `616-555-${String(1000 + i).padStart(4, '0')}`,
        address:         `${number} ${street}, ${city}, ${statesByOrganizer[i]} ${zip}`,
        bio:             biosByOrganizer[i],
        website:         `https://organizer${i + 1}.example.com`,
        stripeConnectId: stripeConnectId,
        subscriptionTier: (orgTiers[i] || 'SIMPLE') as any,
        // #361 test: user11 (i=10) is an unclaimed organizer with scraper-created sales
        isClaimed:       i === 10 ? false : true,
        isUnmanagedListing: i === 10 ? true : false,
      },
    });
    organizers.push(organizer);
  }
  console.log(`✅ Created ${organizers.length} organizers`);


  // ── Sales (25 total) ──────────────────────────────────────────────────────
  console.log('📅 Creating 25 sales...');
  const sales: any[] = [];
  const now = new Date();

  for (let i = 0; i < 25; i++) {
    const orgIdx    = i % organizers.length;
    const organizer = organizers[orgIdx];
    const street    = streetNames[i % streetNames.length];
    const number    = Math.floor(Math.random() * 5000) + 100;
    const saleState = statesByOrganizer[orgIdx];
    const saleCity  = citiesByOrganizer[orgIdx];
    const stateZipList = zipsByState[saleState];
    const zip       = stateZipList[i % stateZipList.length];
    const saleType  = saleTypesByOrganizer[orgIdx];
    const titlePool = saleTitlesByType[saleType];
    const saleTitle = titlePool[i % titlePool.length];

    let startDate: Date, endDate: Date, status: string, attendanceCount: number | null = null;
    if (i < 8) {
      // Future upcoming
      startDate = new Date(now); startDate.setDate(startDate.getDate() + (i + 2) * 7);
      endDate   = new Date(startDate); endDate.setDate(endDate.getDate() + 1);
      status    = 'PUBLISHED';
    } else if (i < 16) {
      // Active now
      startDate = new Date(now); startDate.setDate(startDate.getDate() - Math.floor(Math.random() * 2));
      endDate   = new Date(now); endDate.setDate(endDate.getDate() + Math.floor(Math.random() * 3) + 1);
      status    = 'PUBLISHED';
    } else if (i < 21) {
      // Ended
      endDate   = new Date(now); endDate.setMonth(endDate.getMonth() - (i - 15));
      startDate = new Date(endDate); startDate.setDate(startDate.getDate() - 1);
      status    = 'ENDED';
      attendanceCount = 50 + (i - 16) * 23; // #362: 50, 73, 96, 119, 142 — QA attendance count display
    } else {
      // Draft
      startDate = new Date(now); startDate.setDate(startDate.getDate() + Math.floor(Math.random() * 30) + 1);
      endDate   = new Date(startDate); endDate.setDate(endDate.getDate() + 1);
      status    = 'DRAFT';
    }

    // Per-org geographic jitter so sales land near their organizer's city
    const cityLat = (zipsByState[saleState] && saleState === 'MI') ? 42.96 :
                    saleState === 'IN' ? 41.68 : 41.65;
    const cityLng = saleState === 'MI' ? -85.66 :
                    saleState === 'IN' ? -86.25 : -83.55;
    const lat  = cityLat + (Math.random() - 0.5) * 0.08;
    const lng  = cityLng + (Math.random() - 0.5) * 0.08;
    const tags = categories.slice(0, 3).sort(() => Math.random() - 0.5);

    const sale = await prisma.sale.create({
      data: {
        organizerId: organizer.id,
        title:       saleTitle,
        description: saleDescriptions[i % saleDescriptions.length],
        startDate,
        endDate,
        address:   `${number} ${street}`,
        city:      saleCity,
        state:     saleState,
        zip,
        lat,
        lng,
        status,
        publishedAt: status === 'PUBLISHED' ? new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) : null,
        photoUrls: [salePhotoUrls[i % salePhotoUrls.length]],
        tags,
        saleType,
        ...(attendanceCount !== null && { attendanceCount }), // #362: QA attendance count display
      },
    });
    sales.push(sale);
  }
  console.log(`✅ Created ${sales.length} sales`);

  // ── Auction Details ───────────────────────────────────────────────────────
  // Martin Family Auctions is organizer index 3
  const martinFamilyOrganizer = organizers[3];
  // BUYER'S PREMIUM SEED REMOVED (2026-08-17). This block used to write
  // `buyersPremiumPct: 15.00` onto every Martin Family auction sale. The premium is now locked
  // at the platform rate (backend utils/feeCalculator.AUCTION_BUYER_PREMIUM_RATE) and the
  // column is retired and read by nothing — seeding it produced a dev database where a sale
  // LOOKED configured at 15% while every charge, disclosure and report used 5%, which is the
  // exact confusion the retirement exists to remove. Do not reinstate.

  // ── Organizer Broadcasts — message from Martin Family Auctions to followers ────
  await prisma.organizerBroadcast.create({
    data: {
      organizerId: martinFamilyOrganizer.id,
      subject: 'Weekend Auction Preview',
      message: 'New auction items arriving this weekend — Tiffany lamps, Victorian furniture, and estate jewelry. Preview Friday 4–7pm!',
      sentAt: new Date(),
      recipientCount: 0,
    },
  });
  console.log('✅ Created organizer broadcast for Martin Family Auctions');

  // ── Items (~12 per sale) ──────────────────────────────────────────────────
  console.log('📦 Creating items...');
  const items: any[] = [];
  let globalItemIndex = 0;

  for (const sale of sales) {
    const itemsPerSale = Math.floor(Math.random() * 5) + 10;
    for (let j = 0; j < itemsPerSale; j++) {
      // Pick a catalog entry — title, category, and photo are now yoked together
      const def       = itemCatalog[Math.floor(Math.random() * itemCatalog.length)];
      const title     = def.title;
      const category  = def.cat;
      const photoPool = photosByCategory[def.cat];
      const itemPhoto = photoPool[Math.floor(Math.random() * photoPool.length)];
      const condition = conditions[Math.floor(Math.random() * conditions.length)];
      // Tiered price distribution: 65% $5-$75, 25% $100-$500, 10% $500-$2000
      const priceRand = Math.random();
      let price: number;
      if (priceRand < 0.65)      price = 5 + Math.random() * 70;
      else if (priceRand < 0.90) price = 100 + Math.random() * 400;
      else                       price = 500 + Math.random() * 1500;
      price = Math.round(price * 100) / 100;
      let itemStatus  = 'AVAILABLE';
      if (Math.random() < 0.10) itemStatus = 'SOLD';
      else if (Math.random() < 0.05) itemStatus = 'RESERVED';

      // Assign rarity to specific items for visual verification
      let rarity = null;
      if (globalItemIndex === 2) rarity = 'COMMON';
      else if (globalItemIndex === 7) rarity = 'UNCOMMON';
      else if (globalItemIndex === 15) rarity = 'RARE';
      else if (globalItemIndex === 35) rarity = 'LEGENDARY';

      const item = await prisma.item.create({
        data: {
          saleId:      sale.id,
          title:       title,
          description: `${title} in ${condition} condition.`,
          price,
          category,
          condition,
          status:      itemStatus,
          photoUrls:   [itemPhoto],
          embedding:   [],
          draftStatus: 'PUBLISHED',
          ...(rarity && { rarity }),
        },
      });
      items.push(item);
      globalItemIndex++;
    }
  }
  console.log(`✅ Created ${items.length} items`);

  // ── Auction items (3 specific items for bidding tests) ────────────────────
  const activeSale = sales.find((s: any) => s.status === 'PUBLISHED') ?? sales[0];
  const auctionItems: any[] = [];

  for (const [k, spec] of [
    { title: 'Signed Ansel Adams Print',   description: 'Authenticated signed lithograph, COA included.',      price: 200,  startPrice: 200,  category: 'art' },
    { title: 'Tiffany Style Stained Glass Lamp', description: 'Dragonfly pattern, 22" shade, excellent condition.', price: 300,  startPrice: 300,  category: 'housewares' },
    { title: 'Vintage Rolex Submariner',   description: '1968 ref. 5513 — original bracelet, recently serviced.', price: 2500, startPrice: 2500, category: 'jewelry' },
  ].entries()) {
    const photoSeeds = ['ansel-adams-print', 'tiffany-lamp', 'rolex-watch'];
    const ai = await prisma.item.create({
      data: {
        saleId:           activeSale.id,
        title:            (spec as any).title,
        description:      (spec as any).description,
        price:            (spec as any).price,
        auctionStartPrice:(spec as any).startPrice,
        condition:        'excellent',
        category:         (spec as any).category,
        listingType:      'AUCTION',
        photoUrls:        [`https://picsum.photos/seed/${photoSeeds[k]}/600/400`],
        status:           'AVAILABLE',
        draftStatus:      'PUBLISHED',
        embedding:        [],
      },
    });
    auctionItems.push(ai);
  }
  console.log(`✅ Created ${auctionItems.length} auction items`);

  // ── Purchases (base: ~50 random + 6 for user11) ───────────────────────────
  console.log('💳 Creating purchases...');
  const soldItems = items.filter((i: any) => i.status === 'SOLD' || i.status === 'RESERVED');
  const purchasesCreated: any[] = [];

  for (let i = 0; i < Math.min(50, soldItems.length); i++) {
    const item        = soldItems[i];
    const buyerIndex  = Math.floor(Math.random() * 12) + 10; // shoppers are users[10..21]
    const buyer       = users[buyerIndex];
    const pStatus     = Math.random() > 0.2 ? 'PAID' : 'PENDING';

    const p = await prisma.purchase.create({
      data: {
        userId:               buyer.id,
        itemId:               item.id,
        saleId:               item.saleId,
        amount:               item.price ?? 25,
        platformFeeAmount:    (item.price ?? 25) * 0.05,
        status:               pStatus,
        stripePaymentIntentId: pStatus === 'PAID' ? `pi_test_${uuidv4().substring(0, 20)}` : null,
      },
    });
    purchasesCreated.push(p);
  }

  // TD-02: 6+ specific purchases for user12 (primary shopper, was user11 before unclaimed organizer added) — meets 5+ requirement
  const user12       = users[11]; // user12@example.com
  const availItems   = items.filter((i: any) => i.status === 'AVAILABLE').slice(0, 6);
  for (const item of availItems) {
    await prisma.purchase.create({
      data: {
        userId:               user12.id,
        itemId:               item.id,
        saleId:               item.saleId,
        amount:               item.price ?? 25,
        platformFeeAmount:    (item.price ?? 25) * 0.05,
        status:               'PAID',
        stripePaymentIntentId: `pi_test_u12_${uuidv4().substring(0, 16)}`,
      },
    });
  }
  console.log(`✅ Created ${purchasesCreated.length + 6} purchases (user12 has 6+)`);

  // #124: Give user12 enough guildXp to enable Rarity Boost button (requires 50 XP)
  await prisma.user.update({ where: { id: user12.id }, data: { guildXp: 55 } });
  console.log('✅ Set user12 guildXp to 55 (#124 Rarity Boost QA gate)');

  // ── Bids on auction items ─────────────────────────────────────────────────
  console.log('🔨 Creating bids...');
  const [aItem1, aItem2, aItem3] = auctionItems;
  const user13 = users[12];
  const user14 = users[13];
  const user15 = users[14];
  const user16 = users[15];

  // Adams print: user14 → user15 outbid → user12 winning
  await prisma.bid.create({ data: { userId: user14.id, itemId: aItem1.id, amount: 210, status: 'ACTIVE' } });
  await prisma.bid.create({ data: { userId: user15.id, itemId: aItem1.id, amount: 245, status: 'ACTIVE' } });
  await prisma.bid.create({ data: { userId: user12.id, itemId: aItem1.id, amount: 280, status: 'WINNING' } });

  // Tiffany lamp: user12 outbid by user13
  await prisma.bid.create({ data: { userId: user12.id, itemId: aItem2.id, amount: 320, status: 'ACTIVE' } });
  await prisma.bid.create({ data: { userId: user13.id, itemId: aItem2.id, amount: 375, status: 'WINNING' } });

  // Rolex: competitive
  await prisma.bid.create({ data: { userId: user13.id, itemId: aItem3.id, amount: 2600, status: 'ACTIVE' } });
  await prisma.bid.create({ data: { userId: user14.id, itemId: aItem3.id, amount: 2850, status: 'ACTIVE' } });
  await prisma.bid.create({ data: { userId: user15.id, itemId: aItem3.id, amount: 3100, status: 'WINNING' } });

  // Sync currentBid on auction items to reflect highest bid
  await prisma.item.update({ where: { id: aItem1.id }, data: { currentBid: 280 } });
  await prisma.item.update({ where: { id: aItem2.id }, data: { currentBid: 375 } });
  await prisma.item.update({ where: { id: aItem3.id }, data: { currentBid: 3100 } });
  console.log('✅ Created bids');

  // ── Favorites / Likes (TD-02: at least 10 likes for user12, primary shopper) ─────────────────
  const publishedSales = sales.filter((s: any) => s.status === 'PUBLISHED');

  // Sale favorites (4)
  for (const [idx, sale] of publishedSales.slice(0, 4).entries()) {
    await prisma.favorite.create({ data: { userId: user12.id, saleId: sale.id } });
    if (idx < 2) {
      await prisma.favorite.create({ data: { userId: user13.id, saleId: sale.id } });
    }
  }

  // TD-02: Item favorites — user12 likes items from followed organizers to reach 10+ likes total
  const itemsForLikes = items
    .filter((i: any) => i.status === 'AVAILABLE' &&
            (i.organizerId === organizers[0].id ||
             i.organizerId === organizers[1].id ||
             i.organizerId === organizers[2].id))
    .slice(0, 8);

  for (const item of itemsForLikes) {
    await prisma.favorite.create({ data: { userId: user12.id, itemId: item.id } });
  }

  console.log(`✅ Created ${4 + itemsForLikes.length} favorites (sales + items)`);

  // ── User badges ───────────────────────────────────────────────────────────
  console.log('🏅 Creating user badges...');
  const twoWeeksAgo = new Date(now.getTime() - 14 * 86400000);
  const oneWeekAgo = new Date(now.getTime() - 7 * 86400000);
  const twoDaysAgo = new Date(now.getTime() - 2 * 86400000);

  if (badgeMap.get('First Purchase')) {
    await prisma.userBadge.create({ data: { userId: user12.id, badgeId: badgeMap.get('First Purchase')!, awardedAt: oneWeekAgo } });
  }
  if (badgeMap.get('Sale Scout')) {
    await prisma.userBadge.create({ data: { userId: user12.id, badgeId: badgeMap.get('Sale Scout')!, awardedAt: twoDaysAgo } });
  }
  if (badgeMap.get('Trail Blazer')) {
    await prisma.userBadge.create({ data: { userId: user12.id, badgeId: badgeMap.get('Trail Blazer')!, awardedAt: new Date() } });
  }
  if (badgeMap.get('Social Butterfly')) {
    await prisma.userBadge.create({ data: { userId: user13.id, badgeId: badgeMap.get('Social Butterfly')!, awardedAt: oneWeekAgo } });
  }
  console.log('✅ Created user badges');

  // ── Wishlists + items ─────────────────────────────────────────────────────
  console.log('💝 Creating wishlists...');
  const wishlist1 = await prisma.wishlist.create({
    data: { userId: user12.id, name: 'Mid-Century Modern Hunt', occasion: 'decorating', isPublic: true },
  });
  const wishlist2 = await prisma.wishlist.create({
    data: { userId: user12.id, name: 'Vintage Jewelry', occasion: 'gifting', isPublic: false },
  });

  // WishlistItems must link to existing Item records
  const wishlistItemTargets = availItems.slice(0, 2);
  for (const target of wishlistItemTargets) {
    await prisma.wishlistItem.create({
      data: { wishlistId: wishlist1.id, itemId: target.id, note: 'Hoping to find this at the next sale!' },
    });
  }
  if (availItems[2]) {
    await prisma.wishlistItem.create({
      data: { wishlistId: wishlist2.id, itemId: availItems[2].id, note: 'Perfect for a gift.' },
    });
  }

  console.log('✅ Created wishlists');

  // ── Follows ───────────────────────────────────────────────────────────────
  console.log('🔔 Creating follows...');
  // user12 follows organizers 1, 2, 3
  for (const org of organizers.slice(0, 3)) {
    await prisma.follow.create({
      data: { userId: user12.id, organizerId: org.id },
    });
  }
  // user13 follows organizer 1
  await prisma.follow.create({ data: { userId: user13.id, organizerId: organizers[0].id } });
  console.log('✅ Created follows');

  // ── Sale RSVPs ────────────────────────────────────────────────────────────
  for (const sale of publishedSales.slice(0, 3)) {
    await prisma.saleRSVP.create({ data: { userId: user12.id, saleId: sale.id } });
  }
  if (publishedSales[0]) {
    await prisma.saleRSVP.create({ data: { userId: user13.id, saleId: publishedSales[0].id } });
  }
  console.log('✅ Created RSVPs');

  // ── Notifications ─────────────────────────────────────────────────────────
  console.log('🔔 Creating notifications...');
  const notifSale = publishedSales[0];
  if (notifSale) {
    await prisma.notification.create({
      data: { userId: user12.id, type: 'sale_alert', title: 'Sale starting soon!', body: `${notifSale.title} starts tomorrow. Don't miss it.`, link: `/sales/${notifSale.id}`, read: false },
    });
  }
  await prisma.notification.create({
    data: { userId: user12.id, type: 'badge', title: 'Badge earned: Trail Blazer! 🗺️', body: 'You completed your first treasure trail. +150 points added.', link: '/profile', read: true, createdAt: twoDaysAgo },
  });
  await prisma.notification.create({
    data: { userId: user12.id, type: 'purchase', title: 'Purchase confirmed', body: 'Your purchase has been confirmed. Arrange pickup with the organizer.', link: '/purchases', read: true, createdAt: oneWeekAgo },
  });
  await prisma.notification.create({
    data: { userId: user12.id, type: 'message', title: 'New message from organizer', body: 'The organizer replied to your question about the Eames chair.', link: '/messages', read: false, createdAt: new Date(now.getTime() - 3600000) },
  });
  await prisma.notification.create({
    data: { userId: user12.id, type: 'sale_alert', title: 'Wishlist match found!', body: 'An Eames chair was just listed near you — matches your wishlist.', link: '/wishlist', read: false, createdAt: new Date(now.getTime() - 86400000) },
  });
  await prisma.notification.create({
    data: { userId: user12.id, type: 'flash_deal', title: 'Flash deal ending soon', body: '30% off the Persian Rug — sale ends in 2 hours.', link: notifSale ? `/sales/${notifSale.id}` : '/sales', read: false, createdAt: new Date(now.getTime() - 7200000) },
  });
  // Organizer notifications
  await prisma.notification.create({
    data: { userId: users[1].id, type: 'system', title: 'New follower', body: 'A shopper started following your store.', link: '/organizer/dashboard', read: false },
  });
  console.log('✅ Created notifications');




  // ── Referrals ─────────────────────────────────────────────────────────────
  // user13 → referred user12; user12 → referred user14
  await prisma.referral.create({ data: { referrerId: user13.id, referredUserId: user12.id } });
  await prisma.referral.create({ data: { referrerId: user12.id, referredUserId: user14.id } });
  console.log('✅ Created referrals');

  // ── Missing Listing Bounties ──────────────────────────────────────────────
  // MissingListingBounty requires saleId — attach to active published sales
  if (publishedSales[0]) {
    await prisma.missingListingBounty.create({
      data: { saleId: publishedSales[0].id, userId: user12.id, description: 'Looking for an original Eames fiberglass shell chair, any color, any condition.', offerPrice: 300, status: 'OPEN' },
    });
  }
  if (publishedSales[1]) {
    await prisma.missingListingBounty.create({
      data: { saleId: publishedSales[1].id, userId: user12.id, description: 'Seeking a vintage Leica M3 camera in working condition with original case.', offerPrice: 400, status: 'OPEN' },
    });
  }
  if (publishedSales[2]) {
    await prisma.missingListingBounty.create({
      data: { saleId: publishedSales[2].id, userId: user13.id, description: 'Old Craftsman 10" table saw, any year pre-1985.', offerPrice: 150, status: 'OPEN' },
    });
  }
  console.log('✅ Created bounties');

  // ── Item Reservations / Holds (TD-02 additional: 2-3 holds for user3/organizer) ──────
  console.log('📌 Creating item reservations...');
  const holdItems = items
    .filter((i: any) => organizers[2] && i.organizerId === organizers[2].id && i.status === 'AVAILABLE')
    .slice(0, 3);

  const tomorrowPlus3Days = new Date(now);
  tomorrowPlus3Days.setDate(tomorrowPlus3Days.getDate() + 3);

  for (const [idx, item] of holdItems.entries()) {
    await prisma.itemReservation.create({
      data: {
        itemId:    item.id,
        userId:    [user12.id, user13.id, user15.id][idx],
        status:    idx === 0 ? 'CONFIRMED' : 'PENDING',
        expiresAt: tomorrowPlus3Days,
        note:      ['Held for Saturday pickup', 'Customer will confirm by Friday', 'On hold pending payment'][idx],
      },
    });
  }
  console.log(`✅ Created ${holdItems.length} item reservations`);

  // ── Reviews / Reputation Records (TD-02 additional: 2-3 reputation entries) ──────────
  console.log('⭐ Creating item reviews...');
  const soldItemsForReviews = items
    .filter((i: any) => i.status === 'SOLD' || i.status === 'RESERVED')
    .slice(0, 3);

  for (const [idx, item] of soldItemsForReviews.entries()) {
    await prisma.review.create({
      data: {
        saleId:      item.saleId,
        userId:      [user12.id, user13.id, user15.id][idx],
        rating:      [5, 4, 5][idx],
        comment:     ['Arrived in perfect condition. The organizer was very helpful with questions.', 'Item matched the photos well. Fair price for the quality.', 'Exactly what I was looking for. Will shop here again!'][idx],
        createdAt:   [twoWeeksAgo, oneWeekAgo, twoDaysAgo][idx],
      },
    });
  }
  console.log(`✅ Created ${soldItemsForReviews.length} reviews`);

  // ── User Streaks ──────────────────────────────────────────────────────────
  // unique per [userId, type] — types: 'visit' | 'save' | 'buy'
  await prisma.userStreak.create({ data: { userId: user12.id, type: 'visit', currentStreak: 5,  longestStreak: 5,  lastActivityDate: now } });
  await prisma.userStreak.create({ data: { userId: user12.id, type: 'buy',   currentStreak: 2,  longestStreak: 3,  lastActivityDate: twoDaysAgo } });
  await prisma.userStreak.create({ data: { userId: users[1].id, type: 'visit', currentStreak: 12, longestStreak: 30, lastActivityDate: now } });
  await prisma.userStreak.create({ data: { userId: users[2].id, type: 'visit', currentStreak: 8,  longestStreak: 45, lastActivityDate: now } });
  console.log('✅ Created user streaks');


  // ── Points Transactions ───────────────────────────────────────────────────
  console.log('💰 Creating points transactions...');
  await prisma.pointsTransaction.create({ data: { userId: user12.id, type: 'PURCHASE', points: 50,  description: 'First Purchase badge awarded',  createdAt: oneWeekAgo } });
  await prisma.pointsTransaction.create({ data: { userId: user12.id, type: 'REVIEW',   points: 100, description: 'Referral bonus — referred user14', createdAt: twoDaysAgo } });
  await prisma.pointsTransaction.create({ data: { userId: user12.id, type: 'VISIT',    points: 150, description: 'Trail Blazer badge awarded',       createdAt: new Date() } });
  await prisma.pointsTransaction.create({ data: { userId: users[1].id, type: 'PURCHASE', points: 500, description: 'Monthly PRO organizer bonus',    createdAt: oneWeekAgo } });
  await prisma.pointsTransaction.create({ data: { userId: users[2].id, type: 'PURCHASE', points: 1000, description: 'Monthly TEAMS organizer bonus', createdAt: oneWeekAgo } });
  await prisma.pointsTransaction.create({ data: { userId: user13.id, type: 'PURCHASE', points: 50, description: 'First Purchase badge awarded',      createdAt: twoWeeksAgo } });
  console.log('✅ Created points transactions');

  // ── Conversations + Messages ──────────────────────────────────────────────
  console.log('💬 Creating conversations and messages...');
  const org1 = organizers[0]; // organizer for users[0]
  const org2 = organizers[1]; // organizer for users[1]

  if (publishedSales.find((s: any) => s.organizerId === org1.id)) {
    const saleForConvo1 = publishedSales.find((s: any) => s.organizerId === org1.id)!;
    const convo1 = await prisma.conversation.create({
      data: { shopperUserId: user12.id, organizerId: org1.id, saleId: saleForConvo1.id },
    });
    await prisma.message.create({
      data: { conversationId: convo1.id, senderId: user12.id, body: 'Hi! Is the mid-century dresser still available?', createdAt: new Date(now.getTime() - 86400000 * 2) },
    });
    await prisma.message.create({
      data: { conversationId: convo1.id, senderId: users[0].id, body: "Yes, it's available! Comes with original hardware. Great condition.", createdAt: new Date(now.getTime() - 86400000 * 2 + 3600000) },
    });
    await prisma.message.create({
      data: { conversationId: convo1.id, senderId: user12.id, body: 'Wonderful! Will you hold it if I come Saturday morning?', createdAt: new Date(now.getTime() - 86400000) },
    });
  }

  // Find a sale belonging to org2 for second conversation
  const saleForConvo2 = publishedSales.find((s: any) => s.organizerId === org2.id);
  if (saleForConvo2 && saleForConvo2.id !== (publishedSales.find((s: any) => s.organizerId === org1.id) ?? {}).id) {
    const convo2 = await prisma.conversation.create({
      data: { shopperUserId: user12.id, organizerId: org2.id, saleId: saleForConvo2.id },
    });
    await prisma.message.create({
      data: { conversationId: convo2.id, senderId: user12.id, body: 'Is there flexibility on the Persian rug pricing?', createdAt: new Date(now.getTime() - 86400000 * 3) },
    });
    await prisma.message.create({
      data: { conversationId: convo2.id, senderId: users[1].id, body: 'Best I can do is $700 cash — it is priced below market for a genuine Tabriz.', createdAt: new Date(now.getTime() - 86400000 * 3 + 7200000) },
    });
  }
  console.log('✅ Created conversations and messages');

  // ── OS-03: Workspace record for user2 (PRO organizer) ─────────────────────
  console.log('🏢 Creating workspace for user2...');
  const user2 = users[1]; // user2@example.com — PRO organizer
  const workspace = await (prisma as any).organizerWorkspace.create({
    data: {
      name: 'FindA.Sale Premium Workspace',
      slug: 'pro-workspace-user2',
      ownerId: org2.id,
    },
  });
  console.log('✅ Created workspace');

  // ── FR-01: Completed PRO-tier sale with purchase transactions ──────────────
  console.log('💳 Creating completed sale with purchases for user2...');
  const completedSaleStartDate = new Date(now);
  completedSaleStartDate.setMonth(completedSaleStartDate.getMonth() - 2);
  const completedSaleEndDate = new Date(completedSaleStartDate);
  completedSaleEndDate.setDate(completedSaleEndDate.getDate() + 1);

  const completedSale = await prisma.sale.create({
    data: {
      organizerId: org2.id,
      title: 'Premium Estate Clearance - Completed Sale',
      description: 'High-value estate sale featuring curated antiques and collectibles. All items sold.',
      startDate: completedSaleStartDate,
      endDate: completedSaleEndDate,
      address: '2847 Wealthy St',
      city: SEED_CONFIG.city,
      state: SEED_CONFIG.state,
      zip: SEED_CONFIG.zips[1],
      lat: SEED_CONFIG.centerLat + 0.02,
      lng: SEED_CONFIG.centerLng - 0.02,
      status: 'ENDED',
      photoUrls: [salePhotoUrls[0]],
      tags: ['antiques', 'collectibles', 'vintage'],
    },
  });

  // Create items for the completed sale
  const completedSaleItems = [];
  const completedItemSpecs = [
    { title: 'Victorian Mahogany Secretary Desk', price: 450.00, category: 'furniture', condition: 'excellent' },
    { title: 'Signed Oil Painting - Landscape', price: 800.00, category: 'art', condition: 'excellent' },
  ];

  for (const spec of completedItemSpecs) {
    const item = await prisma.item.create({
      data: {
        saleId: completedSale.id,
        title: spec.title,
        description: `Premium ${spec.category} item in ${spec.condition} condition. Authenticated and appraised.`,
        price: spec.price,
        status: 'SOLD',
        category: spec.category,
        condition: spec.condition,
        photoUrls: [photosByCategory[spec.category as keyof typeof photosByCategory]?.[0] ?? photosByCategory.furniture[0]],
        embedding: [],
      },
    });
    completedSaleItems.push(item);
  }

  // Create completed purchases with PAID status
  for (let i = 0; i < completedSaleItems.length; i++) {
    const item = completedSaleItems[i];
    const buyerIndex = 20 + i; // Different shoppers
    const buyer = users[buyerIndex];

    await prisma.purchase.create({
      data: {
        userId: buyer.id,
        itemId: item.id,
        saleId: completedSale.id,
        amount: item.price ?? 100.00,
        platformFeeAmount: (item.price ?? 100.00) * 0.10,
        status: 'PAID',
        source: 'ONLINE',
        stripePaymentIntentId: `pi_test_completed_${uuidv4().substring(0, 16)}`,
      },
    });
  }

  console.log('✅ Created completed sale with 2 items and 2 PAID purchases');

  // ── QA Test Data: Blocked/Unverified Queue Scenarios ────────────────────────

  // #75 — Tier Lapse Logic: PRO organizer with expired subscription
  console.log('⏰ Creating tier lapse test data for #75...');
  const lapseTestUser = await prisma.user.create({
    data: {
      email: 'tier-lapse-test@example.com',
      password: defaultPassword,
      name: 'Lapse Test Organizer',
      role: 'ORGANIZER',
      roles: ['USER', 'ORGANIZER'],
      phone: '616-555-9901',
      referralCode: `REF-LAPSE-${uuidv4().substring(0, 8).toUpperCase()}`,
    },
  });

  const lapseOrganizer = await prisma.organizer.create({
    data: {
      userId: lapseTestUser.id,
      businessName: 'Lapsed PRO Estate Sales',
      phone: '616-555-9901',
      address: '9999 Expired St, Grand Rapids, MI 49503',
      bio: 'Testing tier lapse behavior with expired subscription',
      subscriptionTier: 'PRO',
      subscriptionStatus: 'past_due', // Subscription expired
      trialEndsAt: new Date(now.getTime() - 30 * 86400000), // Expired 30 days ago
      stripeSubscriptionId: 'sub_test_lapse_expired',
    },
  });

  console.log(`✅ Created tier lapse test organizer: tier-lapse-test@example.com`);

  // Rarity Boost gate: Low-XP shopper (under 50 XP threshold for RARITY_BOOST sink)
  console.log('🔮 Creating low-XP shopper for rarity boost gate test #236...');
  const lowXpShopper = await prisma.user.create({
    data: {
      email: 'low-xp-shopper@example.com',
      password: defaultPassword,
      name: 'Novice Explorer',
      role: 'USER',
      roles: ['USER'],
      phone: '616-555-9902',
      referralCode: `REF-LOWXP-${uuidv4().substring(0, 8).toUpperCase()}`,
      guildXp: 10, // Only 10 XP — far below 50 XP cost for rarity boost
      explorerRank: 'INITIATE', // Lowest rank
      lastXpActivityAt: new Date(now.getTime() - 7 * 86400000), // Last activity 1 week ago
    },
  });

  console.log(`✅ Created low-XP shopper: low-xp-shopper@example.com (10 XP, INITIATE rank)`);

  // #235 — DonationModal: CHARITY sale ready to close
  console.log('🎁 Creating charity sale for donation modal test #235...');
  const charityOrg = organizers[5]; // Use an existing organizer
  const charityStartDate = new Date(now);
  charityStartDate.setDate(charityStartDate.getDate() - 1);
  const charityEndDate = new Date(now);
  charityEndDate.setHours(charityEndDate.getHours() + 2); // Ending very soon

  const charitySale = await prisma.sale.create({
    data: {
      organizerId: charityOrg.id,
      title: 'Charity Estate Liquidation - Closing Soon',
      description: 'All proceeds benefit the Grand Rapids Children\'s Museum. Closing in 2 hours!',
      startDate: charityStartDate,
      endDate: charityEndDate,
      address: '3847 Charity Lane',
      city: citiesByOrganizer[5],
      state: statesByOrganizer[5],
      zip: zipsByState[statesByOrganizer[5]][5 % zipsByState[statesByOrganizer[5]].length],
      lat: SEED_CONFIG.centerLat + 0.03,
      lng: SEED_CONFIG.centerLng + 0.03,
      status: 'PUBLISHED',
      publishedAt: new Date(now.getTime() - 86400000),
      photoUrls: [salePhotoUrls[3]],
      tags: ['charity', 'fundraiser', 'closing-soon'],
      saleType: 'ESTATE', // CHARITY flag would be via donation relation, not saleType enum
    },
  });

  // Create donation record for this sale
  const charityDonation = await prisma.saleDonation.create({
    data: {
      saleId: charitySale.id,
      organizerId: charityOrg.id,
      charityName: 'Grand Rapids Children\'s Museum',
      charityEin: '38-1234567',
      charityAddress: '123 Museum Dr, Grand Rapids, MI 49503',
      totalEstimatedValue: new Decimal('2500.00'),
      notes: 'Estate sale proceeds support youth science programs',
    },
  });

  // Create items for charity sale
  const charityItems = [];
  const charityItemSpecs = [
    { title: 'Set of 6 Mid-Century Dining Chairs', price: 450.00 },
    { title: 'Vintage Persian Area Rug', price: 600.00 },
    { title: 'Collection of Vintage Glassware', price: 200.00 },
  ];

  for (const spec of charityItemSpecs) {
    const item = await prisma.item.create({
      data: {
        saleId: charitySale.id,
        title: spec.title,
        description: `Quality ${spec.title.toLowerCase()}. Proceeds benefit charity.`,
        price: spec.price,
        status: 'AVAILABLE',
        category: 'furniture',
        condition: 'excellent',
        photoUrls: [photosByCategory.furniture[Math.floor(Math.random() * photosByCategory.furniture.length)]],
        embedding: [],
      },
    });
    charityItems.push(item);
  }

  console.log(`✅ Created CHARITY sale: ${charitySale.id} (ends in 2 hours, 3 items for donation testing)`);

  // #223 — Holds/Reservations: Sale with reserved items
  console.log('📌 Creating holds/reservations for test #223...');
  const holdTestSale = publishedSales[3] || sales[10]; // Use a published active sale
  const holdTestItems = items
    .filter((i: any) => i.saleId === holdTestSale.id && i.status === 'AVAILABLE')
    .slice(0, 2);

  if (holdTestItems.length > 0) {
    // Create a reservation for the first item
    const holdUser = users[15]; // Use an existing shopper
    const reservationExpiry = new Date(now);
    reservationExpiry.setHours(reservationExpiry.getHours() + 48);

    const reservation = await prisma.itemReservation.create({
      data: {
        itemId: holdTestItems[0].id,
        userId: holdUser.id,
        status: 'CONFIRMED',
        expiresAt: reservationExpiry,
        holdDurationMinutes: 48 * 60,
        note: 'Test hold — reserved for QA testing',
        fraudScore: 0.0,
        fraudFlags: [],
      },
    });

    console.log(`✅ Created item reservation: ${holdTestItems[0].id} held by user15 until ${reservationExpiry.toISOString()}`);
  } else {
    console.log('⚠️  No available items in holdTestSale for reservation (may be sold out) — test #223 incomplete');
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  const totalPurchases = purchasesCreated.length + 6;
  const totalFavorites = 4 + itemsForLikes.length;
  const totalHolds = holdItems.length;
  const totalReviews = soldItemsForReviews.length;

  // ─── REAL ACCOUNTS (survive database nuke) ───────────────────────────────
  // These are Patrick's production accounts. Always seeded so local dev
  // matches the real account structure. They get SEED_PASSWORD too.

  const patrickAdmin = await prisma.user.upsert({
    where: { email: adminSeedEmail },
    update: { name: process.env.ADMIN_SEED_NAME || 'Admin', role: 'ADMIN', roles: ['USER', 'ORGANIZER', 'ADMIN'] },
    create: {
      email: adminSeedEmail,
      name: process.env.ADMIN_SEED_NAME || 'Admin',
      password: defaultPassword,
      role: 'ADMIN',
      roles: ['USER', 'ORGANIZER', 'ADMIN'],
    },
  });
  await prisma.organizer.upsert({
    where: { userId: patrickAdmin.id },
    update: { subscriptionTier: 'TEAMS', subscriptionStatus: 'active' },
    create: {
      userId: patrickAdmin.id,
      businessName: 'FindA.Sale Admin',
      phone: '616-555-0001',
      address: '123 Main St, Grand Rapids, MI 49503',
      bio: 'Platform administrator',
      subscriptionTier: 'TEAMS',
      subscriptionStatus: 'active',
    },
  });

  const artifactUser = await prisma.user.upsert({
    where: { email: testOrganizerEmail },
    update: { name: 'Artifact MI', role: 'ORGANIZER', roles: ['USER', 'ORGANIZER'] },
    create: {
      email: testOrganizerEmail,
      name: 'Artifact MI',
      password: defaultPassword,
      role: 'ORGANIZER',
      roles: ['USER', 'ORGANIZER'],
    },
  });
  await prisma.organizer.upsert({
    where: { userId: artifactUser.id },
    update: { subscriptionTier: 'TEAMS', subscriptionStatus: 'active' },
    create: {
      userId: artifactUser.id,
      businessName: 'Artifact MI',
      phone: '616-555-0002',
      address: '456 Commerce Ave, Grand Rapids, MI 49504',
      bio: 'Estate sales and antique liquidation specialist',
      subscriptionTier: 'TEAMS',
      subscriptionStatus: 'active',
    },
  });
  // ─────────────────────────────────────────────────────────────────────────

  console.log('\n✨ Seed complete!');
  console.log('\n📋 Data Summary:');
  console.log(`  • Users:            23 (user1=TEAMS organizer, user2=PRO organizer, user3=SIMPLE organizer, user11=unclaimed organizer, user12=primary shopper)`);
  console.log(`  • Organizers:       11 (tiers: 1×TEAMS, 1×PRO, 9×SIMPLE; user11=unclaimed w/ isClaimed=false) [#361 test]`);
  console.log(`  • Sales:            ${sales.length} (8 upcoming, 8 active, 5 ended, 4 draft)`);
  console.log(`  • Items:            ${items.length} + ${auctionItems.length} auction items [TD-04: stable picsum.photos URLs]`);
  console.log(`  • Auction items:    ${auctionItems.length} (Ansel Adams print, Tiffany lamp, Vintage Rolex)`);
  console.log(`  • Purchases:        ${totalPurchases} [TD-02: 6 for user12 — exceeds 5+ requirement]`);
  console.log(`  • Bids:             9 (user12 winning on Adams print, outbid on Tiffany lamp)`);
  console.log(`  • Favorites/Likes:  ${totalFavorites} (4 sales + ${itemsForLikes.length} items) [TD-02: ${totalFavorites}+ for user12]`);
  console.log(`  • Badges:           ${allBadges.length} types | user12 has 3 badges [TD-03: ✓ complete]`);
  console.log(`  • Wishlists:        2 for user12 with items`);
  console.log(`  • Notifications:    7 (6 for user12, 1 for organizer)`);
  console.log(`  • Follows:          4 follows (user12 → orgs 1-3)`);
  console.log(`  • Referrals:        2 (user13→user12→user14 chain)`);
  console.log(`  • Bounties:         3 (2 for user12, 1 for user13)`);
  console.log(`  • Item Holds:       ${totalHolds} (user3 organizer) [NEW: TD-02 additional data]`);
  console.log(`  • Reviews:          ${totalReviews} (with ratings 4-5) [NEW: TD-02 additional data]`);
  console.log(`  • User streaks:     4 records`);
  console.log(`  • Points tx:        6`);
  console.log(`  • Conversations:    up to 2 | Messages: up to 5`);
  console.log('\n🔑 Test accounts (password: the SEED_PASSWORD you set):');
  console.log('   user1@example.com     — TEAMS organizer (no admin)');
  console.log('   user2@example.com     — PRO organizer [TD-01: Stripe acct_test_user2]');
  console.log('   user3@example.com     — SIMPLE organizer [TD-01: Stripe acct_test_user3]');
  console.log('   user11@example.com    — Unclaimed organizer [#361 test: isClaimed=false, isUnmanagedListing=true]');
  console.log('   user12@example.com    — Shopper [TD-02: 6+ purchases, 10+ likes, badges, trail, reviews, holds]');
  console.log('\n🔑 Real accounts (password: the SEED_PASSWORD you set):');
  console.log(`   ${adminSeedEmail}      — ADMIN + TEAMS organizer`);
  console.log(`   ${testOrganizerEmail}  — TEAMS organizer (Artifact MI)`);
}

main()
  .catch((e) => {
    console.error('❌ Seed error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
