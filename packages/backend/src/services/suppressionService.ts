import { prisma } from '../lib/prisma';
import { AGGREGATOR_DOMAINS } from '../config/domainBlocklist';
// FAMOUS_UNRELATED_DOMAINS is a superset that already spreads in both SOCIAL_DOMAINS and
// AGGREGATOR_DOMAINS (see emailProvenance.ts) -- importing it here closes a gap where mega-brand
// and social-platform domains (facebook.com, godaddy.com, walmart.com, etc.) were blocked from
// being treated as an organizer's own website but were NOT blocked from receiving outreach/
// transactional email, relying instead on a reactive bounce-then-suppress cycle.
import { FAMOUS_UNRELATED_DOMAINS } from './emailProvenance';

/**
 * Consecutive soft-bounce threshold for the BULK (marketing) suppression gate.
 * A soft bounce is transient (full mailbox, greylisting, temporary server
 * error). Industry standard is to keep retrying until N consecutive soft
 * bounces accumulate, then suppress. A successful delivery resets the counter.
 * Only applies to the BULK gate — transactional (isHardSuppressed/checkMultipleHard)
 * never blocks on soft bounces.
 */
const SOFT_BOUNCE_THRESHOLD = 5;

/**
 * Suppression Service — manages email suppression list for outreach pipeline
 */

/**
 * Competitor and blocked domains — all email (transactional AND outreach) to
 * these domains is hard-blocked at every send point. Add domains in lowercase.
 * No wildcards needed — exact domain match against the @-suffix.
 */
export const BLOCKED_DOMAINS: ReadonlySet<string> = new Set([
  'estatesales.net', // EstateSales.NET — direct competitor
  'estatesales.org', // EstateSales.ORG — same network
  // Converged with the ingest/fetch gate so the send-suppression list and the
  // aggregator/directory blocklist never drift (single source: config/domainBlocklist.ts).
  ...AGGREGATOR_DOMAINS,
  // FAMOUS_UNRELATED_DOMAINS already includes SOCIAL_DOMAINS + AGGREGATOR_DOMAINS plus mega-brand
  // hosts (disney/amazon/google/walmart/target/costco/apple/microsoft/wix/squarespace/godaddy/
  // wordpress/shopify/etc.) -- spread it here so those domains are blocked proactively at send
  // time instead of only after a real bounce (found 2026-07-27: facebook.com, godaddy.com, and
  // several mall-tenant/mega-brand domains had reached EmailSuppression only reactively).
  ...FAMOUS_UNRELATED_DOMAINS,
]);

/**
 * Placeholder / never-real-inbox domains. These addresses never reach a real
 * mailbox (e.g. scraped-organizer placeholders like scraper+slug@system.finda.sale,
 * which has no mail server). Sending to them produces delay/bounce DSN floods that
 * damage sender reputation. Mirrors the seeders' PLACEHOLDER_DOMAINS list.
 * `.wixpress.com` is handled as a suffix in isEmailDomainBlocked (Wix placeholder addrs).
 */
export const UNSENDABLE_DOMAINS: ReadonlySet<string> = new Set([
  'system.finda.sale',
  'sentry.io',       // Sentry error-tracking endpoint — never a real organizer inbox
  'domain.com',
  'domain.org',
  'domain.net',
  'example.com',
  'example.org',
  'example.net',
  'yourdomain.com',
  'yourdomain.org',
  'yourdomain.net',
  'test.com',
  'test.org',
  // noemail.* — non-deliverable placeholder family; noemail.com confirmed 4/4 hard bounce (2026-06)
  'noemail.com',
  'noemail.net',
  'noemail.org',
  // Template placeholders that slipped through to live outreach (Nov 2026 bounces):
  // example@youremail.com (MX points at a dead host, so the DSN is only "delayed" and
  // never hard-suppresses) and username@YOUR-DOMAIN.NAME.
  'youremail.com',
  'youremail.net',
  'yourcompany.com',
  'yourwebsite.com',
  'your-domain.name',
  'yourdomain.name',
]);

/**
 * Specific full email addresses that are known scraped artifacts / template placeholders
 * that slip past domain-level checks. Add entries in lowercase.
 */
