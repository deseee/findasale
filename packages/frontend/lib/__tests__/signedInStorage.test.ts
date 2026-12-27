/**
 * Tests for lib/signedInStorage.ts, the service worker's API rule, and the pages that rely on both.
 * Run: npm test   (node:test through tsx, no extra dependencies)
 */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  API_CACHE_NAMES,
  clearSignedInStorage,
  isOfflineFailure,
  readRegisterSession,
  saveRegisterSession,
} from '../signedInStorage';

const HERE = typeof __dirname !== 'undefined' ? __dirname : path.join(process.cwd(), 'lib', '__tests__');
const read = (p: string) => fs.readFileSync(path.resolve(HERE, '..', '..', p), 'utf8');

const store = new Map<string, string>();
const deletedCaches: string[] = [];
beforeEach(() => {
  store.clear();
  deletedCaches.length = 0;
  (globalThis as any).sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  (globalThis as any).caches = { delete: async (name: string) => { deletedCaches.push(name); return true; } };
});

const USER = { id: 'u1', name: 'Sam', role: 'ORGANIZER', roles: ['ORGANIZER'], organizerTier: 'PRO', email: 'sam@example.com', points: 3 };

test('the register restart data round-trips, holds only what the register needs, and expires after a day', () => {
  const now = Date.now();
  saveRegisterSession(USER, { sales: [{ id: 's1' }] }, now);
  const saved = readRegisterSession(now + 1000);
  assert.deepEqual(saved?.user, { id: 'u1', name: 'Sam', role: 'ORGANIZER', roles: ['ORGANIZER'], organizerTier: 'PRO' });
  assert.deepEqual(saved?.context, { sales: [{ id: 's1' }] });
  assert.equal(readRegisterSession(now + 25 * 60 * 60 * 1000), null);
});

test('unreadable or missing data is treated as nothing saved', () => {
  assert.equal(readRegisterSession(), null);
  store.set('fas_register_session', '{broken');
  assert.equal(readRegisterSession(), null);
});

test('clearing removes the register data and every API cache', async () => {
  saveRegisterSession(USER, {});
  await clearSignedInStorage();
  assert.equal(readRegisterSession(), null);
  assert.deepEqual(deletedCaches, API_CACHE_NAMES);
});

test('only a request that never reached the server counts as offline', () => {
  assert.equal(isOfflineFailure({ isAxiosError: true }), true);
  assert.equal(isOfflineFailure({ isAxiosError: true, response: { status: 503, data: { error: 'Offline' } } }), true);
  assert.equal(isOfflineFailure({ isAxiosError: true, response: { status: 401, data: {} } }), false);
  assert.equal(isOfflineFailure({ isAxiosError: true, response: { status: 503, data: { error: 'Unavailable' } } }), false);
  assert.equal(isOfflineFailure(new Error('bug')), false);
});

test('the service worker keeps no API answers and removes the ones an earlier version kept', () => {
  const config = read('next.config.js');
  const start = config.indexOf('urlPattern: /^https?:\\/\\/.*\\/api\\/.*/i');
  assert.ok(start > 0, 'API rule not found');
  assert.match(config.slice(start, config.indexOf('}', start)), /handler: 'NetworkOnly'/);
  assert.doesNotMatch(config, /cacheName: 'api-cache'/);
  const worker = read('worker/index.js');
  for (const name of API_CACHE_NAMES) assert.ok(worker.includes(`caches.delete('${name}')`));
});

test('logout and a removed account both clear the signed-in storage', () => {
  const auth = read('components/AuthContext.tsx');
  const logout = auth.slice(auth.indexOf('const logout = useCallback'), auth.indexOf('const updateUser'));
  assert.match(logout, /clearSignedInStorage\(\)/);
  const api = read('lib/api.ts');
  const removed = api.slice(api.indexOf('const handleAccountDeleted'), api.indexOf('// Add a response interceptor'));
  assert.match(removed, /clearSignedInStorage\(\)/);
});

test('the EBTH proxy requires the shared secret and answers plain text', () => {
  const src = read('pages/api/proxy/ebth.ts');
  assert.ok(src.indexOf('isAuthorizedProxyRequest(') < src.indexOf('await fetch('));
  assert.match(src, /'Content-Type', 'text\/plain; charset=utf-8'/);
  assert.match(src, /'X-Content-Type-Options', 'nosniff'/);
});
