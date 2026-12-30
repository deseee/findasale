/**
 * Changing the Square account a consignor is paid through: services/consignorPayoutAccountService.ts and the organizer
 * routes for it in consignorController.ts. Runs on the in-memory database; Square and the mails are mocks.
 */
jest.mock('../lib/prisma', () => {
  const { createFakeDb } = require('./__fixtures__/fakeLedgerDb');
  return { prisma: createFakeDb() };
});
jest.mock('../services/consignorEmailService', () => ({
  sendConsignorPayoutAccountConfirmation: jest.fn(),
  sendConsignorPayoutAccountEarlierAddressNotice: jest.fn(),
  sendConsignorSquareConnectedNotice: jest.fn(),
  sendOrganizerConsignorSquareConnectedNotice: jest.fn(),
  sendOrganizerPayoutAccountWaiting: jest.fn(),
}));
jest.mock('../services/consignorAgreementService', () => ({ renderConsignorAgreementForConsignor: jest.fn() }));
jest.mock('../services/squareConnectService', () => ({ fetchAndCheckSquareBankFingerprints: jest.fn(async () => undefined) }));
jest.mock('../services/consignorSquareDisconnectService', () => ({ revokeConsignorSquareConnection: jest.fn(async () => undefined), revokeForgottenPayoutAccount: jest.fn(async () => undefined) }));
jest.mock('../utils/tokenCrypto', () => ({ decryptToken: (v: string) => v.replace('enc:', ''), encryptToken: (v: string) => `enc:${v}` }));

import { createHash } from 'crypto';
import { prisma } from '../lib/prisma';
import { fetchAndCheckSquareBankFingerprints } from '../services/squareConnectService';
import { revokeConsignorSquareConnection, revokeForgottenPayoutAccount } from '../services/consignorSquareDisconnectService';
import {
  announcePendingPayoutAccount,
  confirmPayoutAccountWithCode,
  loadPendingPayoutAccounts,
  resendPayoutAccountConfirmation,
  saveConsignorSquareAccount,
} from '../services/consignorPayoutAccountService';
import { consignorSquareDisconnectData } from '../utils/consignorSquareStatus';
import { confirmConsignorPayoutAccount, discardConsignorPayoutAccount, resendConsignorPayoutConfirmation } from '../controllers/consignorController';

const db = prisma as any;
const fake = db.__fake;
const m: Record<string, jest.Mock> = jest.requireMock('../services/consignorEmailService');
let ws: any;

beforeEach(() => {
  for (const k of Object.keys(fake.store)) fake.store[k] = [];
  for (const f of Object.values(m)) f.mockReset().mockResolvedValue({ sent: true });
  (fetchAndCheckSquareBankFingerprints as jest.Mock).mockClear();
  (revokeConsignorSquareConnection as jest.Mock).mockClear();
  (revokeForgottenPayoutAccount as jest.Mock).mockClear();
  ws = fake.seedWorkspace();
});

const account = (id: string) => ({
  squareAccountId: id,
  squareOnboarded: true,
  squareAccessTokenEncrypted: `enc:at_${id}`,
  squareRefreshTokenEncrypted: null,
  squareTokenExpiresAt: null,
});
const seed = (over: any = {}) =>
  fake.seedConsignor(ws.workspaceId, {
    email: 'pat@example.com',
    squareAccountId: null,
    squareConfirmedAccountId: null,
    squareAccessTokenEncrypted: null,
    previousEmail: null,
    emailChangedAt: null,
    workspace: { name: 'Maple Estate Co', owner: { user: { email: 'owner@example.com' } } },
    ...over,
  });
const connected = (over: any = {}) => seed({ ...account('SQ_A'), squareConfirmedAccountId: 'SQ_A', ...over });
const waiting = () => fake.store.consignorPayoutAccountChange.filter((x: any) => x.pendingKey);
const mailedCode = () => new URL(m.sendConsignorPayoutAccountConfirmation.mock.calls.at(-1)![0].confirmUrl).searchParams.get('code')!;

async function startChange(c: any, id = 'SQ_B') {
  expect(await saveConsignorSquareAccount(c.id, account(id), 'PORTAL')).toBe('PENDING');
  await announcePendingPayoutAccount(c.id);
}

async function call(handler: any, c: any, body: any = {}, userId = ws.userId) {
  const res: any = { statusCode: 200 };
  res.status = (s: number) => ((res.statusCode = s), res);
  res.json = (b: any) => ((res.body = b), res);
  await handler({ user: { id: userId }, params: { id: c.id }, body }, res);
  return res;
}

