/**
 * Which bounces the site's own check sees (2026-12-30): reports that Gmail filed as spam, reports naming several people, reports
 * whose address is only in the machine-readable part, and the bounces only Resend knows (its webhook was not calling, and mail
 * written by hand as patrick@ or support@finda.sale goes out through its SMTP server). mailparser is real, IMAP is a table of folders.
 */
type Mail = { source: string };
let folders: Record<string, Record<number, Mail>>;
let boxes: Array<{ path: string; specialUse?: string }>;
let opened = '';
const moved: string[] = [];
jest.mock('googleapis', () => ({ google: {} }));
jest.mock('imapflow', () => ({
  ImapFlow: jest.fn(() => ({
    connect: async () => undefined,
    list: async () => boxes,
    getMailboxLock: async (path: string) => { opened = path; return { release: () => { opened = ''; } }; },
    search: async () => (opened ? Object.keys(folders[opened] ?? {}).map(Number) : false),
    fetchOne: async (uid: number) => folders[opened]?.[uid] ?? false,
    messageMove: async ([uid]: number[]) => { moved.push(`${opened}|${uid}`); },
    logout: async () => undefined,
    close: () => undefined,
  })),
}));
jest.mock('../lib/prisma', () => {
  const none = () => ({ findFirst: jest.fn(async () => null) });
  return {
    prisma: {
      emailSuppression: { upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })), findMany: jest.fn(async () => []) },
      user: none(), purchase: none(), holdInvoice: none(), bulkLotHold: none(), saleSubscriber: none(), consignor: none(),
    },
  };
});
jest.mock('../services/recruit/recruitLeadService', () => ({ applyProviderEvent: jest.fn(async () => undefined) }));

import { prisma } from '../lib/prisma';
import { bounceSuppressService, classifyDiagnosticKeywords } from '../services/bounceSuppressService';
import { applyProviderEvent } from '../services/recruit/recruitLeadService';

const db = prisma as any;
const env = { ...process.env };
const ALL = '[Gmail]/All Mail';
const SPAM = '[Gmail]/Spam';
const TRASH = '[Gmail]/Trash';

const report = (recipients: string[], over: { to?: string; from?: string; original?: string } = {}) => ({
  source: [
    `From: ${over.from ?? 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>'}`,
    `To: ${over.to ?? 'support@finda.sale'}`,
    'Subject: Delivery Status Notification (Failure)',
    'MIME-Version: 1.0',
    'Content-Type: multipart/report; boundary="b"; report-type=delivery-status',
    '', '--b', 'Content-Type: text/plain; charset=utf-8', '',
    'Your message was not delivered. Questions? Write to helpdesk@relay.example', '',
    '--b', 'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; relay.example', '',
    recipients.join('\n\n'), '',
    '--b', 'Content-Type: message/rfc822', '', `From: ${over.original ?? 'FindA.Sale <support@finda.sale>'}`, 'To: x', 'Subject: Hi', '', 'Hello', '', '--b--', '',
  ].join('\r\n').replace(/\r?\n/g, '\r\n'),
});
const failed = (address: string, status = '5.1.1', extra: string[] = []) =>
  [`Final-Recipient: rfc822; ${address}`, 'Action: failed', `Status: ${status}`, ...extra].join('\n');
const blocked = () => db.emailSuppression.upsert.mock.calls.map(([a]: any) => [a.where.emailAddress, a.create.bounceCategory, a.create.bounceHard]);
const suppressions = (pages: any[]) => {
  global.fetch = jest.fn(async () => {
    const page = pages.shift() ?? { data: [], has_more: false };
    return { ok: !page.status, status: page.status ?? 200, json: async () => page } as any;
  }) as any;
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...env, GMAIL_BOUNCE_IMAP_USER: 'owner@gmail.com', GMAIL_BOUNCE_IMAP_APP_PASSWORD: 'p', RESEND_API_KEY: 'k' };
  folders = { [ALL]: {}, [SPAM]: {}, [TRASH]: {} };
  boxes = [{ path: ALL, specialUse: '\\All' }, { path: SPAM, specialUse: '\\Junk' }, { path: TRASH, specialUse: '\\Trash' }];
  moved.length = 0;
  suppressions([]);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => { process.env = { ...env }; jest.restoreAllMocks(); });

