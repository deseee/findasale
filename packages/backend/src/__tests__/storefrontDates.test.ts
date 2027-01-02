/** A storefront is always open; the dates stored on it are placeholders and months old. */
import fs from 'fs';
import path from 'path';
import { formatSaleDate, formatSaleDateRange } from '../utils/saleTimeZone';

const storefront = { isOngoing: true, startDate: new Date('2026-06-29T00:00:00Z'), endDate: new Date('2026-07-29T00:00:00Z'), state: 'MI', sourceName: null };

it('emails, print kits and posts say "Always open", not a sale of last summer', () => {
  expect(formatSaleDate(storefront, 'startDate')).toBe('Always open');
  expect(formatSaleDateRange(storefront)).toBe('Always open');
  expect(formatSaleDateRange({ ...storefront, isOngoing: false })).not.toBe('Always open');
});

it('the organizer profile says which sales are storefronts', () => {
  const routes = fs.readFileSync(path.join(__dirname, '../routes/organizers.ts'), 'utf8');
  const dated = routes.match(/startDate: true,\s+endDate: true,/g) ?? [];
  const told = routes.match(/startDate: true,\s+endDate: true,\s+isOngoing: true/g) ?? [];
  expect(dated.length).toBeGreaterThan(0);
  expect(told).toHaveLength(dated.length);
});
