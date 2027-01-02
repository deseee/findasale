import { google } from 'googleapis';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { prisma } from '../lib/prisma';
import { syncResendSuppressions } from './resendSuppressionSync';
import { type FailedRecipient, type MailboxMessage, isAboutOurMail, isDeliveryReport, isOwnAddress, quotesOurMail, recipientsInReport } from './deliveryReport';

/**
 * Bounce Suppression Service
 *
 * Polls a Gmail mailbox for mailer-daemon / postmaster delivery-failure
 * notifications, extracts the bounced recipient address, upserts it into
 * EmailSuppression, and moves the processed message to Trash.
 *
 * MAILBOX ROUTING (UPDATED 2026-07-15 — see ADR-bounce-suppression-mailbox-fix.md
 * status block dated 2026-06-23/24, S1025/S1030): the original plan below this
 * paragraph (promote find@outreach.finda.sale to a full mailbox) was ABANDONED.
 * The actually-implemented fix instead changed ImprovMX forwarding so
 * outreach@finda.sale bounces route to outreach@outreach.finda.sale (a real
 * Google Workspace inbox), and GMAIL_MAILBOX_REFRESH_TOKEN authenticates
 * outreach@finda.sale (confirmed via users.getProfile 2026-07-15 and a live
 * process-bounces trigger, both showing 0 bounce messages — consistent with
 * clean recent sends, not a misconfigured mailbox). The EXPECTED_BOUNCE_MAILBOX
 * constant below still says find@outreach.finda.sale for historical/self-doc
 * reasons only — it does NOT reflect which account is actually authenticated
 * and should not be used to diagnose a mailbox mismatch. Two Cowork sessions
 * (2026-07-15) wrongly concluded the pipeline was broken from this stale
 * comment before verifying live — don't repeat that; verify via a live
 * process-bounces trigger + Railway logs instead of this paragraph.
 *
 *   The mailbox is selected purely by which refresh token is set in env:
 *   GMAIL_MAILBOX_REFRESH_TOKEN currently holds a gmail.modify-scoped token for
 *   outreach@finda.sale. OUTREACH_BOUNCE_MAILBOX is an OPTIONAL, self-documenting
 *   env var naming the expected mailbox for logging — it is stale (still says
 *   find@outreach.finda.sale) and does NOT change which credential is used.
 *
 * Auth pattern copied from lib/emailService.ts (createGmailClient).
 * Uses the same GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET. The refresh token is
 * GMAIL_MAILBOX_REFRESH_TOKEN (preferred) with GMAIL_REFRESH_TOKEN fallback.
 *
 * Scheduled: daily at 06:00 UTC via GitHub Actions
 * (.github/workflows/pipeline-bounce-suppress.yml → POST /api/internal/jobs/run
 * with job 'process-bounces'). No longer an in-process node-cron job.
 *
 * CORRECTION 2026-08-17 (live evidence, third time this has been "fixed" wrong --
 * read this before touching mailbox routing again). Everything in the paragraph
 * above (2026-07-15 update) is STALE. Confirmed live today: real NDR bounces
 * (Microsoft postmaster, 2026-06-11 and 2026-08-16) are addressed to
 * outreach@finda.sale and land in deseee@gmail.com (personal Gmail, via ImprovMX
 * root-domain forwarding) -- NOT outreach@outreach.finda.sale, NOT
 * find@outreach.finda.sale. EmailSuppression has recorded ZERO new BOUNCED rows
 * since 2026-06-20 (direct prod query) -- the "0 bounce messages, consistent
 * with clean sends" conclusion in the paragraph above was the same false-negative
 * every prior attempt made: 0 results looks identical whether sends are clean OR
 * the mailbox is simply wrong. It was wrong.
 *
 * Root cause, confirmed via code read (outreachEmailsCron.ts) + this project's own
 * 2026-06-13 ADR: OUTREACH_FROM_EMAIL correctly sets the raw MIME From: header to
 * find@outreach.finda.sale, but Gmail API's users.messages.send sets the SMTP
 * envelope sender / Return-Path to the OAuth-AUTHENTICATED account's own primary
 * address (outreach@finda.sale) regardless of the From: header. This is a real
 * Gmail API constraint, not a config bug -- setting OUTREACH_FROM_EMAIL alone can
 * never fix bounce routing. Because outreach@finda.sale's own mailbox can never
 * receive inbound mail either (root finda.sale MX = ImprovMX, must stay that way
 * for support@/info@/legal@ forwarding), NO mailbox this app's Gmail OAuth client
 * can poll will ever actually receive these bounces -- except deseee@gmail.com,
 * which is where they empirically land.
 *
 * Attempted fix: point GMAIL_MAILBOX_REFRESH_TOKEN at deseee@gmail.com. Blocked
 * (2026-08-17): the GMAIL_CLIENT_ID/SECRET OAuth app is configured "Internal" in
 * Google Cloud (org-only) -- deseee@gmail.com is outside the finda.sale Workspace
 * org, so Google refuses the consent screen outright (error 403 org_internal)
 * before any token exchange. Needs the OAuth consent screen flipped to External +
 * deseee@gmail.com added as a test user (console.cloud.google.com/auth/audience,
 * project number 955070470579) before a working GMAIL_MAILBOX_REFRESH_TOKEN for
 * deseee@gmail.com can be minted. This is a Patrick action (security-setting
 * change) -- see STATE.md Blocked Queue for current status.
 *
 * UPDATE 2026-09-04 -- the OAuth path above is no longer the live default. Google
 * enforces a 7-day refresh-token expiry on External+Testing-status OAuth apps
 * requesting Gmail's restricted scopes (confirmed live: refresh_token_expires_in
 * = 604799 seconds), so GMAIL_MAILBOX_REFRESH_TOKEN died on a roughly-weekly
 * cycle requiring a manual OAuth re-consent every time. Domain-wide delegation
 * was evaluated and ruled out -- bounces land at deseee@gmail.com, a personal
 * (non-Workspace) account, so it is not eligible. Replaced with IMAP + a Gmail
 * App Password (does not expire on a schedule) against the same deseee@gmail.com
 * mailbox -- see ADR-bounce-polling-imap-app-password-2026-09-04.md in
 * claude_docs/feature-notes/ for the full decision record. Controlled by
 * BOUNCE_POLL_METHOD ('imap' default, 'oauth' emergency rollback -- the OAuth
 * path below is kept intact for exactly this fallback).
 */

