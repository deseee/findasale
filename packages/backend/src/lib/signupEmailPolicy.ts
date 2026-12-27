/**
 * signupEmailPolicy.ts: addresses that can't open an account or become an organizer.
 *
 * An organizer has to be reachable by buyers. Nobody can receive mail at a reserved domain, and a throwaway inbox is
 * gone (or open to anyone) minutes later, even though it passes email verification.
 *
 * Kept short on purpose. Private-relay addresses that real people use (Apple Hide My Email, Firefox Relay, DuckDuckGo,
 * SimpleLogin, addy.io) are NOT listed and must stay allowed. Extra domains can be added without a deploy through
 * BLOCKED_SIGNUP_EMAIL_DOMAINS (comma separated).
 */
import { isNonDeliverableEmail } from '../services/suppressionService'; // the one definition of reserved, undeliverable domains

const THROWAWAY_DOMAINS = new Set([
  '10minutemail.com', '10minutemail.net', '1secmail.com', '1secmail.net', '1secmail.org', '20minutemail.com',
  'byom.de', 'crazymailing.com', 'deadaddress.com', 'discard.email',
  'discardmail.com', 'dispostable.com', 'dropmail.me', 'emailfake.com', 'emailondeck.com', 'emailtemporanea.net',
  'fakeinbox.com', 'fakemail.net', 'fakemailgenerator.com', 'generator.email', 'getairmail.com', 'getnada.com',
  'grr.la', 'guerrillamail.biz', 'guerrillamail.com', 'guerrillamail.de', 'guerrillamail.info', 'guerrillamail.net',
  'guerrillamail.org', 'guerrillamailblock.com', 'harakirimail.com', 'inboxbear.com', 'inboxkitten.com', 'incognitomail.org',
  'linshiyouxiang.net', 'mail-temp.com', 'mail.tm', 'mail7.io', 'mailcatch.com', 'maildrop.cc', 'mailexpire.com',
  'mailinator.com', 'mailinator.net', 'mailinator2.com', 'mailnesia.com', 'mailnull.com', 'mailpoof.com', 'mailsac.com',
  'mailtemp.net', 'mintemail.com', 'moakt.com', 'mohmal.com', 'mytemp.email', 'mytrashmail.com', 'nada.email',
  'pokemail.net', 'sharklasers.com', 'spam4.me', 'spambox.us', 'temp-mail.io', 'temp-mail.org',
  'tempail.com', 'tempinbox.com', 'tempmail.com', 'tempmail.dev', 'tempmail.net', 'tempmail.plus', 'tempmailaddress.com',
  'tempmailo.com', 'tempr.email', 'throwawaymail.com', 'tmail.ws', 'tmailor.com', 'tmpmail.net', 'tmpmail.org',
  'trash-mail.com', 'trashmail.com', 'trashmail.de', 'trashmail.net', 'wegwerfmail.de', 'yopmail.com', 'yopmail.fr',
  'yopmail.net',
]);

function extraDomains(): string[] {
  return (process.env.BLOCKED_SIGNUP_EMAIL_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
}

/** The domain and each parent of it, so sub.maildrop.cc is caught by maildrop.cc. */
function domainAndParents(domain: string): string[] {
  const labels = domain.split('.');
  return labels.map((_, i) => labels.slice(i).join('.'));
}

export function isThrowawayEmail(email: string): boolean {
  const domain = email.trim().toLowerCase().split('@').pop()?.replace(/\.$/, '') ?? '';
  if (!domain) return false;
  const extra = extraDomains();
  return domainAndParents(domain).some((d) => THROWAWAY_DOMAINS.has(d) || extra.includes(d));
}

export const SIGNUP_EMAIL_REFUSED = {
  code: 'EMAIL_NOT_ACCEPTED',
  message: 'Please use an email address you can keep. Temporary and test addresses can’t be used here.',
};

/**
 * True when this address can't be used to open an account or an organizer profile. Reserved test addresses are only
 * refused in production, and never for a request carrying the QA secret, so local, CI and QA runs keep working.
 */
export function isEmailRefusedForSignup(email: string, opts: { qaBypass?: boolean } = {}): boolean {
  if (opts.qaBypass) return false;
  if (isThrowawayEmail(email)) return true;
  return process.env.NODE_ENV === 'production' && isNonDeliverableEmail(email);
}

/** Same secret and header as the QA bypass in index.ts and routes/auth.ts. */
export function hasQaBypass(req: { headers: Record<string, unknown> }): boolean {
  const secret = process.env.QA_RATE_LIMIT_BYPASS_SECRET;
  return !!secret && req.headers['x-qa-bypass'] === secret;
}
