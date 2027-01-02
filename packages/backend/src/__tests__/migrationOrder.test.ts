/**
 * A CONCURRENTLY index build can be cut off, and `prisma migrate deploy` then stops: everything sorted after it stays
 * unapplied while the new code goes live. So in a release, columns and tables come first and those builds last.
 */
import fs from 'fs';
import path from 'path';

const DIR = path.resolve(__dirname, '../../../database/prisma/migrations');
const SINCE = 'z20261230'; // earlier ones are applied, and an applied migration can't be renamed

it('adds no column or table behind an index that is built while the site is live', () => {
  const sql = fs.readdirSync(DIR).filter((name) => name >= SINCE && fs.statSync(path.join(DIR, name)).isDirectory()).sort()
    .map((name) => ({ name, text: fs.readFileSync(path.join(DIR, name, 'migration.sql'), 'utf8').replace(/--.*$/gm, '') }));
  const releases = new Map<string, string[]>(); // by the day in the name
  for (const { name, text } of sql) {
    const day = name.slice(0, 9);
    const building = releases.get(day) ?? [];
    if (/\bCONCURRENTLY\b/i.test(text)) building.push(name);
    else if (/ADD\s+COLUMN|CREATE\s+TABLE/i.test(text)) expect({ migration: name, queuedBehind: building }).toEqual({ migration: name, queuedBehind: [] });
    releases.set(day, building);
  }
});