// Optional self-documenting expected mailbox (does NOT select the credential —
// the credential is whichever refresh token is set below). Logged for diagnostics.
const EXPECTED_BOUNCE_MAILBOX =
  process.env.OUTREACH_BOUNCE_MAILBOX || 'find@outreach.finda.sale';

interface ProcessResult {
  processed: number;
  suppressed: number;
  errors: string[];
}

// ---------------------------------------------------------------------------
// Bounce mailbox transport switch (added 2026-09-04, see ADR in
// claude_docs/feature-notes/ADR-bounce-polling-imap-app-password-2026-09-04.md).
// 'imap' (default): IMAP + Gmail App Password, no OAuth, no expiry.
// 'oauth': emergency rollback to the legacy Gmail API OAuth path below, in case
// IMAP proves unreliable in production. GMAIL_MAILBOX_REFRESH_TOKEN must still
// be a live token for this fallback to work (it expires ~7 days after mint).
// ---------------------------------------------------------------------------
const BOUNCE_POLL_METHOD = (process.env.BOUNCE_POLL_METHOD || 'imap').toLowerCase();

/** Both transports stop at this many messages, so a full page means more may exist. */
const MAX_MESSAGES_PER_RUN = 2000;

/** Gmail deletes trashed mail after 30 days and processBounces() trashes what it handles, so older messages are gone. */
const MAILBOX_LOOKBACK_DAYS = 30;

type NormalizedBounceMessage = MailboxMessage & { inSpam?: boolean };

interface BounceMailboxSession {
  /** Searches the inbox side and Spam, and Trash too when asked. */
  listMessageIds(query: string, options?: { includeTrash?: boolean }): Promise<string[]>;
  getMessage(id: string): Promise<NormalizedBounceMessage>;
  trashMessage(id: string): Promise<void>;
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------------------
// LEGACY Gmail API OAuth client factory — prefers GMAIL_MAILBOX_REFRESH_TOKEN
// (needs gmail.modify scope to list/get/trash messages). Falls back to
// GMAIL_REFRESH_TOKEN. Same pattern as scripts/outreach-mailbox-ops.js.
// Only used when BOUNCE_POLL_METHOD='oauth' (emergency rollback — see above).
//
// IMPORTANT (ADR-bounce-suppression-mailbox-fix): GMAIL_MAILBOX_REFRESH_TOKEN
// MUST authenticate find@outreach.finda.sale (the mailbox bounce DSNs return to).
// If it authenticates any other account, processBounces lists 0 messages forever.
// ---------------------------------------------------------------------------
function createGmailOAuthClient() {
  const token = process.env.GMAIL_MAILBOX_REFRESH_TOKEN || process.env.GMAIL_REFRESH_TOKEN;
  if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_CLIENT_SECRET || !token) {
    throw new Error('[bounceSuppressService] Missing GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, or GMAIL_MAILBOX_REFRESH_TOKEN (or GMAIL_REFRESH_TOKEN)');
  }
  if (!process.env.GMAIL_MAILBOX_REFRESH_TOKEN) {
    console.warn(
      `[bounceSuppressService] GMAIL_MAILBOX_REFRESH_TOKEN not set — falling back to GMAIL_REFRESH_TOKEN. ` +
        `For bounce polling to work this token MUST authenticate ${EXPECTED_BOUNCE_MAILBOX} with gmail.modify scope.`,
    );
  }
  const oauth2Client = new google.auth.OAuth2(
    process.env.GMAIL_CLIENT_ID,
    process.env.GMAIL_CLIENT_SECRET
  );
  oauth2Client.setCredentials({ refresh_token: token });
  return google.gmail({ version: 'v1', auth: oauth2Client });
}

// ---------------------------------------------------------------------------
// LEGACY session: wraps the OAuth Gmail API client in the same
// BounceMailboxSession shape the IMAP path below provides, so processBounces()
// and reclassifyBounces() never need to know which transport is live.
// ---------------------------------------------------------------------------
async function createOAuthBounceSession(): Promise<BounceMailboxSession> {
  const gmail = createGmailOAuthClient();
  return {
    async listMessageIds(query: string): Promise<string[]> {
      return listAllMessageIds(gmail, query);
    },
    async getMessage(id: string): Promise<NormalizedBounceMessage> {
      const msgResp: any = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
      const msg = msgResp.data;
      const headers: Array<{ name?: string | null; value?: string | null }> = msg.payload?.headers ?? [];
      const bodyText = extractText(msg.payload ?? {});
      return { headers, bodyText, inSpam: (msg.labelIds ?? []).includes('SPAM') };
    },
    async trashMessage(id: string): Promise<void> {
      await gmail.users.messages.trash({ userId: 'me', id });
    },
    async dispose(): Promise<void> {
      // REST-based Gmail API client — no persistent connection to close.
    },
  };
}