const JUNK_FULL_ADDRESSES: ReadonlySet<string> = new Set([
  'filler@godaddy.com',   // GoDaddy template placeholder in website-builder contact fields
  'admin@facebook.com',   // Facebook admin address scraped from NAA/directory profiles
  'info@indiantypefoundry.com', // Indian tech company — scraped from ESN profile mismatch (S-email-inv)
  'plans@tripit.com',     // TripIt itinerary-import address scraped into an organizer row (Nov 2026)
]);

/**
 * Template placeholder local parts (example@, youremail@, username@ ...). Never a real
 * organizer inbox regardless of domain. Checked on every rail via isEmailDomainBlocked.
 */
const PLACEHOLDER_LOCAL_PARTS: ReadonlySet<string> = new Set([
  'example', 'youremail', 'your.email', 'your_email', 'yourname', 'your.name',
  'username', 'user.name', 'sample', 'someone', 'emailaddress', 'email.address',
  // Spanish template placeholders ("your email", "your name").
  'tuemail', 'tucorreo', 'tu.correo', 'tunombre', 'sucorreo', 'correo.electronico',
]);

/**
 * Template addresses on catch-all demo domains, e.g. tu@email.com (Spanish "your@email.com",
 * hard bounce Nov 2026). Only these short placeholder words are blocked, and only on these
 * domains, so real mail.com users are unaffected.
 */
const GENERIC_PLACEHOLDER_DOMAINS: ReadonlySet<string> = new Set([
  'email.com', 'mail.com', 'domain.com', 'correo.com',
]);
const GENERIC_PLACEHOLDER_LOCALS: ReadonlySet<string> = new Set([
  'tu', 'su', 'you', 'your', 'me', 'name', 'nombre', 'correo', 'email', 'mail', 'user', 'test',
]);

/**
 * Invisible / whitespace characters (zero-width space, NBSP, BOM ...) copied in by
 * scrapers. An address containing one never matches its suppression row and hard-bounces
 * (Nov 2026: a zero-width space before "sundayarts@yahoo.com").
 */
/**
 * Page label words a scraper glued onto the front of a mailbox name, e.g. the
 * "Address" label on a contact page producing addressmainstreetcloset@verizon.net
 * (hard bounce, Nov 2026), or a raw "mailto:" href. Prefix match on the local part.
 */
const GLUED_LABEL_PREFIXES: readonly string[] = [
  'mailto', 'address', 'emailaddress', 'e-mail', 'contactemail',
];

function hasGluedLabelPrefix(localPart: string): boolean {
  return GLUED_LABEL_PREFIXES.some(p => localPart.length > p.length && localPart.startsWith(p));
}

/**
 * Misspelled template placeholders, e.g. placehoder@mail.com (hard bounce, Nov 2026).
 * The local part (dots, dashes and underscores removed) is compared to each word;
 * one typo is allowed for words of 7+ letters, two for 11+. Short words are not
 * fuzzy-matched so real names are never caught.
 */
const FUZZY_PLACEHOLDER_WORDS: readonly string[] = [
  'placeholder', 'youremail', 'yourname', 'username', 'emailaddress', 'example',
];
function typoDistance(a: string, b: string): number {
  // Optimal string alignment distance (insert, delete, substitute, swap neighbours).
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}
function isMisspelledPlaceholder(localPart: string): boolean {
  const l = localPart.replace(/[._-]/g, '');
  return FUZZY_PLACEHOLDER_WORDS.some(w => {
    const allowed = w.length >= 11 ? 2 : w.length >= 7 ? 1 : 0;
    return Math.abs(l.length - w.length) <= allowed && typoDistance(l, w) <= allowed;
  });
}

