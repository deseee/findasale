/** Which addresses can't open an account or become an organizer (2026-12-27), and which real ones always can. */
import { hasQaBypass, isEmailRefusedForSignup, isThrowawayEmail } from '../lib/signupEmailPolicy';

const env = { ...process.env };
afterEach(() => { process.env = { ...env }; });

describe('signup email policy', () => {
  it('refuses throwaway inboxes, their subdomains and any letter case', () => {
    for (const e of ['a@maildrop.cc', 'A@MailDrop.CC', 'a@x.maildrop.cc', 'a@mailinator.com', 'a@yopmail.com', 'a@guerrillamail.com']) {
      expect(isEmailRefusedForSignup(e)).toBe(true);
    }
  });

  it('allows ordinary providers, business domains and the private relays real people use', () => {
    process.env.NODE_ENV = 'production';
    for (const e of [
      'a@gmail.com', 'a@yahoo.com', 'a@msn.com', 'a@icloud.com', 'a@outlook.com', 'a@aol.com', 'a@comcast.net', 'a@protonmail.com',
      'sales@some-estate-company.com', 'x@privaterelay.appleid.com', 'x@mozmail.com', 'x@duck.com', 'x@simplelogin.com', 'x@addy.io',
      'a@notmaildrop.cc', 'a@maildrop.cc.example-shop.com',
    ]) {
      expect(isEmailRefusedForSignup(e)).toBe(false);
    }
  });

  it('refuses reserved test addresses in production only, and never for a QA request', () => {
    const qa = 'qa-person@example.com';
    process.env.NODE_ENV = 'test';
    expect(isEmailRefusedForSignup(qa)).toBe(false);
    process.env.NODE_ENV = 'production';
    expect(isEmailRefusedForSignup(qa)).toBe(true);
    expect(isEmailRefusedForSignup('t@findasale-sectest.invalid')).toBe(true);
    expect(isEmailRefusedForSignup(qa, { qaBypass: true })).toBe(false);
  });

  it('the QA pass needs the configured secret', () => {
    delete process.env.QA_RATE_LIMIT_BYPASS_SECRET;
    expect(hasQaBypass({ headers: { 'x-qa-bypass': 'anything' } })).toBe(false);
    expect(hasQaBypass({ headers: {} })).toBe(false);
    process.env.QA_RATE_LIMIT_BYPASS_SECRET = 'unit-qa';
    expect(hasQaBypass({ headers: { 'x-qa-bypass': 'wrong' } })).toBe(false);
    expect(hasQaBypass({ headers: { 'x-qa-bypass': 'unit-qa' } })).toBe(true);
  });

  it('takes extra domains from BLOCKED_SIGNUP_EMAIL_DOMAINS', () => {
    process.env.BLOCKED_SIGNUP_EMAIL_DOMAINS = 'Newthrowaway.io, other.example-mail.com';
    expect(isThrowawayEmail('a@newthrowaway.io')).toBe(true);
    expect(isThrowawayEmail('a@gmail.com')).toBe(false);
  });
});