// ---------------------------------------------------------------------------
// LIVE DEFAULT session: IMAP + Gmail App Password against GMAIL_BOUNCE_IMAP_USER
// (deseee@gmail.com). No OAuth, no refresh-token expiry. See the 2026-09-04 ADR
// referenced above for the full rationale.
// ---------------------------------------------------------------------------
async function createImapBounceSession(): Promise<BounceMailboxSession> {
  const user = process.env.GMAIL_BOUNCE_IMAP_USER;
  const pass = process.env.GMAIL_BOUNCE_IMAP_APP_PASSWORD;
  if (!user || !pass) {
    throw new Error('[bounceSuppressService] Missing GMAIL_BOUNCE_IMAP_USER or GMAIL_BOUNCE_IMAP_APP_PASSWORD');
  }

  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  await client.connect();

  // An IMAP search covers the opened folder only, whatever the query says: "in:anywhere" does not reach further here, as it does
  // in the Gmail API. "All Mail" holds neither Spam nor Trash, so until 2026-12-30 every report that Gmail filed as spam was missed.
  // Production showed it on 2026-12-29: two reports were handled and trashed at 14:26, and at 17:51 the same search found none.
  const folders = { all: '[Gmail]/All Mail', spam: '[Gmail]/Spam' as string | null, trash: '[Gmail]/Trash' as string | null };
  try {
    const mailboxes = await client.list();
    const pathOf = (use: string): string | null => mailboxes.find((mb: any) => mb.specialUse === use)?.path ?? null;
    if (mailboxes.length > 0) {
      folders.all = pathOf('\\All') ?? folders.all;
      folders.spam = pathOf('\\Junk');
      folders.trash = pathOf('\\Trash');
      if (!folders.spam) {
        console.warn('[bounceSuppressService] The Spam folder is not shown over IMAP, so reports in Spam are missed. Turn on "Show in IMAP" for Spam in the Gmail label settings.');
      }
    }
  } catch (err: any) {
    console.warn('[bounceSuppressService] Could not list the mailbox folders, using their usual names:', err.message);
  }

  let lock: { release: () => void } | null = null;
  let opened: string | null = null;
  const open = async (path: string): Promise<void> => {
    if (opened === path) return;
    lock?.release();
    lock = null;
    opened = null;
    lock = await client.getMailboxLock(path);
    opened = path;
  };
  // A message number means something in its own folder only, so an id carries both.
  const parseId = (id: string): { path: string; uid: number } => {
    const cut = id.lastIndexOf('|');
    return { path: id.slice(0, cut), uid: Number(id.slice(cut + 1)) };
  };

  return {
    async listMessageIds(query: string, options: { includeTrash?: boolean } = {}): Promise<string[]> {
      const ids: string[] = [];
      // Trash first: it holds the older ones.
      for (const path of [options.includeTrash ? folders.trash : null, folders.all, folders.spam]) {
        if (!path) continue;
        await open(path);
        const uids = await client.search({ gmraw: query }, { uid: true });
        // imapflow answers false (it does not throw) when the server refuses the search or no mailbox is open.
        // 2026-12-29: that used to be returned as [], which read as "no bounce messages". Both callers catch this.
        if (!Array.isArray(uids)) throw new Error('IMAP search failed (no result from the server)');
        ids.push(...uids.map((uid: number) => `${path}|${uid}`));
      }
      // Safety cap mirrors the OAuth path's maxPages*100 cap (2,000 msgs/run).
      if (ids.length > MAX_MESSAGES_PER_RUN) {
        console.warn(`[bounceSuppressService] IMAP search returned ${ids.length} messages, capping at ${MAX_MESSAGES_PER_RUN} for this run.`);
      }
      return ids.slice(0, MAX_MESSAGES_PER_RUN);
    },
    async getMessage(id: string): Promise<NormalizedBounceMessage> {
      const { path, uid } = parseId(id);
      await open(path);
      const msg: any = await client.fetchOne(uid, { source: true }, { uid: true });
      if (!msg || !msg.source) {
        throw new Error(`IMAP fetchOne returned no source for UID ${uid}`);
      }
      return { ...(await readMailSource(msg.source)), inSpam: path === folders.spam };
    },
    async trashMessage(id: string): Promise<void> {
      const { path, uid } = parseId(id);
      await open(path);
      await client.messageMove([uid], folders.trash ?? '[Gmail]/Trash', { uid: true });
    },
    async dispose(): Promise<void> {
      try {
        lock?.release();
      } catch {
        // already released or connection gone — non-fatal
      }
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
}

/** Exported for tests: a raw message as the parser below needs it, with a report's machine-readable part kept whole. */
export async function readMailSource(source: Buffer | string): Promise<MailboxMessage> {
  const parsed: any = await simpleParser(source, { keepDeliveryStatus: true } as any);
  const part = (type: RegExp): string =>
    (parsed.attachments ?? []).filter((a: any) => type.test(a.contentType ?? '')).map((a: any) => a.content?.toString('utf8') ?? '').join('\n\n');
  return {
    headers: (parsed.headerLines ?? []).map((hl: any) => ({ name: hl.key, value: hl.line.slice(hl.line.indexOf(':') + 1).trim() })),
    bodyText: parsed.text ?? '',
    deliveryStatus: part(/^message\/(global-)?delivery-status$/i),
    returnedMail: part(/^(message\/(rfc822|global)|text\/rfc822-headers|message\/global-headers)$/i),
  };
}

async function openBounceMailboxSession(): Promise<BounceMailboxSession> {
  if (BOUNCE_POLL_METHOD === 'oauth') {
    console.log('[bounceSuppressService] BOUNCE_POLL_METHOD=oauth — using legacy Gmail API OAuth path.');
    return createOAuthBounceSession();
  }
  return createImapBounceSession();
}

// ---------------------------------------------------------------------------
// Address extraction helpers
// ---------------------------------------------------------------------------

/**
 * Try to pull a bounced address from common bounce header patterns and body text.
 * Returns the first valid-looking email address found, or null.
 */
function extractBouncedAddress(headers: Array<{ name?: string | null; value?: string | null }>, bodyText: string): string | null {
  // 1. X-Failed-Recipients header (most reliable — set by many MTAs)
  const failedHeader = headers.find(h => h.name?.toLowerCase() === 'x-failed-recipients');
  if (failedHeader?.value) {
    const addr = parseFirstEmail(failedHeader.value);
    if (addr) return addr;
  }

  // 2. Final-Recipient header in DSN (RFC 3464)
  const finalRecipient = headers.find(h => h.name?.toLowerCase() === 'final-recipient');
  if (finalRecipient?.value) {
    const addr = parseFirstEmail(finalRecipient.value);
    if (addr) return addr;
  }

  // 3. Original-Rcpt-To header
  const origRcpt = headers.find(h => h.name?.toLowerCase() === 'original-rcpt-to');
  if (origRcpt?.value) {
    const addr = parseFirstEmail(origRcpt.value);
    if (addr) return addr;
  }

  // 4. Scan body text for the most common DSN phrase patterns
  //    "The following address(es) failed:" / "did not reach" / "undeliverable to"
  const bodyPatterns = [
    /the following address(?:es)? failed:\s*([\w._%+\-]+@[\w.\-]+\.[a-z]{2,})/i,
    /undeliverable(?:\s+to)?\s+([\w._%+\-]+@[\w.\-]+\.[a-z]{2,})/i,
    /delivery to the following recipient[^:]*failed[^\n]*\n\s*([\w._%+\-]+@[\w.\-]+\.[a-z]{2,})/i,
    /final[- ]recipient:.*rfc822;\s*([\w._%+\-]+@[\w.\-]+\.[a-z]{2,})/i,
  ];
  for (const pattern of bodyPatterns) {
    const m = bodyText.match(pattern);
    if (m?.[1]) return m[1].trim().toLowerCase();
  }

  // 5. Last-resort generic email scan — avoid matching our own sending domain
  const emailRe = /([\w._%+\-]+@[\w.\-]+\.[a-z]{2,})/gi;
  let m: RegExpExecArray | null;
  while ((m = emailRe.exec(bodyText)) !== null) {
    const candidate = m[1].toLowerCase();
    // Skip system addresses and our own sending domains
    if (
      candidate.includes('mailer-daemon') ||
      candidate.includes('postmaster') ||
      candidate.includes('finda.sale') ||
      candidate.includes('outreach.finda.sale')
    ) continue;
    return candidate;
  }

  return null;
}

/**
 * Everyone a report says did not get our mail. From its machine-readable part when it has one, else from the headers and the text
 * as before, which can only name one. Our own addresses and the mailbox itself are never among them.
 */
export function failedRecipientsOf(message: MailboxMessage): FailedRecipient[] {
  const mailbox = process.env.GMAIL_BOUNCE_IMAP_USER;
  const reported = recipientsInReport(message.deliveryStatus ?? '');
  const listed = reported.length > 0 ? reported : [extractBouncedAddress(message.headers, message.bodyText)]
    .filter((a): a is string => !!a)
    .map((address) => ({ address, action: null, statusCode: null, diagnostic: null }));
  const seen = new Set<string>();
  return listed.filter((r) => !isOwnAddress(r.address, mailbox) && !seen.has(r.address) && seen.add(r.address));
}

/** Why one recipient's mail failed: what the report says of that recipient first, the text of the message second. */
export function classifyRecipient(message: MailboxMessage, recipient: FailedRecipient): BounceClassification {
  if (recipient.action === 'delayed') return { category: 'TRANSIENT', statusCode: recipient.statusCode, diagnostic: recipient.diagnostic };
  if (!recipient.statusCode) return classifyBounce(message.headers, message.bodyText);
  const own = classifyBounce(
    [{ name: 'status', value: recipient.statusCode }, ...(recipient.diagnostic ? [{ name: 'diagnostic-code', value: recipient.diagnostic }] : [])],
    ''
  );
  return own.category === 'UNKNOWN' ? { ...classifyBounce([{ name: 'status', value: recipient.statusCode }], message.bodyText), diagnostic: recipient.diagnostic } : own;
}

function parseFirstEmail(value: string): string | null {
  const m = value.match(/([\w._%+\-]+@[\w.\-]+\.[a-z]{2,})/i);
  return m ? m[1].toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// Bounce classification
// ---------------------------------------------------------------------------

type BounceCategory =
  | 'DEAD_MAILBOX'
  | 'NO_MX'
  | 'POLICY_BLOCK'
  | 'TRANSIENT'
  | 'COMPLAINT'
  | 'UNKNOWN';

interface BounceClassification {
  category: BounceCategory;
  statusCode: string | null;
  diagnostic: string | null;
}

/**
 * Keyword-only classification of raw diagnostic/bounce text -- no DSN headers
 * or SMTP status code required. Exported so a non-Gmail rail's own webhook
 * (Resend's email.bounced/email.complained, routes/outreach.ts) can classify
 * its bounce message through the SAME rules the Gmail-rail bounce-mailbox
 * scan uses below, feeding the SAME bounceCategory field that
 * deliverabilityMonitorJob.ts's runSpamBlockTripwire already alerts on --
 * rather than building a second, rail-specific detector. Added 2026-09-13,
 * cross-rail deliverability monitoring fix (claude_docs/STATE.md 2026-09-06
 * P1 blocked-queue row: "deliverabilityMonitorJob.ts has zero visibility
 * into the Resend transactional rail").
 */
export function classifyDiagnosticKeywords(text: string): 'POLICY_BLOCK' | 'COMPLAINT' | null {
  if (/message (rejected|blocked)|unsolicited|policy|spam|answer\/69585|content (?:was |is |has been )?(?:rejected|blocked|denied|not accepted)|(?:due to|because of|for) (?:its |the )?(?:message )?content/i.test(text)) {
    return 'POLICY_BLOCK';
  }
  if (/complaint|feedback[- ]?loop|abuse report|this is a complaint/i.test(text)) {
    return 'COMPLAINT';
  }
  return null;
}

/**
 * Inspect the DSN headers + body and classify the bounce so we suppress
 * proportionally: permanent dead-mailbox / no-MX failures get hard-suppressed,
 * while recoverable Google policy blocks (5.7.1 "Message rejected") get a
 * time-boxed retryAfter cooldown instead of a permanent hard suppression.
 */
export function classifyBounce(
  headers: Array<{ name?: string | null; value?: string | null }>,
  bodyText: string
): BounceClassification {
  // --- Extract enhanced SMTP status code ---
  // Prefer the DSN Status: header (RFC 3464), else scan the body.
  let statusCode: string | null = null;
  const statusHeader = headers.find(h => h.name?.toLowerCase() === 'status');
  if (statusHeader?.value) {
    const m = statusHeader.value.match(/\b([245]\.\d{1,3}\.\d{1,3})\b/);
    if (m) statusCode = m[1];
  }
  if (!statusCode) {
    const m = bodyText.match(/\b([245]\.\d{1,3}\.\d{1,3})\b/);
    if (m) statusCode = m[1];
  }
  // Fall back to a bare 3-digit SMTP reply code if no enhanced code was found.
  if (!statusCode) {
    const m = bodyText.match(/\b([245]\d{2})\b/);
    if (m) statusCode = m[1];
  }

  // --- Extract diagnostic text ---
  let diagnostic: string | null = null;
  const diagHeader = headers.find(h => h.name?.toLowerCase() === 'diagnostic-code');
  if (diagHeader?.value) {
    diagnostic = diagHeader.value.trim();
  }
  if (!diagnostic) {
    const m = bodyText.match(/the response was:\s*([^\n]+)/i);
    if (m?.[1]) diagnostic = m[1].trim();
  }

  // Combined haystack for keyword classification.
  const hay = `${diagnostic ?? ''}\n${bodyText}`;
  const code = statusCode ?? '';

  // --- Classify (order matters: most specific / most recoverable first) ---

  // TRANSIENT — 4.x.x soft failures. Only fall back to "will retry"-style
  // keyword language when NO enhanced status code was found at all — a
  // present 5.x.x code is a permanent RFC 3463 failure and must never be
  // downgraded to TRANSIENT by generic retry/boilerplate wording in the DSN
  // body (observed 2026-10-15/16: 5.1.2 "bad destination system address"
  // bounces were misclassified TRANSIENT this way and silently went
  // unsuppressed). A 4.x.x code is still always TRANSIENT regardless of text.
  if (/^4\./.test(code) || (!code && /delivery incomplete|will retry|temporary|try again/i.test(hay))) {
    return { category: 'TRANSIENT', statusCode, diagnostic };
  }

  // DEAD_MAILBOX — permanent recipient-does-not-exist failures.
  if (
    /^5\.1\.(1|3|6|10)$/.test(code) || // 5.1.10 is Microsoft's RecipientNotFound: it was read as a policy block and retried weekly
    /^5\.2\./.test(code) ||
    /user unknown|mailbox (is )?disabled|address (couldn'?t be found|not found)|no such user|recipient.*rejected|recipient ?not ?found|does not exist|unable to receive/i.test(hay)
  ) {
    return { category: 'DEAD_MAILBOX', statusCode, diagnostic };
  }

  // NO_MX — domain has no mail server / DNS failure.
  if (code === '5.1.2' || code === '5.4.4' || /DNS (Error|type)|no MX|MX .*lookup|domain .*not found|nxdomain/i.test(hay)) {
    return { category: 'NO_MX', statusCode, diagnostic };
  }

  // POLICY_BLOCK / COMPLAINT — keyword-only part factored into
  // classifyDiagnosticKeywords() (below classifyBounce) so the Resend-webhook
  // handler (routes/outreach.ts) can classify a Resend-rail bounce/complaint
  // through these SAME rules, instead of a second drifting copy. See
  // claude_docs/STATE.md 2026-09-06 P1 row (deliverabilityMonitorJob.ts
  // cross-rail spam-block tripwire coverage).
  const keywordCategory = classifyDiagnosticKeywords(hay);

  // POLICY_BLOCK — recoverable provider policy / content rejection (e.g. Google 5.7.1).
  if (/^5\.7\./.test(code) || keywordCategory === 'POLICY_BLOCK') {
    return { category: 'POLICY_BLOCK', statusCode, diagnostic };
  }

  // COMPLAINT — feedback-loop / abuse report.
  if (keywordCategory === 'COMPLAINT') {
    return { category: 'COMPLAINT', statusCode, diagnostic };
  }

  return { category: 'UNKNOWN', statusCode, diagnostic };
}

/**
 * Decode a Gmail message part body (base64url encoded).
 */
function decodeBody(data?: string | null): string {
  if (!data) return '';
  try {
    return Buffer.from(data, 'base64url').toString('utf-8');
  } catch {
    return '';
  }
}

/**
 * Recursively extract all text from a MIME message payload.
 */
function extractText(payload: { mimeType?: string | null; body?: { data?: string | null } | null; parts?: any[] | null }): string {
  const mimeType = payload.mimeType ?? '';
  if (mimeType === 'text/plain' || mimeType === 'text/html') {
    return decodeBody(payload.body?.data);
  }
  if (payload.parts) {
    return payload.parts.map((p: any) => extractText(p)).join('\n');
  }
  return '';
}

// ---------------------------------------------------------------------------
// Paginated message listing
// ---------------------------------------------------------------------------

/**
 * List ALL Gmail message IDs matching a query, following nextPageToken until
 * exhausted (or maxPages is hit as a safety cap).
 *
 * BUG FIX (2026-07-03): both processBounces() and reclassifyBounces() previously
 * called gmail.users.messages.list() once with maxResults: 100 and never read
 * listResp.data.nextPageToken -- silently capping every run at the 100 NEWEST
 * matching messages. During the 2026-06-16..06-21 send spike (899 sends, up to
 * ~26% daily bounce rate) this produced well over 100 bounce DSNs; the one-time
 * reclassify-bounces backfill (BQ S1020) only ever touched its first page, which
 * is the direct cause of 125/151 EmailSuppression rows still having
 * classifiedAt = NULL as of 2026-07-03. Fixing here, shared by both callers, so
 * neither can silently truncate again.
 */
async function listAllMessageIds(
  gmail: ReturnType<typeof google.gmail>,
  query: string,
  maxPages = 20 // safety cap: 20 pages * 100 = up to 2,000 messages per run
): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  let page = 0;

  do {
    const listResp: any = await gmail.users.messages.list({
      userId: 'me',
      q: query,
      maxResults: 100,
      pageToken,
    });
    const batch = (listResp.data.messages ?? []).map((m: any) => m.id!).filter(Boolean);
    ids.push(...batch);
    pageToken = listResp.data.nextPageToken ?? undefined;
    page++;
  } while (pageToken && page < maxPages);

  if (pageToken) {
    console.warn(
      `[bounceSuppressService] listAllMessageIds: hit maxPages=${maxPages} safety cap for query "${query}" -- more messages may remain unfetched.`
    );
  }

  return ids;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Self-limiting boot-time backfill trigger (2026-07-03, S1065).
 *
 * reclassifyBounces() was historically a manual one-off job (no scheduled
 * trigger, no automatic cron) -- it required someone to hit
 * POST /api/internal/jobs/run with job="reclassify-bounces" and the
 * x-internal-secret header by hand. That's real friction for a job that only
 * ever needs to run until the historical backlog is caught up.
 *
 * This wraps it in a cheap guard: on every server boot, count
 * EmailSuppression rows with classifiedAt still NULL. If zero, do nothing
 * (near-zero cost -- one indexed COUNT query). If any remain, run
 * reclassifyBounces() once. Once the backlog is cleared this becomes a
 * permanent no-op on every future boot, so it's safe to leave wired in
 * rather than removing it after this one use.
 *
 * Fire-and-forget from index.ts's listen() callback -- never blocks server
 * startup, and every internal error is caught here so a Gmail/API failure
 * can't crash the process.
 */
export const bounceSuppressService_runReclassifyBackfillIfNeeded = async (): Promise<void> => {
  try {
    const unclassifiedCount = await prisma.emailSuppression.count({
      where: { classifiedAt: null },
    });

    if (unclassifiedCount === 0) {
      console.log('[bounceSuppressService] Boot check: no unclassified EmailSuppression rows -- skipping backfill.');
      return;
    }

    console.log(
      `[bounceSuppressService] Boot check: ${unclassifiedCount} EmailSuppression row(s) with classifiedAt=NULL -- running one-time reclassify backfill.`
    );
    const result = await bounceSuppressService.reclassifyBounces();
    console.log(
      `[bounceSuppressService] Boot backfill done. processed=${result.processed} updated=${result.suppressed} errors=${result.errors.length}`
    );
    if (result.errors.length > 0) {
      console.warn('[bounceSuppressService] Boot backfill errors:', result.errors.slice(0, 5));
    }
  } catch (err: any) {
    console.error('[bounceSuppressService] Boot backfill check failed (non-fatal, server continues):', err.message);
  }
};

/**
 * After a reclassify pass that read the mailbox: rows older than the mailbox lookback that are still unclassified have no
 * message left to classify (opt-outs, pre-send checks, Resend-rail bounces, or mail Gmail has since deleted), so mark them
 * reviewed. Without this the boot check above found the same rows on every deploy, forever (2026-12-29).
 *
 * Bookkeeping only: suppressionService decides on bounceHard, optedOut, complaintEmail, retryAfter and bounceSoftCount, and
 * none of those is written here, so no address becomes blocked or unblocked. A real reason already on the row is kept.
 * A later bounce still reclassifies the row (both jobs match by address, not by classifiedAt).
 */
async function markRowsWithoutMessageReviewed(): Promise<number> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - MAILBOX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const stale = { classifiedAt: null, createdAt: { lt: cutoff }, suppressedAt: { lt: cutoff } };
  const unnamed = await prisma.emailSuppression.updateMany({
    where: { ...stale, suppressionReason: null },
    data: { classifiedAt: now, suppressionReason: 'UNKNOWN' },
  });
  const named = await prisma.emailSuppression.updateMany({ where: stale, data: { classifiedAt: now } });
  const reviewed = unnamed.count + named.count;
  if (reviewed > 0) {
    console.log(
      `[bounceSuppressService] reclassify: marked ${reviewed} row(s) older than ${MAILBOX_LOOKBACK_DAYS} days reviewed (no message left in the mailbox).`
    );
  }
  return reviewed;
}

/**
 * Whether the address is someone we know as a customer or consignor. A report in Spam never stops their mail: anyone can write
 * one that names them and quotes our address, and that is where such mail lands. Their real bounces reach us through Resend's
 * own list (resendSuppressionSync.ts). Addresses we only wrote to first are still blocked by a report in Spam.
 */
async function isCustomer(address: string): Promise<boolean> {
  const same = { equals: address, mode: 'insensitive' as const };
  const select = { id: true } as const;
  const found = await Promise.all([
    prisma.user.findFirst({ where: { email: same }, select }),
    prisma.purchase.findFirst({ where: { buyerEmail: same }, select }),
    prisma.holdInvoice.findFirst({ where: { guestEmail: same }, select }),
    prisma.bulkLotHold.findFirst({ where: { customerEmail: same }, select }),
    prisma.saleSubscriber.findFirst({ where: { email: same }, select }),
    prisma.consignor.findFirst({ where: { email: same }, select }),
  ]);
  return found.some(Boolean);
}

export const bounceSuppressService = {
  /**
   * Everything that says a mail of ours was not delivered: the reports in the mailbox, then Resend's own list, which also covers
   * what was sent by hand through its SMTP server. One failing never stops the other. Safe to call repeatedly.
   */
  async processBounces(): Promise<ProcessResult> {
    const result = await bounceSuppressService.processMailboxBounces();
    const resend = await syncResendSuppressions();
    result.suppressed += resend.added;
    if (resend.problem) {
      result.errors.push(`Resend: ${resend.problem}`);
      console.error('[bounceSuppressService] Resend suppression list not read in full:', resend.problem);
    }
    console.log(`[bounceSuppressService] Resend suppression list: read=${resend.read} added=${resend.added}`);
    return result;
  },

  /** The mailbox half of processBounces(). */
  async processMailboxBounces(): Promise<ProcessResult> {
    const result: ProcessResult = { processed: 0, suppressed: 0, errors: [] };

    let session: BounceMailboxSession;
    try {
      session = await openBounceMailboxSession();
    } catch (err: any) {
      result.errors.push(`Bounce mailbox auth failed: ${err.message}`);
      console.error('[bounceSuppressService] Bounce mailbox auth error:', err.message);
      return result;
    }

    console.log(`[bounceSuppressService] Polling bounce mailbox (expected: ${EXPECTED_BOUNCE_MAILBOX}).`);

    // Search for bounce/failure notifications not yet processed (not in Trash).
    // IMPORTANT: bounce DSNs for outreach land at find@outreach.finda.sale — the
    // refresh token (GMAIL_MAILBOX_REFRESH_TOKEN) MUST authenticate that mailbox,
    // otherwise this list returns 0 every run. The query also matches on subject
    // so DSNs from senders that aren't literally mailer-daemon/postmaster (some
    // providers vary the From) are still caught.
    let messageIds: string[] = [];
    try {
      messageIds = await session.listMessageIds(
        // in:anywhere (not -in:trash) -- CORRECTION 2026-08-17: without in:anywhere, Gmail's
        // default q search scope silently excludes Spam (and Trash). Confirmed live this
        // session: real bounce/DSN traffic (hold notifications, an NDR, a postmaster notice)
        // was landing in Spam and this query was structurally blind to it -- 58+ days with
        // zero new BOUNCED suppressions despite confirmed real bounces. reclassifyBounces()
        // below already used in:anywhere and found 168 backlogged messages the instant a
        // working mailbox token was wired up; this live/ongoing poller must match or it goes
        // blind to spam-folder bounces again the moment the one-time backfill is done.
        '(from:mailer-daemon OR from:postmaster OR subject:(delivery status OR undeliverable OR "mail delivery" OR "failure notice" OR "returned mail" OR "delivery has failed")) in:anywhere'
      );
    } catch (err: any) {
      result.errors.push(`Gmail list failed: ${err.message}`);
      console.error('[bounceSuppressService] Gmail list error:', err.message);
      await session.dispose();
      return result;
    }

    if (messageIds.length === 0) {
      console.log('[bounceSuppressService] No bounce messages found.');
      await session.dispose();
      return result;
    }

    console.log(`[bounceSuppressService] Found ${messageIds.length} bounce message(s) to process.`);

    for (const msgId of messageIds) {
      try {
        result.processed++;

        // Fetch full message (IMAP or OAuth, depending on BOUNCE_POLL_METHOD)
        const message = await session.getMessage(msgId);
        const { headers, bodyText } = message;

        // The search goes by subject too, so it also finds people's mail, and the mailbox gets reports about its owner's own
        // mail. Neither is ours to act on or to throw away. In Spam, a report must also return a mail of ours: anyone can
        // send a made-up one there, and a hard bounce stops a customer's receipts.
        const ours = isAboutOurMail(message) && (!message.inSpam || quotesOurMail(message));
        if (!isDeliveryReport(message) || !ours) {
          console.log(`[bounceSuppressService] Message ${msgId} is not a delivery report about our mail, left where it is.`);
          continue;
        }

        // SEND-LIMIT NOTICE GUARD (incident 2026-06-21): Google's daily-send-limit
        // notices ("You have reached a limit for sending mail. Your message was not
        // sent.") land in the sender mailbox and carry NO bounced recipient. They are
        // a throttle signal, NOT a recipient delivery failure — must never create a
        // suppression. The last-resort body email scan could otherwise latch onto a
        // stray address and wrongly suppress it. Skip suppression (still trash + log).
        const subjectHeader = headers.find(h => h.name?.toLowerCase() === 'subject');
        const sendLimitHaystack = `${subjectHeader?.value ?? ''}\n${bodyText}`;
        if (/reached a limit for sending|sending limit|message was not sent because you have reached/i.test(sendLimitHaystack)) {
          console.log(`[bounceSuppressService] Send-limit notice (no recipient bounce) for message ${msgId} — not suppressing.`);
          try {
            await session.trashMessage(msgId);
          } catch (trashErr: any) {
            console.warn(`[bounceSuppressService] Could not trash send-limit notice ${msgId} — continuing:`, trashErr.message);
          }
          continue;
        }

        const recipients = failedRecipientsOf(message);
        if (recipients.length === 0) {
          console.warn(`[bounceSuppressService] Could not extract address from message ${msgId} — skipping suppression but will trash.`);
        }
        let keep = false; // a report in Spam about a customer stays there, for someone to look at
        for (const recipient of recipients) {
          const bouncedAddress = recipient.address;
          if (message.inSpam && (await isCustomer(bouncedAddress))) {
            console.warn(`[bounceSuppressService] A report in Spam (message ${msgId}) names a customer, ${bouncedAddress}: not blocked.`);
            keep = true;
            continue;
          }
          // Classify the bounce so suppression is proportional to the real cause.
          const { category, statusCode, diagnostic } = classifyRecipient(message, recipient);
          const diagnosticCode = diagnostic ? diagnostic.slice(0, 500) : null;

          if (category === 'TRANSIENT') {
            // Recoverable soft failure — do NOT suppress. Just trash + log.
            console.log(`[bounceSuppressService] TRANSIENT bounce for ${bouncedAddress} (${statusCode ?? 'no-code'}) — not suppressing.`);
          } else {
            const now = new Date();

            // Category-driven suppression fields.
            let bounceHard = false;
            let retryAfter: Date | null = null;
            let complaintEmail: Date | null = null;

            if (category === 'DEAD_MAILBOX' || category === 'NO_MX') {
              bounceHard = true;
              retryAfter = null;
            } else if (category === 'POLICY_BLOCK') {
              const cooldownDays = Number(process.env.POLICY_BLOCK_COOLDOWN_DAYS || 7);
              retryAfter = new Date(Date.now() + cooldownDays * 86400000);
            } else if (category === 'UNKNOWN') {
              retryAfter = new Date(Date.now() + 3 * 86400000);
            } else if (category === 'COMPLAINT') {
              complaintEmail = now;
            }

            const fields = {
              bounceHard,
              retryAfter,
              ...(complaintEmail ? { complaintEmail } : {}),
              bounceCategory: category,
              bounceStatusCode: statusCode,
              diagnosticCode,
              classifiedAt: now,
              suppressionReason: category,
              suppressedAt: now,
            };

            await prisma.emailSuppression.upsert({
              where: { emailAddress: bouncedAddress },
              update: fields,
              create: { emailAddress: bouncedAddress, ...fields },
            });
            result.suppressed++;
            console.log(`[bounceSuppressService] Suppressed: ${bouncedAddress} category=${category} code=${statusCode ?? 'none'}`);
          }
        }

        if (keep) continue;

        // Move message to Trash regardless — keeps inbox clean.
        // Isolated try/catch: trash requires gmail.modify scope. If the token is
        // read-only this throws, but it must NEVER block the suppression upsert
        // above — log and continue.
        try {
          await session.trashMessage(msgId);
        } catch (trashErr: any) {
          console.warn(`[bounceSuppressService] Could not trash ${msgId} (likely missing gmail.modify scope) — continuing:`, trashErr.message);
        }

      } catch (err: any) {
        const errMsg = `Message ${msgId}: ${err.message}`;
        result.errors.push(errMsg);
        console.error(`[bounceSuppressService] Error processing ${msgId}:`, err.message);
      }
    }

    console.log(
      `[bounceSuppressService] Done. processed=${result.processed} suppressed=${result.suppressed} errors=${result.errors.length}`
    );
    await session.dispose();
    return result;
  },

  /**
   * Backfill: re-classify historical bounce DSNs (including those already moved
   * to Trash — Gmail retains trash ~30 days) and repair existing EmailSuppression
   * rows that were blanket hard-suppressed with the old `bounceHard: true` logic.
   *
   * - Recovers POLICY_BLOCK rows: bounceHard=false, retryAfter=now+cooldown.
   * - Keeps DEAD_MAILBOX / NO_MX rows hard-suppressed.
   * - Only UPDATES existing rows (updateMany) — never creates new rows, so a DSN
   *   for an address with no suppression row is a harmless no-op.
   * - Does NOT trash any messages.
   * - Marks rows older than the mailbox lookback, with no message left, as reviewed.
   */
  async reclassifyBounces(): Promise<ProcessResult> {
    const result: ProcessResult = { processed: 0, suppressed: 0, errors: [] };

    let session: BounceMailboxSession;
    try {
      session = await openBounceMailboxSession();
    } catch (err: any) {
      result.errors.push(`Bounce mailbox auth failed: ${err.message}`);
      console.error('[bounceSuppressService] reclassify bounce mailbox auth error:', err.message);
      return result;
    }

    let messageIds: string[] = [];
    try {
      messageIds = await session.listMessageIds(
        '(from:mailer-daemon OR from:postmaster OR subject:(delivery status OR undeliverable OR "mail delivery" OR "failure notice" OR "returned mail")) in:anywhere',
        { includeTrash: true } // the ones already handled are there
      );
    } catch (err: any) {
      result.errors.push(`Gmail list failed: ${err.message}`);
      console.error('[bounceSuppressService] reclassify Gmail list error:', err.message);
      await session.dispose();
      return result;
    }

    if (messageIds.length === 0) {
      console.log('[bounceSuppressService] reclassify: no bounce messages found.');
      await session.dispose();
      await markRowsWithoutMessageReviewed();
      return result;
    }

    console.log(`[bounceSuppressService] reclassify: found ${messageIds.length} message(s) to re-classify.`);

    // Newest first: the latest report decides, and a classified row is not touched again.
    for (const msgId of [...messageIds].reverse()) {
      try {
        result.processed++;

        const message = await session.getMessage(msgId);
        if (!isDeliveryReport(message) || (message.inSpam && !quotesOurMail(message))) continue;
        for (const recipient of failedRecipientsOf(message)) {
          const bouncedAddress = recipient.address;
          if (message.inSpam && (await isCustomer(bouncedAddress))) continue;
          const { category, statusCode, diagnostic } = classifyRecipient(message, recipient);
          const diagnosticCode = diagnostic ? diagnostic.slice(0, 500) : null;
          const now = new Date();

          const data: Record<string, unknown> = {
            bounceCategory: category,
            bounceStatusCode: statusCode,
            diagnosticCode,
            classifiedAt: now,
          };

          if (category === 'POLICY_BLOCK') {
            // Recover the row: lift the permanent hard suppression, apply a cooldown.
            const cooldownDays = Number(process.env.POLICY_BLOCK_COOLDOWN_DAYS || 7);
            data.bounceHard = false;
            data.retryAfter = new Date(Date.now() + cooldownDays * 86400000);
          } else if (category === 'DEAD_MAILBOX' || category === 'NO_MX') {
            // Confirmed permanent — keep hard-suppressed.
            data.bounceHard = true;
          }
          // TRANSIENT / COMPLAINT / UNKNOWN: only record the classification metadata,
          // leave the existing bounceHard/retryAfter state untouched in the backfill.

          // updateMany so a missing row is a no-op (never creates new rows). Only rows nobody classified yet: Trash holds a month
          // of handled reports, and this runs at every start, so it must not restart a cooldown or lift a later hard block.
          const updated = await prisma.emailSuppression.updateMany({
            where: { emailAddress: bouncedAddress, classifiedAt: null },
            data,
          });
          if (updated.count > 0) {
            result.suppressed += updated.count;
            console.log(`[bounceSuppressService] reclassify: ${bouncedAddress} -> ${category} (rows=${updated.count})`);
          }
        }
      } catch (err: any) {
        const errMsg = `Message ${msgId}: ${err.message}`;
        result.errors.push(errMsg);
        console.error(`[bounceSuppressService] reclassify error processing ${msgId}:`, err.message);
      }
    }

    console.log(
      `[bounceSuppressService] reclassify done. processed=${result.processed} updated=${result.suppressed} errors=${result.errors.length}`
    );
    await session.dispose();
    // Only when every message was read: an unread or uncounted one could belong to one of these rows.
    if (result.errors.length === 0 && messageIds.length < MAX_MESSAGES_PER_RUN) await markRowsWithoutMessageReviewed();
    return result;
  },
};
