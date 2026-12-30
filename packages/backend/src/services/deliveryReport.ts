/**
 * Reads a delivery failure report ("undeliverable" mail, RFC 3464): is it one, who did not get the mail, and why (2026-12-30).
 * Pure: services/bounceSuppressService.ts does the mailbox and the database.
 */
export type MailHeaders = Array<{ name?: string | null; value?: string | null }>;

export interface MailboxMessage {
  headers: MailHeaders;
  bodyText: string;
  /** The machine-readable part of a report (message/delivery-status), when the message has one. */
  deliveryStatus?: string;
  /** The original mail a report returns, or its headers. */
  returnedMail?: string;
}

export interface FailedRecipient {
  address: string;
  /** What the report says of this recipient. "delayed" means still trying. Null when it only says so in prose. */
  action: string | null;
  statusCode: string | null;
  diagnostic: string | null;
}

const EMAIL = /[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+/;
const OWN_DOMAIN = /@(?:[\w-]+\.)*finda\.sale\b/i;

const header = (headers: MailHeaders, name: string): string =>
  headers.filter((h) => h.name?.toLowerCase() === name).map((h) => h.value ?? '').join(', ');

/**
 * A report from a mail server, not a person's mail with a subject like "Mail delivery question". The mailbox search also goes by
 * subject, and someone writing to support that way would otherwise be blocked from our mail and have the message thrown away.
 */
export function isDeliveryReport(m: MailboxMessage): boolean {
  if (m.deliveryStatus) return true;
  if (/report-type="?delivery-status/i.test(header(m.headers, 'content-type'))) return true;
  if (header(m.headers, 'x-failed-recipients')) return true;
  return /mailer-daemon|postmaster|mail delivery (?:sub)?system|microsoftexchange/i.test(header(m.headers, 'from'));
}

/**
 * Whether the report is about mail we sent. The mailbox is a personal one that finda.sale addresses forward to, so it also gets
 * reports about its owner's own mail, which stay where they are.
 */
export function isAboutOurMail(m: MailboxMessage): boolean {
  const reached = ['to', 'delivered-to', 'x-forwarded-to', 'x-original-to'].map((n) => header(m.headers, n)).join(' ');
  return OWN_DOMAIN.test(reached) || quotesOurMail(m);
}

/** Whether the report returns a mail of ours. Asked of reports in Spam, where a made-up one could block a customer. */
export function quotesOurMail(m: MailboxMessage): boolean {
  return OWN_DOMAIN.test(`${m.bodyText}\n${m.returnedMail ?? ''}\n${m.deliveryStatus ?? ''}`);
}

/** The recipients named in the machine-readable part. The address we wrote to wins over the one it was forwarded to. */
export function recipientsInReport(deliveryStatus: string): FailedRecipient[] {
  const found: FailedRecipient[] = [];
  const unfolded = deliveryStatus.replace(/\r\n/g, '\n').replace(/\n[ \t]+/g, ' ');
  for (const block of unfolded.split(/\n\s*\n/)) {
    const field = (name: string) => block.match(new RegExp(`^${name}:[ \\t]*(.+)$`, 'im'))?.[1].trim() ?? null;
    const final = field('Final-Recipient');
    if (!final) continue;
    const address = field('Original-Recipient')?.match(EMAIL)?.[0] ?? final.match(EMAIL)?.[0];
    if (!address) continue;
    found.push({
      address: address.toLowerCase(),
      action: field('Action')?.toLowerCase() ?? null,
      statusCode: field('Status')?.match(/\b[245]\.\d{1,3}\.\d{1,3}\b/)?.[0] ?? null,
      diagnostic: field('Diagnostic-Code'),
    });
  }
  return found;
}

/** Our own addresses and the mailbox's: they can be named in a report, but never as someone to stop writing to. */
export function isOwnAddress(address: string, mailbox: string | undefined): boolean {
  return OWN_DOMAIN.test(address) || address === (mailbox ?? '').trim().toLowerCase();
}