describe('which connections need confirming', () => {
  it('the first account is saved directly, and so is the same account again', async () => {
    const c = seed();
    expect(await saveConsignorSquareAccount(c.id, account('SQ_A'), 'PORTAL')).toBe('SAVED');
    expect(c).toMatchObject({ squareAccountId: 'SQ_A', squareConfirmedAccountId: 'SQ_A' });
    expect(await saveConsignorSquareAccount(c.id, { ...account('SQ_A'), squareAccessTokenEncrypted: 'enc:new' }, 'ORGANIZER')).toBe('SAVED');
    expect(c.squareAccessTokenEncrypted).toBe('enc:new');
    expect(waiting()).toHaveLength(0);
  });

  it('an account connected before confirmed accounts were kept counts as the confirmed one', async () => {
    const c = seed(account('SQ_A'));
    expect(await saveConsignorSquareAccount(c.id, account('SQ_B'), 'ORGANIZER')).toBe('PENDING');
    expect(c.squareAccountId).toBe('SQ_A');
    expect(await saveConsignorSquareAccount(c.id, account('SQ_A'), 'ORGANIZER')).toBe('SAVED');
  });

  it('disconnecting first is no way round: a different account still waits, the same one goes straight through', async () => {
    for (const row of [connected(), seed(account('SQ_A'))]) {
      Object.assign(row, consignorSquareDisconnectData(row));
      expect(row.squareAccountId).toBeNull();
      expect(await saveConsignorSquareAccount(row.id, account('SQ_B'), 'PORTAL')).toBe('PENDING');
      expect(row.squareAccountId).toBeNull(); // nothing to pay to until it is confirmed
      expect(await saveConsignorSquareAccount(row.id, account('SQ_A'), 'PORTAL')).toBe('SAVED');
      expect(row.squareAccountId).toBe('SQ_A');
    }
    expect(waiting()).toHaveLength(0); // back on the confirmed account drops the change
  });

  it('two first connections at once: one is saved, the other waits', async () => {
    const c = seed();
    const outcomes = await Promise.all([
      saveConsignorSquareAccount(c.id, account('SQ_A'), 'PORTAL'),
      saveConsignorSquareAccount(c.id, account('SQ_B'), 'ORGANIZER'),
    ]);
    expect(outcomes.sort()).toEqual(['PENDING', 'SAVED']);
  });

  it('a second change replaces the one that waits, and its link stops working', async () => {
    const c = connected();
    await startChange(c, 'SQ_B');
    const first = mailedCode();
    await startChange(c, 'SQ_C');
    expect(waiting()).toHaveLength(1);
    await expect(confirmPayoutAccountWithCode(first)).rejects.toMatchObject({ code: 'LINK_NOT_VALID' });
    await confirmPayoutAccountWithCode(mailedCode());
    expect(c.squareAccountId).toBe('SQ_C');
  });
});

describe('an account that was waiting and is forgotten', () => {
  /** The accounts handed to Square to revoke, in order. */
  const forgotten = () => (revokeForgottenPayoutAccount as jest.Mock).mock.calls
      .map(([r]) => r)
      .filter(Boolean)
      .map((r: any) => ({ consignorId: r.consignorId, squareAccountId: r.squareAccountId, squareAccessTokenEncrypted: r.squareAccessTokenEncrypted }));
  const row = (c: any, id: string) => ({ consignorId: c.id, squareAccountId: id, squareAccessTokenEncrypted: `enc:at_${id}` });

  it('replaced by another one: the replaced one is revoked, not the new one', async () => {
    const c = connected();
    await saveConsignorSquareAccount(c.id, account('SQ_B'), 'PORTAL');
    expect(forgotten()).toEqual([]);
    await saveConsignorSquareAccount(c.id, account('SQ_C'), 'PORTAL');
    expect(forgotten()).toEqual([row(c, 'SQ_B')]);
    expect(waiting()[0]).toMatchObject({ squareAccountId: 'SQ_C', squareAccessTokenEncrypted: 'enc:at_SQ_C' });
  });

  it('dropped because the confirmed account came back, or by the organizer', async () => {
    const c = connected();
    await saveConsignorSquareAccount(c.id, account('SQ_B'), 'PORTAL');
    await saveConsignorSquareAccount(c.id, account('SQ_A'), 'PORTAL');
    expect(forgotten()).toEqual([row(c, 'SQ_B')]);
    await saveConsignorSquareAccount(c.id, account('SQ_C'), 'PORTAL');
    expect((await call(discardConsignorPayoutAccount, c)).body).toEqual({ discarded: true });
    expect(forgotten()).toEqual([row(c, 'SQ_B'), row(c, 'SQ_C')]);
    expect((await call(discardConsignorPayoutAccount, c)).body).toEqual({ discarded: false });
    expect(forgotten()).toHaveLength(2);
  });

  it('a confirmed change is not forgotten', async () => {
    const c = connected();
    await startChange(c);
    await confirmPayoutAccountWithCode(mailedCode());
    expect(forgotten()).toEqual([]);
  });
});