describe('the mailbox', () => {
  it('a report in Spam counts like one in the inbox, and is thrown away from there', async () => {
    folders[ALL][7] = report([failed('one@shop.co')]);
    folders[SPAM][7] = report([failed('two@shop.co')]);
    const r = await bounceSuppressService.processMailboxBounces();
    expect(r.errors).toEqual([]);
    expect(blocked()).toEqual([['one@shop.co', 'DEAD_MAILBOX', true], ['two@shop.co', 'DEAD_MAILBOX', true]]);
    expect(moved).toEqual([`${ALL}|7`, `${SPAM}|7`]);
  });

  it('handled reports are not taken again from Trash, only the repair reads them', async () => {
    folders[TRASH][3] = report([failed('old@shop.co')]);
    expect((await bounceSuppressService.processMailboxBounces()).processed).toBe(0);
    await bounceSuppressService.reclassifyBounces();
    expect(db.emailSuppression.updateMany.mock.calls[0][0]).toMatchObject({ where: { emailAddress: 'old@shop.co', classifiedAt: null }, data: { bounceHard: true } });
  });

  it('every recipient of a report is judged on its own, by the address we wrote to', async () => {
    folders[ALL][1] = report([
      failed('gone@shop.co'),
      failed('inner@host.example', '5.1.10', ['Original-Recipient: rfc822; Alias@Shop.co', 'Diagnostic-Code: smtp; 550 5.1.10 RESOLVER.ADR.RecipientNotFound;', '\tRecipient not found by SMTP address lookup']),
      ['Final-Recipient: rfc822; slow@shop.co', 'Action: delayed', 'Status: 4.4.1'].join('\n'),
      failed('blocked@shop.co', '5.7.1', ['Diagnostic-Code: smtp; 550 5.7.1 Message rejected']),
    ]);
    await bounceSuppressService.processMailboxBounces();
    expect(blocked()).toEqual([['gone@shop.co', 'DEAD_MAILBOX', true], ['alias@shop.co', 'DEAD_MAILBOX', true], ['blocked@shop.co', 'POLICY_BLOCK', false]]);
  });

  it('neither our own addresses nor the mailbox owner are ever blocked', async () => {
    folders[ALL][1] = report([failed('patrick@finda.sale'), failed('owner@gmail.com')]);
    await bounceSuppressService.processMailboxBounces();
    expect(blocked()).toEqual([]);
  });

  it("a customer's mail with such a subject, and the owner's private bounces, are left alone", async () => {
    folders[ALL][1] = { source: 'From: Ann <ann@shop.co>\r\nTo: support@finda.sale\r\nSubject: Undeliverable package\r\n\r\nMy order 550 is lost, write to ann@shop.co' };
    folders[ALL][2] = report([failed('friend@home.example')], { to: 'owner@gmail.com', original: 'owner@gmail.com' });
    await bounceSuppressService.processMailboxBounces();
    expect(blocked()).toEqual([]);
    expect(moved).toEqual([]);
  });

  it('a report in Spam that returns no mail of ours blocks nobody', async () => {
    folders[SPAM][1] = report([failed('customer@shop.co')], { original: 'someone@else.example' });
    await bounceSuppressService.processMailboxBounces();
    expect(blocked()).toEqual([]);
  });

  it.each(['user', 'purchase', 'holdInvoice', 'bulkLotHold', 'saleSubscriber', 'consignor'])(
    'a report in Spam never blocks a customer, however much it looks like ours (known as %s)',
    async (table) => {
      // Made up to look right: addressed to us, from a mail server, returning "our" mail.
      folders[SPAM][1] = report([failed('customer@shop.co'), failed('lead@shop.co')]);
      db[table].findFirst.mockImplementation(async ({ where }: any) => (JSON.stringify(where).includes('customer@shop.co') ? { id: 'x' } : null));
      await bounceSuppressService.processMailboxBounces();
      await bounceSuppressService.reclassifyBounces();
      expect(blocked()).toEqual([['lead@shop.co', 'DEAD_MAILBOX', true]]);
      expect(db.emailSuppression.updateMany.mock.calls.map(([a]: any) => a.where.emailAddress)).not.toContain('customer@shop.co');
      expect(moved).toEqual([]);
      db[table].findFirst.mockImplementation(async () => null);
    }
  );

  it('a customer is still blocked by a report outside Spam', async () => {
    folders[ALL][1] = report([failed('customer@shop.co')]);
    db.user.findFirst.mockResolvedValueOnce({ id: 'x' });
    await bounceSuppressService.processMailboxBounces();
    expect(blocked()).toEqual([['customer@shop.co', 'DEAD_MAILBOX', true]]);
    db.user.findFirst.mockReset();
    db.user.findFirst.mockImplementation(async () => null);
  });

  it('works without a Spam folder over IMAP, and says so', async () => {
    boxes = [{ path: ALL, specialUse: '\\All' }];
    folders[ALL][1] = report([failed('one@shop.co')]);
    await bounceSuppressService.processMailboxBounces();
    expect(blocked()).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Show in IMAP'));
  });

  it('a "Content-Type" line in the text is not a content rejection', () => {
    expect(classifyDiagnosticKeywords('Content-Type: message/rfc822')).toBeNull();
    expect(classifyDiagnosticKeywords('550 message content rejected')).toBe('POLICY_BLOCK');
  });
});

