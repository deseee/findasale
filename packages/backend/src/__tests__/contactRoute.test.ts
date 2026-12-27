/**
 * POST /api/contact: what the visitor typed reaches support as text, the automatic reply carries none of it and goes to
 * an address at most once a day, and the visitor is told when the message could not be sent.
 */
const mockRoutes: Array<{ path: string; handlers: any[] }> = [];
jest.mock('express', () => {
  const Router = () => {
    const r: any = {};
    for (const m of ['get', 'post', 'use']) r[m] = (path: unknown, ...handlers: any[]) => { mockRoutes.push({ path: String(path), handlers }); return r; };
    return r;
  };
  return { __esModule: true, default: { Router }, Router };
});
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => (_q: unknown, _r: unknown, n: () => void) => n() }));
const mockSend = jest.fn();
jest.mock('../lib/transactionalEmailService', () => ({ transactionalEmailService: { emails: { send: (...a: unknown[]) => mockSend(...a) } } }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isHardSuppressed: jest.fn().mockResolvedValue(false) } }));
const mockSeen = new Set<string>();
jest.mock('../lib/redis', () => ({
  redis: { setNx: async (key: string) => { if (mockSeen.has(key)) return false; mockSeen.add(key); return true; } },
}));

import '../routes/contact';

const GOOD = { name: 'Ann', email: 'ann@example.com', subject: 'Hours', message: 'When do you open?' };
async function submit(body: Record<string, unknown>) {
  const { handlers } = mockRoutes.find((r) => r.path === '/')!;
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await handlers[handlers.length - 1]({ body }, res);
  return { code: res.status.mock.calls[0]?.[0] ?? 200, body: res.json.mock.calls[0][0] };
}

beforeEach(() => {
  mockSeen.clear();
  mockSend.mockReset();
  mockSend.mockResolvedValue({ sent: true });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('POST /api/contact', () => {
  it('forwards the message to support and sends a fixed reply, both counted as visitor mail', async () => {
    expect(await submit(GOOD)).toEqual({ code: 200, body: { message: 'Message sent successfully.' } });
    const [forward, reply] = mockSend.mock.calls.map((c) => c[0]);
    expect(forward).toEqual(expect.objectContaining({ replyTo: 'ann@example.com', category: 'visitor' }));
    expect(forward.html).toContain('When do you open?');
    expect(reply).toEqual(expect.objectContaining({ to: 'ann@example.com', category: 'visitor' }));
    for (const typed of ['Ann', 'Hours', 'When do you open?']) expect(reply.html + reply.subject).not.toContain(typed);
  });

  it('shows markup and line breaks in the fields as text', async () => {
    await submit({ name: '<b>Ann</b>', email: 'ann@example.com', subject: 'Hi\r\nBcc: x@example.com <i>', message: '<a href="https://example.com">open</a>' });
    const forward = mockSend.mock.calls[0][0];
    expect(forward.html).not.toMatch(/<b>Ann|<i>|<a href="https:\/\/example\.com"/);
    expect(forward.html).toContain('&lt;b&gt;Ann&lt;/b&gt;');
    expect(forward.subject).not.toMatch(/[\r\n]/);
  });

  it('refuses fields that are too long', async () => {
    for (const over of [{ name: 'a'.repeat(101) }, { subject: 'a'.repeat(151) }, { message: 'a'.repeat(5001) }, { email: `${'a'.repeat(250)}@example.com` }]) {
      expect((await submit({ ...GOOD, ...over })).code).toBe(400);
    }
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('replies to one address once a day, however it is written, and still forwards every message', async () => {
    await submit(GOOD);
    await submit({ ...GOOD, email: 'ANN@example.com' });
    const recipients = mockSend.mock.calls.map((c) => c[0].jobName);
    expect(recipients).toEqual(['contactFormForward', 'contactFormAutoReply', 'contactFormForward']);
  });

  it('says so when the message could not be sent, and sends no reply', async () => {
    mockSend.mockResolvedValue({ sent: false, reason: 'daily_visitor_budget' });
    const out = await submit(GOOD);
    expect(out.code).toBe(503);
    expect(out.body.message).toContain('support@');
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('does not fail a message that reached support because the reply failed', async () => {
    mockSend.mockResolvedValueOnce({ sent: true }).mockRejectedValueOnce(new Error('rejected'));
    expect((await submit(GOOD)).code).toBe(200);
  });
});