const INVISIBLE_CHAR_RE = /[\s\u00a0\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/;

/**
 * Returns true if the local part of the email is a programmatic hash (32+ hex chars).
 * These are never real user inboxes — they are Sentry error-tracking IDs or similar
 * machine-generated identifiers scraped from error widget config.
 * Example: 605a7baede844d278b89dc95ae0a9123@sentry-next.wixpress.com
 */
const HEX_HASH_RE = /^[0-9a-f]{32,}$/i;

function isHexHashLocalPart(email: string): boolean {
  const atIndex = email.lastIndexOf('@');
  if (atIndex === -1) return false;
  return HEX_HASH_RE.test(email.slice(0, atIndex));
}

/**
 * Internal finda.sale addresses we DO legitimately send to (e.g. the contact-form
 * support inbox). Everything else in the finda.sale zone is blocked below.
 */
const SENDABLE_INTERNAL_ALLOWLIST: ReadonlySet<string> = new Set(
  [
    process.env.SUPPORT_EMAIL || 'support@finda.sale',
    // Extra internal finda.sale inboxes we DO send to — comma-separated env, e.g.
    // SENDABLE_FINDA_SALE_ADDRESSES="info@finda.sale,patrick@finda.sale"
    ...(process.env.SENDABLE_FINDA_SALE_ADDRESSES || '').split(','),
  ].map(s => s.trim().toLowerCase()).filter(Boolean),
);

/**
 * RFC 2606 / RFC 6761 reserved + special-use TLDs. These can never resolve to a real
 * public mail server, so any send produces a guaranteed bounce (Resend 4% account-pause
 * threshold incident 2026-10-25: weekly digest mailed @findasale.test QA accounts).
 */
export const RESERVED_TLDS: ReadonlySet<string> = new Set([
  'test', 'invalid', 'example', 'localhost', 'local',
]);

/** RFC 2606 reserved second-level example domains (and all their subdomains). */
export const RESERVED_EXAMPLE_DOMAINS: ReadonlySet<string> = new Set([
  'example.com', 'example.net', 'example.org',
]);

/**
 * Canonical "can this address never be delivered" check. Pure/synchronous. True for
 * reserved TLDs (.test/.invalid/.example/.localhost/.local), example.com/.net/.org (and
 * subdomains), and any domain without a dot. Does NOT apply business policy (competitor
 * or own-zone blocks) -- see isEmailDomainBlocked for that. Used by the send rails AND
 * MailerLite sync (mailerliteService.isTestOrSyntheticEmail) so there is one definition.
 */
export function isNonDeliverableEmail(email: string): boolean {
  if (!email || typeof email !== 'string') return false;
  const e = email.toLowerCase().trim();
  const atIndex = e.lastIndexOf('@');
  if (atIndex === -1) return false;
  const domain = e.slice(atIndex + 1).replace(/\.$/, '');
  if (!domain || !domain.includes('.')) return true;
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  if (RESERVED_TLDS.has(tld)) return true;
  for (const d of RESERVED_EXAMPLE_DOMAINS) {
    if (domain === d || domain.endsWith('.' + d)) return true;
  }
  return false;
}

/**
 * Returns true if we must NOT send to this address. Synchronous — no DB call.
 * Blocks our own finda.sale zone (no real user has an @finda.sale address — these are
 * scraped placeholders / internal-only), competitor domains, and placeholder domains.
 * Exception: SENDABLE_INTERNAL_ALLOWLIST (e.g. the contact-form support inbox).
 */
export function isEmailDomainBlocked(email: string): boolean {
  const e = email.toLowerCase().trim();
  const atIndex = e.lastIndexOf('@');
  if (atIndex === -1) return false;
  if (SENDABLE_INTERNAL_ALLOWLIST.has(e)) return false;
  if (INVISIBLE_CHAR_RE.test(e)) return true;
  if (PLACEHOLDER_LOCAL_PARTS.has(e.slice(0, atIndex))) return true;
  if (hasGluedLabelPrefix(e.slice(0, atIndex))) return true;
  if (isMisspelledPlaceholder(e.slice(0, atIndex))) return true;
  if (GENERIC_PLACEHOLDER_DOMAINS.has(e.slice(atIndex + 1)) && GENERIC_PLACEHOLDER_LOCALS.has(e.slice(0, atIndex))) return true;
  const domain = e.slice(atIndex + 1);
  // Reserved TLDs (.test/.invalid/...), example.*, and dotless domains never deliver.
  if (isNonDeliverableEmail(e)) return true;
  // Never email our own domain zone (S937 — placeholder/bounce-flood guard).
  if (domain === 'finda.sale' || domain.endsWith('.finda.sale')) return true;
  if (BLOCKED_DOMAINS.has(domain)) return true;
  if (UNSENDABLE_DOMAINS.has(domain)) return true;
  if (domain.endsWith('.wixpress.com')) return true;
  // Specific full-address junk (template placeholders, scraped artifacts)
  if (JUNK_FULL_ADDRESSES.has(e)) return true;
  // Hex-hash local parts are programmatic IDs, never real inboxes
  if (isHexHashLocalPart(e)) return true;
  return false;
}

export const suppressionService = {
  async isSuppressed(email: string): Promise<boolean> {
    // Domain-level block — no DB call needed
    if (isEmailDomainBlocked(email)) return true;

    const suppression = await prisma.emailSuppression.findUnique({
      where: { emailAddress: email.toLowerCase() },
    });

    if (!suppression) return false;
    if (suppression.bounceHard) return true;
    if (suppression.optedOut) return true;
    if (suppression.complaintEmail) return true;
    // Temp suppression for recoverable categories (POLICY_BLOCK / UNKNOWN): blocked
    // only until retryAfter elapses, then the address becomes sendable again.
    if (suppression.retryAfter && suppression.retryAfter > new Date()) return true;
    if (suppression.bounceSoftCount >= SOFT_BOUNCE_THRESHOLD) return true;
    return false;
  },

  async isHardSuppressed(email: string): Promise<boolean> {
    // Transactional guard: blocked-domain + hard bounce + complaint ONLY.
    // Deliberately ignores opt-out and soft-bounce — a user who unsubscribed from
    // marketing must still receive receipts/confirmations they are entitled to.
    if (isEmailDomainBlocked(email)) return true;
    const s = await prisma.emailSuppression.findUnique({ where: { emailAddress: email.toLowerCase() } });
    if (!s) return false;
    return Boolean(s.bounceHard || s.complaintEmail);
  },

  async addSuppression(
    email: string,
    reason: 'hard_bounce' | 'soft_bounce' | 'complaint' | 'opted_out' | 'manual',
    metadata?: {
      organizerId?: string;
      touchNumber?: number;
      resendEventId?: string;
      // Cross-rail deliverability fix (2026-09-13, claude_docs/STATE.md
      // 2026-09-06 P1 row). These three previously had no writer at all for
      // non-Gmail-rail suppressions (e.g. the Resend webhook), so a Resend-
      // rail explicit spam-block/complaint was invisible to
      // deliverabilityMonitorJob.ts's runSpamBlockTripwire, which reads these
      // exact fields. Optional and additive -- existing callers that omit
      // them are unaffected.
      bounceCategory?: string;
      diagnosticCode?: string;
      bounceStatusCode?: string;
    }
  ): Promise<void> {
    const emailLower = email.toLowerCase();
    const update: any = { suppressionReason: reason };
    const create: any = {};

    if (reason === 'hard_bounce') update.bounceHard = true;
    if (reason === 'soft_bounce') {
      update.bounceSoft = new Date();
      // Consecutive soft-bounce counter: increment on existing row, seed to 1 on create.
      update.bounceSoftCount = { increment: 1 };
      create.bounceSoftCount = 1;
    }
    if (reason === 'complaint') update.complaintEmail = new Date();
    if (reason === 'opted_out') update.optedOut = new Date();

    if (metadata?.organizerId) update.relatedOrganizerId = metadata.organizerId;
    if (metadata?.touchNumber) update.relatedTouchNumber = metadata.touchNumber;
    if (metadata?.resendEventId) {
      update.resendEventId = metadata.resendEventId;
      update.resendTimestamp = new Date();
    }
    if (metadata?.bounceCategory) {
      update.bounceCategory = metadata.bounceCategory;
      update.classifiedAt = new Date();
    }
    if (metadata?.diagnosticCode) update.diagnosticCode = metadata.diagnosticCode;
    if (metadata?.bounceStatusCode) update.bounceStatusCode = metadata.bounceStatusCode;

    await prisma.emailSuppression.upsert({
      where: { emailAddress: emailLower },
      create: { emailAddress: emailLower, suppressedAt: new Date(), ...update, ...create },
      update,
    });
  },

  /**
   * Reset the consecutive soft-bounce state for an address after a confirmed
   * successful delivery. Clears bounceSoft + bounceSoftCount so the address
   * starts fresh. No-op if no suppression row exists (updateMany never throws
   * on zero matches).
   */
  async resetSoftBounce(email: string): Promise<void> {
    await prisma.emailSuppression.updateMany({
      where: { emailAddress: email.toLowerCase() },
      data: { bounceSoft: null, bounceSoftCount: 0 },
    });
  },

  async processBounce(email: string, type: 'hard' | 'soft'): Promise<void> {
    const reason = type === 'hard' ? 'hard_bounce' : 'soft_bounce';
    await suppressionService.addSuppression(email, reason);
  },

  async processComplaint(email: string, metadata?: { resendEventId?: string }): Promise<void> {
    // A complaint (recipient clicked "report spam") IS the explicit spam-
    // reputation signal regardless of which rail sent the mail -- always tag
    // bounceCategory:'COMPLAINT' so it's recognized by
    // deliverabilityMonitorJob.ts's runSpamBlockTripwire the same way a
    // Gmail-rail feedback-loop complaint already is. 2026-09-13 cross-rail fix.
    await suppressionService.addSuppression(email, 'complaint', { ...metadata, bounceCategory: 'COMPLAINT' });
  },

  async processOptOut(email: string): Promise<void> {
    await suppressionService.addSuppression(email, 'opted_out');
    await prisma.directoryClaimEmail.updateMany({
      where: { emailAddress: email.toLowerCase() },
      data: { status: 'OPTED_OUT' },
    });
  },

  /**
   * Counterpart to processOptOut() -- clears ONLY the opted-out flag, used when
   * a user re-enables notifications via POST /unsubscribe/resubscribe (type
   * 'all'). Deliberately does not touch bounceHard/complaintEmail/bounceSoftCount
   * -- a user re-subscribing should never silently undo a real bounce/complaint
   * suppression. No-op if no suppression row exists.
   */
  async clearOptOut(email: string): Promise<void> {
    await prisma.emailSuppression.updateMany({
      where: { emailAddress: email.toLowerCase() },
      data: { optedOut: null },
    });
  },

  async checkMultiple(emails: string[]): Promise<Map<string, boolean>> {
    const emailsLower = emails.map(e => e.toLowerCase());

    // Pre-filter: domain-blocked addresses never need a DB call
    const result = new Map<string, boolean>();
    const needsDbCheck: string[] = [];
    for (const email of emailsLower) {
      if (isEmailDomainBlocked(email)) {
        result.set(email, true);
      } else {
        needsDbCheck.push(email);
        result.set(email, false); // default; may be overwritten below
      }
    }

    if (needsDbCheck.length === 0) return result;

    const suppressions = await prisma.emailSuppression.findMany({
      where: { emailAddress: { in: needsDbCheck } },
    });

    for (const supp of suppressions) {
      if (supp.bounceHard || supp.optedOut || supp.complaintEmail || supp.bounceSoftCount >= SOFT_BOUNCE_THRESHOLD) {
        result.set(supp.emailAddress, true);
      }
    }

    return result;
  },

  /**
   * Hard-only batch suppression check — the rail-level floor enforced by BOTH
   * email rails (Resend transactional + Gmail). IDENTICAL structure to
   * checkMultiple() EXCEPT the DB predicate is hard-only: a recipient is blocked
   * only if its domain is blocked (finda.sale zone, competitors, placeholders) OR
   * its EmailSuppression row has bounceHard || complaintEmail. Deliberately ignores
   * optedOut and bounceSoft — those are marketing-only signals and must NOT block
   * transactional mail (receipts, resets, payouts a user is entitled to).
   */
  async checkMultipleHard(emails: string[]): Promise<Map<string, boolean>> {
    const emailsLower = emails.map(e => e.toLowerCase());

    // Pre-filter: domain-blocked addresses never need a DB call
    const result = new Map<string, boolean>();
    const needsDbCheck: string[] = [];
    for (const email of emailsLower) {
      if (isEmailDomainBlocked(email)) {
        result.set(email, true);
      } else {
        needsDbCheck.push(email);
        result.set(email, false); // default; may be overwritten below
      }
    }

    if (needsDbCheck.length === 0) return result;

    const suppressions = await prisma.emailSuppression.findMany({
      where: { emailAddress: { in: needsDbCheck } },
    });

    for (const supp of suppressions) {
      if (supp.bounceHard || supp.complaintEmail) {
        result.set(supp.emailAddress, true);
      }
    }

    return result;
  },
};