describe('the mailed link', () => {
  it('goes to the address on file, stores only a hash, and tells the organizer', async () => {
    const c = connected();
    await startChange(c);
    expect(m.sendConsignorPayoutAccountConfirmation).toHaveBeenCalledTimes(1);
    expect(m.sendConsignorPayoutAccountConfirmation.mock.calls[0][0]).toMatchObject({ consignorEmail: 'pat@example.com', earlierAccountConnected: true });
    const code = mailedCode();
    expect(code).toMatch(/^[0-9a-f]{64}$/);
    expect(waiting()[0].codeHash).toBe(createHash('sha256').update(code).digest('hex'));
    expect(JSON.stringify(fake.store.consignorPayoutAccountChange)).not.toContain(code);
    expect(m.sendOrganizerPayoutAccountWaiting.mock.calls[0][0]).toMatchObject({ organizerEmail: 'owner@example.com', organizerConfirms: false });
    expect((await loadPendingPayoutAccounts([c])).get(c.id)).toMatchObject({ confirmBy: 'CONSIGNOR', linkSent: true });
  });

  it('confirms once: the account changes, the old connection is given up, the notices go out, and a second press finds nothing', async () => {
    const c = connected();
    await startChange(c);
    const code = mailedCode();
    const results = await Promise.allSettled([confirmPayoutAccountWithCode(code), confirmPayoutAccountWithCode(code)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(c).toMatchObject({ squareAccountId: 'SQ_B', squareConfirmedAccountId: 'SQ_B', squareAccessTokenEncrypted: 'enc:at_SQ_B' });
    expect((revokeConsignorSquareConnection as jest.Mock).mock.calls).toHaveLength(1);
    expect((revokeConsignorSquareConnection as jest.Mock).mock.calls[0][0]).toMatchObject({ squareAccountId: 'SQ_A' });
    expect(fetchAndCheckSquareBankFingerprints).toHaveBeenCalledWith('at_SQ_B', 'SQ_B');
    const row = fake.store.consignorPayoutAccountChange[0];
    expect(row).toMatchObject({ pendingKey: null, codeHash: null, confirmedBy: 'CONSIGNOR', squareAccessTokenEncrypted: null });
    await new Promise((r) => setImmediate(r));
    expect(m.sendConsignorSquareConnectedNotice).toHaveBeenCalledTimes(1);
    expect(m.sendOrganizerConsignorSquareConnectedNotice).toHaveBeenCalledTimes(1);
  });

  it('an expired, unknown or malformed code changes nothing', async () => {
    const c = connected();
    await startChange(c);
    waiting()[0].codeExpiresAt = new Date(Date.now() - 1000);
    for (const code of [mailedCode(), 'a'.repeat(64), 'short', undefined, { not: null }]) {
      await expect(confirmPayoutAccountWithCode(code)).rejects.toMatchObject({ status: 410, code: 'LINK_NOT_VALID' });
    }
    expect(c.squareAccountId).toBe('SQ_A');
    expect(waiting()).toHaveLength(1);
  });

  it('can be sent again, not within a few minutes, and only the newest link works', async () => {
    const c = connected();
    await startChange(c);
    const first = mailedCode();
    await expect(resendPayoutAccountConfirmation(c.id)).rejects.toMatchObject({ status: 429, code: 'SENT_JUST_NOW' });
    waiting()[0].codeSentAt = new Date(Date.now() - 10 * 60 * 1000);
    expect(await resendPayoutAccountConfirmation(c.id)).toEqual({ sent: true });
    await expect(confirmPayoutAccountWithCode(first)).rejects.toMatchObject({ code: 'LINK_NOT_VALID' });
    await expect(confirmPayoutAccountWithCode(mailedCode())).resolves.toMatchObject({ confirmed: true });
    await expect(resendPayoutAccountConfirmation(c.id)).rejects.toMatchObject({ status: 404, code: 'NOTHING_WAITING' });
  });

  it('a mail that could not be sent leaves no working link and can be tried again at once', async () => {
    const c = connected();
    m.sendConsignorPayoutAccountConfirmation.mockResolvedValue({ sent: false, reason: 'SUPPRESSED' });
    await startChange(c);
    expect(waiting()[0]).toMatchObject({ codeHash: null, codeSentAt: null });
    await expect(resendPayoutAccountConfirmation(c.id)).rejects.toMatchObject({ status: 503, code: 'NOT_SENT' });
  });

  it('tells the address the organizer replaced a short time ago, without the link', async () => {
    const c = connected({ previousEmail: 'old@example.com', emailChangedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) });
    await startChange(c);
    expect(m.sendConsignorPayoutAccountEarlierAddressNotice.mock.calls[0][0]).toMatchObject({ toEmail: 'old@example.com', confirmed: false });
    expect(JSON.stringify(m.sendConsignorPayoutAccountEarlierAddressNotice.mock.calls)).not.toContain(mailedCode());
    m.sendConsignorPayoutAccountEarlierAddressNotice.mockClear();
    const longAgo = connected({ previousEmail: 'old@example.com', emailChangedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) });
    await startChange(longAgo);
    expect(m.sendConsignorPayoutAccountEarlierAddressNotice).not.toHaveBeenCalled();
  });
});

