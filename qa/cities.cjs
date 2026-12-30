// City pages look their centre up on the internet, which the test copy cannot reach. Gives every city slug named in the
// frontend a saved centre in the CI database instead.
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { PrismaClient } = createRequire(path.resolve('packages/backend/package.json'))('@prisma/client');
if (!/@localhost:5432\/findasale_test$/.test(process.env.DATABASE_URL || '')) throw new Error('refusing: not the CI database');
const slugs = new Set(['paw-paw-mi', 'mattawan-mi', 'grand-rapids-mi']);
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|\.next|public/.test(e.name)) walk(p); }
    else if (/\.(tsx?|json)$/.test(e.name)) for (const m of fs.readFileSync(p, 'utf8').matchAll(/['"`/]([a-z][a-z0-9.-]*-[a-z]{2})['"`]/g)) slugs.add(m[1]);
  }
};
walk('packages/frontend');
const db = new PrismaClient();
db.cityCoordinate.createMany({
  data: [...slugs].map((slug) => ({ slug, city: slug.slice(0, -3).replace(/-/g, ' '), state: slug.slice(-2).toUpperCase(), lat: 42.96, lng: -85.67, source: 'nominatim-place' })),
  skipDuplicates: true,
}).then((r) => console.log('cities', r.count)).then(() => db.$disconnect());
