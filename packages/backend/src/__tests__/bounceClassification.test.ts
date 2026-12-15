/**
 * classifyBounce: a permanent 5.x.x enhanced status code is never downgraded to TRANSIENT by generic
 * "will retry"/"temporary" wording in the DSN body (5.1.2 bounces on 2026-10-15/16 went unsuppressed);
 * a 4.x.x code stays TRANSIENT; retry wording alone (no code at all) is still TRANSIENT.
 */
jest.mock('googleapis', () => ({ google: {} }));
jest.mock('imapflow', () => ({ ImapFlow: jest.fn() }));
jest.mock('mailparser', () => ({ simpleParser: jest.fn() }));
jest.mock('../lib/prisma', () => ({ prisma: {} }));

import { classifyBounce } from '../services/bounceSuppressService';

const status = (v: string) => [{ name: 'Status', value: v }];
const RETRY_BOILERPLATE = 'Delivery incomplete. The server will retry for a temporary problem; try again later.';

describe('classifyBounce', () => {
  it('keeps 5.1.2 PERMANENT-class (not TRANSIENT) even with retry boilerplate in the body', () => {
    const r = classifyBounce(status('5.1.2'), `${RETRY_BOILERPLATE}\nbad destination system address`);
    expect(r.category).not.toBe('TRANSIENT');
    expect(r.statusCode).toBe('5.1.2');
  });

  it('keeps 5.1.1 as DEAD_MAILBOX despite retry wording', () => {
    expect(classifyBounce(status('5.1.1'), RETRY_BOILERPLATE).category).toBe('DEAD_MAILBOX');
  });

  it('keeps a 5.x.x code found in the body (no Status header) non-transient', () => {
    const r = classifyBounce([], `${RETRY_BOILERPLATE}\nDiagnostic: 5.4.1 recipient address rejected`);
    expect(r.category).not.toBe('TRANSIENT');
  });

  it('keeps 4.x.x TRANSIENT', () => {
    expect(classifyBounce(status('4.2.2'), 'mailbox full').category).toBe('TRANSIENT');
    expect(classifyBounce(status('4.4.7'), 'no retry language here').category).toBe('TRANSIENT');
  });

  it('still treats retry wording with no status code at all as TRANSIENT', () => {
    expect(classifyBounce([], RETRY_BOILERPLATE).category).toBe('TRANSIENT');
  });
});