describe('the organizer', () => {
  it('confirms when there is no address on file, once, and only the change they looked at', async () => {
    const c = connected({ email: null });
    await startChange(c);
    expect(m.sendConsignorPayoutAccountConfirmation).not.toHaveBeenCalled();
    expect(m.sendOrganizerPayoutAccountWaiting.mock.calls[0][0].organizerConfirms).toBe(true);
    expect((await call(confirmConsignorPayoutAccount, c, { changeId: 'other' })).statusCode).toBe(404);
    expect((await call(confirmConsignorPayoutAccount, c)).statusCode).toBe(404);
    expect(c.squareAccountId).toBe('SQ_A');
    const changeId = waiting()[0].id;
    expect(await call(confirmConsignorPayoutAccount, c, { changeId })).toMatchObject({ statusCode: 200, body: { confirmed: true } });
    expect(c.squareAccountId).toBe('SQ_B');
    expect(fake.store.consignorPayoutAccountChange[0]).toMatchObject({ confirmedBy: 'ORGANIZER', confirmedByUserId: ws.userId });
    expect((await call(confirmConsignorPayoutAccount, c, { changeId })).statusCode).toBe(404);
  });

  it('cannot confirm an account that replaced the one they looked at', async () => {
    const c = connected({ email: null });
    await startChange(c, 'SQ_B');
    const seen = waiting()[0].id;
    await startChange(c, 'SQ_C');
    expect((await call(confirmConsignorPayoutAccount, c, { changeId: seen })).statusCode).toBe(404);
    expect(c.squareAccountId).toBe('SQ_A');
    expect((await call(confirmConsignorPayoutAccount, c, { changeId: waiting()[0].id })).statusCode).toBe(200);
    expect(c.squareAccountId).toBe('SQ_C');
  });

  it('cannot confirm for a consignor with an address, nor for another workspace, nor another consignor with that change id', async () => {
    const c = connected();
    await startChange(c);
    const changeId = waiting()[0].id;
    expect(await call(confirmConsignorPayoutAccount, c, { changeId })).toMatchObject({ statusCode: 409, body: { code: 'CONSIGNOR_HAS_EMAIL' } });
    const noMail = connected({ email: null });
    expect((await call(confirmConsignorPayoutAccount, noMail, { changeId })).statusCode).toBe(404);
    fake.seedWorkspace({ userId: 'user_2' });
    for (const h of [confirmConsignorPayoutAccount, resendConsignorPayoutConfirmation, discardConsignorPayoutAccount]) {
      expect((await call(h, c, { changeId }, 'user_2')).statusCode).toBe(404);
    }
    expect(c.squareAccountId).toBe('SQ_A');
    expect(waiting()).toHaveLength(1);
  });

  it('needs the TEAMS plan', async () => {
    const c = connected({ email: null });
    await startChange(c);
    fake.store.organizer[0].subscriptionTier = 'PRO';
    expect((await call(confirmConsignorPayoutAccount, c, { changeId: waiting()[0].id })).statusCode).toBe(403);
  });

  it('can drop a waiting change; the confirmed account stays', async () => {
    const c = connected();
    await startChange(c);
    expect((await call(discardConsignorPayoutAccount, c)).body).toEqual({ discarded: true });
    await expect(confirmPayoutAccountWithCode(mailedCode())).rejects.toMatchObject({ code: 'LINK_NOT_VALID' });
    expect(c.squareAccountId).toBe('SQ_A');
  });
});
