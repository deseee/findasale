/** lib/emailLinkKey: links in our emails are good for their one purpose, and the previous key only ever unsubscribes. */
import crypto from 'crypto';
import { PREVIOUS_KEY_ENDS, readEmailLink, signEmailLink } from '../lib/emailLinkKey';

const PREVIOUS = 'unit-test-previous-key';
const mailedBefore = (purpose: string, payload: string): string =>
  `${payload}.${crypto.createHmac('sha256', PREVIOUS).update(`${purpose}:${payload}`).digest('base64url')}`;
const now = PREVIOUS_KEY_ENDS - 1;
const saved = { jwt: process.env.JWT_SECRET, previous: process.env.NOTIFY_ME_UNSUB_SECRET };
const put = (name: string, value?: string): void => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };

beforeEach(() => { put('JWT_SECRET', 'unit-test-current-key'); put('NOTIFY_ME_UNSUB_SECRET', PREVIOUS); });
afterAll(() => { put('JWT_SECRET', saved.jwt); put('NOTIFY_ME_UNSUB_SECRET', saved.previous); });

describe('emailLinkKey', () => {
  it('reads back a link for its own purpose only', () => {
    const link = signEmailLink('a-confirm', 'abc') as string;
    expect(readEmailLink('a-confirm', link)).toBe('abc');
    expect(readEmailLink('a-unsub', link, { unsubscribe: true })).toBeNull();
    for (const bad of [link.replace('abc', 'abd'), `${link}.x`, 'abc', '', null]) expect(readEmailLink('a-confirm', bad)).toBeNull();
  });

  it('lets a link mailed with the previous key unsubscribe until its end date, and never confirm', () => {
    const link = mailedBefore('a-unsub', 'abc');
    expect(readEmailLink('a-unsub', link, { unsubscribe: true, now })).toBe('abc');
    expect(readEmailLink('a-unsub', link, { unsubscribe: true, now: PREVIOUS_KEY_ENDS })).toBeNull();
    expect(readEmailLink('a-confirm', mailedBefore('a-confirm', 'abc'), { now })).toBeNull();
  });

  it('never signs with the previous key, and signs nothing without a secret', () => {
    expect(signEmailLink('a-unsub', 'abc')).not.toBe(mailedBefore('a-unsub', 'abc'));
    put('JWT_SECRET', undefined);
    expect(signEmailLink('a-unsub', 'abc')).toBeNull();
  });
});
