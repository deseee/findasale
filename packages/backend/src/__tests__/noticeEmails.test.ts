/**
 * Mail about holds, sold items and messages goes out as 'notice' mail, which has a daily budget of its own (2026-12-30), and
 * placing holds has a limit per account. No email is sent and no database is used.
 */
const mockSend = jest.fn();
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: unknown[]) => mockSend(...a) } } }));
jest.mock('../lib/prisma', () => ({ prisma: { deferredEmail: { create: jest.fn(() => { throw new Error('not saved for later'); }) } } }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isHardSuppressed: jest.fn(async () => false) }, isEmailDomainBlocked: () => false }));

import http from 'http';
import fs from 'fs';
import path from 'path';
import express from 'express';
import { sendHoldPlacedAlert, sendHoldPlacedToShopper, sendHoldStatusToShopper, sendItemSoldAlert } from '../services/saleAlertEmailService';
import { sendNewMessageEmail } from '../services/messageEmailService';
import { placeHoldLimiter } from '../middleware/rateLimiter';

const RUN = `notice-${Date.now()}`;
const organizer = { organizerEmail: `${RUN}@shop.net`, organizerName: 'Pat', itemTitle: 'Lamp', saleTitle: 'Sale', saleId: RUN };
const shopper = { shopperEmail: `${RUN}@shopper.net`, shopperName: 'Sam', itemTitle: 'Lamp', itemId: RUN };
const all = () => Promise.all([
  sendHoldPlacedAlert({ ...organizer, shopperUserId: 'u1' }),
  sendHoldPlacedToShopper({ ...shopper, saleTitle: 'Sale', expiresAt: new Date() }),
  sendHoldStatusToShopper({ ...shopper, action: 'confirmed' }),
  sendItemSoldAlert({ ...organizer, price: 5 }),
  sendNewMessageEmail({ recipientEmail: 'a@shop.net', recipientName: 'A', senderName: 'B', saleTitle: null, conversationId: 'c1', messagePreview: 'Hi' }),
]);

beforeEach(() => {
  mockSend.mockReset().mockResolvedValue({ sent: true });
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

it('all of them are notice mail, and a used-up budget is no error', async () => {
  mockSend.mockResolvedValue({ sent: false, reason: 'daily_notice_budget' });
  await all();
  expect(mockSend.mock.calls.map(([m]) => m.category)).toEqual(Array(5).fill('notice'));
  expect(console.error).not.toHaveBeenCalled();
  expect((console.log as jest.Mock).mock.calls.flat().filter((l) => /\bsent to\b/i.test(String(l)))).toEqual([]);
});

it('placing holds is limited per account, with a message the page can show', async () => {
  const app = express();
  app.use((req: any, _res, next) => { req.user = { id: req.headers['x-user'] }; next(); });
  app.post('/', placeHoldLimiter, (_req, res) => { res.json({ ok: true }); });
  const server: http.Server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const url = `http://127.0.0.1:${(server.address() as any).port}/`;
  const post = (user: string) => fetch(url, { method: 'POST', headers: { 'x-user': `${RUN}-${user}` } });
  try {
    for (let i = 0; i < 30; i++) expect((await post('a')).status).toBe(200);
    const refused = await post('a');
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ message: expect.stringContaining('Wait a few minutes') });
    expect((await post('b')).status).toBe(200);
  } finally {
    await new Promise((r) => server.close(r));
  }
  const routes = fs.readFileSync(path.join(__dirname, '../routes/reservations.ts'), 'utf8');
  expect(routes).toMatch(/router\.post\('\/', placeHoldLimiter, placeHold\)/);
  expect(routes.indexOf('router.use(authenticate)')).toBeLessThan(routes.indexOf("router.post('/', placeHoldLimiter"));
});
