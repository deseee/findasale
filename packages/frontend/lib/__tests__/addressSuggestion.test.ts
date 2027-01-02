/**
 * What an address suggestion shows, and the town rule that this package shares with the backend.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { suggestionLines } from '../addressSuggestion';
import { geocodedTown } from '../geocodedTown';

const pawPaw = {
  displayName: '219, East Michigan Avenue, Paw Paw Township, Van Buren County, Michigan, 49079, United States',
  lat: 42.2, lng: -85.9, address: '219 East Michigan Avenue', city: 'Paw Paw', state: 'MI', zip: '49079',
};

test('the street is on the first line, and what a pick fills in on the second', () => {
  assert.deepEqual(suggestionLines(pawPaw), ['219 East Michigan Avenue', 'Paw Paw, MI 49079']);
  assert.deepEqual(suggestionLines({ ...pawPaw, displayName: `Corner Shop, ${pawPaw.displayName}` }), ['219 East Michigan Avenue', 'Corner Shop, Paw Paw, MI 49079']);
  assert.deepEqual(suggestionLines({ ...pawPaw, displayName: 'East Michigan Avenue, Paw Paw', address: 'East Michigan Avenue', zip: '' }), ['East Michigan Avenue', 'Paw Paw, MI']);
});

test('without a street or a city, what the geocoder says is still shown', () => {
  assert.deepEqual(suggestionLines({ ...pawPaw, displayName: 'Paw Paw, Van Buren County, Michigan', address: '' }), ['Paw Paw', 'Van Buren County, Michigan']);
  assert.deepEqual(suggestionLines({ ...pawPaw, displayName: '9, Elm Road, Van Buren County, Michigan', address: '9 Elm Road', city: '' }), ['9 Elm Road', 'Van Buren County, Michigan']);
});

test('the route planner takes the town by the same rule as the address form', () => {
  assert.equal(geocodedTown({ town: 'Paw Paw Township', village: 'Paw Paw' }), 'Paw Paw');
  const root = path.join(__dirname, '../../..');
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  assert.equal(read('frontend/lib/geocodedTown.ts'), read('backend/src/utils/geocodedTown.ts'));
  assert.match(read('frontend/components/RouteBuilder.tsx'), /city: geocodedTown\(data\.address\)/);
  // No other file picks one of the names by itself.
  for (const dir of ['frontend/components', 'frontend/pages', 'frontend/lib', 'backend/src']) {
    for (const file of (fs.readdirSync(path.join(root, dir), { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !f.includes('__tests__'))) {
      assert.doesNotMatch(read(path.join(dir, file)), /\.town\s*(\|\||\?\?)|(\|\||\?\?)\s*[\w.]+\.(town|village)\b/, file);
    }
  }
});