describe("Resend's own list", () => {
  const entry = (id: string, email: string, origin = 'bounce') => ({ id, email, origin, source_id: `mail_${id}`, created_at: '2026-12-01 10:00:00.000+00' });

  it('is read in full, dated when it happened, without touching addresses already blocked or manual entries', async () => {
    db.emailSuppression.findMany.mockResolvedValueOnce([{ emailAddress: 'known@shop.co', bounceHard: true, complaintEmail: null }]);
    suppressions([
      { data: [entry('1', 'New@Shop.co'), entry('2', 'known@shop.co'), entry('3', 'by-hand@shop.co', 'manual')], has_more: true },
      { data: [entry('4', 'angry@shop.co', 'complaint')], has_more: false },
    ]);
    const r = await bounceSuppressService.processBounces();
    expect(r).toMatchObject({ suppressed: 2, errors: [] });
    const [bounce, complaint] = db.emailSuppression.upsert.mock.calls.map(([a]: any) => a.create);
    expect(bounce).toMatchObject({ emailAddress: 'new@shop.co', bounceHard: true, resendEventId: 'mail_1', createdAt: new Date('2026-12-01T10:00:00Z') });
    expect(complaint).toMatchObject({ emailAddress: 'angry@shop.co', complaintEmail: new Date('2026-12-01T10:00:00Z'), bounceCategory: 'COMPLAINT' });
    expect((global.fetch as jest.Mock).mock.calls[1][0]).toContain('after=3');
    expect(applyProviderEvent).toHaveBeenCalledWith('mail_4', 'email.complained');
  });

  it('a key that may only send is reported with what is missing, and the mailbox half still counts', async () => {
    folders[ALL][1] = report([failed('one@shop.co')]);
    suppressions([{ status: 401, name: 'restricted_api_key' }]);
    const r = await bounceSuppressService.processBounces();
    expect(r.suppressed).toBe(1);
    expect(r.errors[0]).toMatch(/restricted_api_key.*RESEND_READ_API_KEY/);
  });

  it('is read even when the mailbox cannot be opened', async () => {
    delete process.env.GMAIL_BOUNCE_IMAP_USER;
    suppressions([{ data: [entry('1', 'new@shop.co')], has_more: false }]);
    expect((await bounceSuppressService.processBounces()).suppressed).toBe(1);
  });
});
