/**
 * Changing the Square account a consignor is paid through (2026-12-28).
 *
 * The first account is saved straight away, and so is connecting the same account again. A DIFFERENT account after that is
 * kept aside (ConsignorPayoutAccountChange) until it is confirmed: with a single-use link mailed to the consignor's
 * address on file, or by the organizer when there is no address. Until then the consignor row keeps the confirmed
 * account, or none when that one was disconnected. Consignor.squareConfirmedAccountId outlives a disconnect, so
 * disconnecting first does not make a different account a first one.
 *
 * Every write of a consignor's Square account goes through saveConsignorSquareAccount or confirmChange below.
 */
import { createHash, randomBytes, randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { EARLIER_ADDRESS_MS, WAITING_PAYOUT_ACCOUNT_SELECT } from '../utils/consignorSquareStatus';
import { decryptToken } from '../utils/tokenCrypto';
import { fetchAndCheckSquareBankFingerprints } from './squareConnectService';
import { revokeConsignorSquareConnection, revokeForgottenPayoutAccount } from './consignorSquareDisconnectService';
import {
  sendConsignorPayoutAccountConfirmation,
  sendConsignorPayoutAccountEarlierAddressNotice,
  sendConsignorSquareConnectedNotice,
  sendOrganizerConsignorSquareConnectedNotice,
  sendOrganizerPayoutAccountWaiting,
} from './consignorEmailService';

export const CONFIRM_LINK_HOURS = 48;
const RESEND_WAIT_MS = 5 * 60 * 1000;

export interface ConsignorSquareAccountData {
  squareAccountId: string;
  squareOnboarded: boolean;
  squareAccessTokenEncrypted: string;
  squareRefreshTokenEncrypted: string | null;
  squareTokenExpiresAt: Date | null;
}

export type SaveOutcome = 'SAVED' | 'PENDING';

export type PayoutAccountErrorCode =
  | 'LINK_NOT_VALID'
  | 'NOTHING_WAITING'
  | 'CONSIGNOR_HAS_EMAIL'
  | 'NEEDS_ORGANIZER'
  | 'SENT_JUST_NOW'
  | 'NOT_SENT';

export class PayoutAccountError extends Error {
  constructor(public status: number, public code: PayoutAccountErrorCode, message: string) {
    super(message);
    this.name = 'PayoutAccountError';
  }
}

const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');

/**
 * Drop the account that waits, if any. Its authorization at Square goes with it, unless that merchant is still in use.
 */
async function dropWaitingAccount(consignorId: string): Promise<boolean> {
  const waiting = await prisma.consignorPayoutAccountChange.findUnique({ where: { pendingKey: consignorId }, select: WAITING_PAYOUT_ACCOUNT_SELECT });
  const dropped = await prisma.consignorPayoutAccountChange.deleteMany({ where: { pendingKey: consignorId } });
  if (dropped.count > 0) await revokeForgottenPayoutAccount(waiting);
  return dropped.count > 0;
}

/**
 * Save a Square account for a consignor, or keep it waiting when it differs from the confirmed one. The check and the
 * write are one conditional update, so two connections at once cannot both count as the first.
 */
export async function saveConsignorSquareAccount(
  consignorId: string,
  data: ConsignorSquareAccountData,
  source: 'PORTAL' | 'ORGANIZER'
): Promise<SaveOutcome> {
  const saved = await prisma.consignor.updateMany({
    where: {
      id: consignorId,
      OR: [
        { squareConfirmedAccountId: data.squareAccountId },
        // Connected before confirmed accounts were kept, or never connected.
        { squareConfirmedAccountId: null, squareAccountId: null },
        { squareConfirmedAccountId: null, squareAccountId: data.squareAccountId },
      ],
    },
    data: { ...data, squareConfirmedAccountId: data.squareAccountId },
  });
  if (saved.count > 0) {
    // Back on the confirmed account: a change that was still waiting is dropped.
    await dropWaitingAccount(consignorId);
    return 'SAVED';
  }
  const pending = { ...data, source, codeHash: null, codeSentAt: null, codeExpiresAt: null, requestedAt: new Date() };
  const replaced = await prisma.consignorPayoutAccountChange.findUnique({ where: { pendingKey: consignorId }, select: WAITING_PAYOUT_ACCOUNT_SELECT });
  await prisma.consignorPayoutAccountChange.upsert({
    where: { pendingKey: consignorId },
    create: { ...pending, consignorId, pendingKey: consignorId },
    // A new id: confirming names the change that was looked at, so it must not reach the account that replaced it.
    update: { ...pending, id: randomUUID() },
  });
  // Nobody can confirm the replaced one any more. The same account again is skipped: the row above holds its merchant.
  await revokeForgottenPayoutAccount(replaced);
  return 'PENDING';
}

// ── What is waiting ────────────────────────────────────────────────────────────────────────

export interface PendingPayoutAccountView {
  id: string;
  requestedAt: Date;
  /** Who confirms it: the consignor through the mailed link, or the organizer when there is no address. */
  confirmBy: 'CONSIGNOR' | 'ORGANIZER';
  /** True while a mailed link still works. */
  linkSent: boolean;
}

function pendingView(row: { id: string; requestedAt: Date; codeExpiresAt: Date | null }, email: string | null | undefined): PendingPayoutAccountView {
  return {
    id: row.id,
    requestedAt: row.requestedAt,
    confirmBy: email ? 'CONSIGNOR' : 'ORGANIZER',
    linkSent: Boolean(row.codeExpiresAt && row.codeExpiresAt.getTime() > Date.now()),
  };
}

/** Waiting changes per consignor id. Never returns account ids or tokens. */
export async function loadPendingPayoutAccounts(consignors: Array<{ id: string; email?: string | null }>): Promise<Map<string, PendingPayoutAccountView>> {
  if (consignors.length === 0) return new Map();
  const rows = await prisma.consignorPayoutAccountChange.findMany({
    where: { pendingKey: { in: consignors.map((c) => c.id) } },
    select: { id: true, consignorId: true, requestedAt: true, codeExpiresAt: true },
  });
  const emailById = new Map(consignors.map((c) => [c.id, c.email]));
  return new Map(rows.map((r) => [r.consignorId, pendingView(r, emailById.get(r.consignorId))]));
}

// ── Mail ───────────────────────────────────────────────────────────────────────────────────

const PARTY_SELECT = {
  id: true,
  name: true,
  email: true,
  squareAccountId: true,
  previousEmail: true,
  emailChangedAt: true,
  workspace: { select: { name: true, owner: { select: { user: { select: { email: true } } } } } },
} as const;

const loadParties = (consignorId: string) => prisma.consignor.findUnique({ where: { id: consignorId }, select: PARTY_SELECT });
type Parties = NonNullable<Awaited<ReturnType<typeof loadParties>>>;

const organizerNameOf = (c: Parties) => c.workspace?.name || 'Your organizer';

/** The address the organizer replaced a short time ago, if any. */
function earlierAddress(c: Parties): string | null {
  if (!c.previousEmail || !c.emailChangedAt) return null;
  if (Date.now() - c.emailChangedAt.getTime() > EARLIER_ADDRESS_MS) return null;
  return c.previousEmail.trim().toLowerCase() === (c.email ?? '').trim().toLowerCase() ? null : c.previousEmail;
}

/**
 * Mail the consignor a fresh confirmation link for the waiting change. Only the hash of the code is stored, and a new
 * link replaces the one before. Nothing is sent without an address: then the organizer confirms.
 */
async function mailConfirmationLink(c: Parties): Promise<{ sent: boolean; reason?: string }> {
  if (!c.email) return { sent: false, reason: 'NO_EMAIL' };
  const code = randomBytes(32).toString('hex');
  const now = new Date();
  const stored = await prisma.consignorPayoutAccountChange.updateMany({
    where: { pendingKey: c.id, OR: [{ codeSentAt: null }, { codeSentAt: { lt: new Date(now.getTime() - RESEND_WAIT_MS) } }] },
    data: { codeHash: hashCode(code), codeSentAt: now, codeExpiresAt: new Date(now.getTime() + CONFIRM_LINK_HOURS * 60 * 60 * 1000) },
  });
  if (stored.count === 0) return { sent: false, reason: 'SENT_JUST_NOW' };
  const siteUrl = process.env.FRONTEND_URL || 'https://finda.sale';
  const result = await sendConsignorPayoutAccountConfirmation({
    consignorName: c.name,
    consignorEmail: c.email,
    organizerName: organizerNameOf(c),
    confirmUrl: `${siteUrl}/consignor/confirm-payout-account?code=${code}`,
    hoursValid: CONFIRM_LINK_HOURS,
    earlierAccountConnected: Boolean(c.squareAccountId),
  });
  if (!result.sent) {
    await prisma.consignorPayoutAccountChange.updateMany({
      where: { pendingKey: c.id, codeHash: hashCode(code) },
      data: { codeHash: null, codeSentAt: null, codeExpiresAt: null },
    });
  }
  return result;
}

/** After saveConsignorSquareAccount returned PENDING: mail everyone who should know. Never throws. */
export async function announcePendingPayoutAccount(consignorId: string): Promise<void> {
  try {
    const c = await loadParties(consignorId);
    if (!c) return;
    await Promise.all([
      mailConfirmationLink(c),
      sendOrganizerPayoutAccountWaiting({
        organizerEmail: c.workspace?.owner?.user?.email ?? null,
        organizerName: organizerNameOf(c),
        consignorName: c.name,
        consignorId: c.id,
        organizerConfirms: !c.email,
        earlierAccountConnected: Boolean(c.squareAccountId),
      }),
      tellEarlierAddress(c, false),
    ]);
  } catch (err: any) {
    console.warn('[consignor-payout-account] announcing a waiting change failed:', err?.message || err);
  }
}

async function tellEarlierAddress(c: Parties, confirmed: boolean): Promise<void> {
  const toEmail = earlierAddress(c);
  if (toEmail) await sendConsignorPayoutAccountEarlierAddressNotice({ toEmail, consignorName: c.name, organizerName: organizerNameOf(c), confirmed });
}

/** "Send it again" from the portal or the organizer's page. The mail only ever goes to the address on file. */
export async function resendPayoutAccountConfirmation(consignorId: string): Promise<{ sent: true }> {
  const [c, waiting] = await Promise.all([
    loadParties(consignorId),
    prisma.consignorPayoutAccountChange.findUnique({ where: { pendingKey: consignorId }, select: { id: true } }),
  ]);
  if (!c || !waiting) throw new PayoutAccountError(404, 'NOTHING_WAITING', 'There is no new payout account waiting for confirmation.');
  if (!c.email) {
    throw new PayoutAccountError(409, 'NEEDS_ORGANIZER', 'There is no email address on file, so the organizer confirms this change.');
  }
  const result = await mailConfirmationLink(c);
  if (result.sent) return { sent: true };
  if (result.reason === 'SENT_JUST_NOW') {
    throw new PayoutAccountError(429, 'SENT_JUST_NOW', 'The email was sent a few minutes ago. Please give it a moment to arrive.');
  }
  throw new PayoutAccountError(503, 'NOT_SENT', 'The email could not be sent. Please check the address on file, or try again later.');
}

/** Drop a waiting change. The confirmed account stays as it is. */
export async function discardPendingPayoutAccount(consignorId: string): Promise<boolean> {
  return dropWaitingAccount(consignorId);
}

// ── Confirming ─────────────────────────────────────────────────────────────────────────────

type Claim = { where: Prisma.ConsignorPayoutAccountChangeWhereInput; confirmedBy: 'CONSIGNOR' | 'ORGANIZER'; confirmedByUserId?: string };

/**
 * Make the waiting account the confirmed one. The change is claimed with a conditional update first, so a second press,
 * a second instance or a replaced link finds nothing.
 */
async function confirmChange(changeId: string, claim: Claim): Promise<{ consignorId: string; active: boolean } | null> {
  const done = await prisma.$transaction(async (tx) => {
    const claimed = await tx.consignorPayoutAccountChange.updateMany({
      where: { pendingKey: { not: null }, ...claim.where, id: changeId },
      data: {
        pendingKey: null,
        codeHash: null,
        codeExpiresAt: null,
        confirmedAt: new Date(),
        confirmedBy: claim.confirmedBy,
        confirmedByUserId: claim.confirmedByUserId ?? null,
      },
    });
    if (claimed.count === 0) return null;
    const change = await tx.consignorPayoutAccountChange.findUnique({ where: { id: changeId } });
    if (!change) return null;
    const before = await tx.consignor.findUnique({
      where: { id: change.consignorId },
      select: { id: true, squareAccountId: true, squareAccessTokenEncrypted: true },
    });
    await tx.consignor.update({
      where: { id: change.consignorId },
      data: {
        squareAccountId: change.squareAccountId,
        squareConfirmedAccountId: change.squareAccountId,
        squareOnboarded: change.squareOnboarded,
        squareAccessTokenEncrypted: change.squareAccessTokenEncrypted,
        squareRefreshTokenEncrypted: change.squareRefreshTokenEncrypted,
        squareTokenExpiresAt: change.squareTokenExpiresAt,
        squarePortalOAuthNonce: null,
      },
    });
    // The tokens live on the consignor from here on.
    await tx.consignorPayoutAccountChange.update({
      where: { id: changeId },
      data: { squareAccessTokenEncrypted: null, squareRefreshTokenEncrypted: null, squareTokenExpiresAt: null },
    });
    return { change, before };
  });
  if (!done) return null;
  const { change, before } = done;

  // The account that was connected until now is no longer needed. Never throws.
  if (before?.squareAccountId && before.squareAccountId !== change.squareAccountId) await revokeConsignorSquareConnection(before);
  if (change.squareAccessTokenEncrypted) {
    try {
      await fetchAndCheckSquareBankFingerprints(decryptToken(change.squareAccessTokenEncrypted), change.squareAccountId);
    } catch (err: any) {
      console.warn('[consignor-payout-account] bank check after confirming failed:', err?.message || err);
    }
  }
  void announceConfirmedPayoutAccount(change.consignorId, change.squareOnboarded);
  return { consignorId: change.consignorId, active: change.squareOnboarded };
}

async function announceConfirmedPayoutAccount(consignorId: string, active: boolean): Promise<void> {
  try {
    const c = await loadParties(consignorId);
    if (!c) return;
    const organizerName = organizerNameOf(c);
    const connectedAt = new Date();
    await Promise.all([
      sendConsignorSquareConnectedNotice({ consignorName: c.name, consignorEmail: c.email, organizerName, active, connectedAt }),
      sendOrganizerConsignorSquareConnectedNotice({
        organizerEmail: c.workspace?.owner?.user?.email ?? null,
        organizerName,
        consignorName: c.name,
        active,
        connectedAt,
      }),
      tellEarlierAddress(c, true),
    ]);
  } catch (err: any) {
    console.warn('[consignor-payout-account] confirmation notices failed:', err?.message || err);
  }
}

/** The button on the page behind the mailed link. */
export async function confirmPayoutAccountWithCode(code: unknown): Promise<{ confirmed: true; active: boolean }> {
  const notValid = () =>
    new PayoutAccountError(410, 'LINK_NOT_VALID', 'This link was used already, was replaced by a newer one, or has expired. You can ask for a new one from your portal.');
  if (typeof code !== 'string' || !/^[0-9a-f]{64}$/.test(code)) throw notValid();
  const codeHash = hashCode(code);
  const change = await prisma.consignorPayoutAccountChange.findUnique({ where: { codeHash }, select: { id: true } });
  if (!change) throw notValid();
  const done = await confirmChange(change.id, { where: { codeHash, codeExpiresAt: { gt: new Date() } }, confirmedBy: 'CONSIGNOR' });
  if (!done) throw notValid();
  return { confirmed: true, active: done.active };
}

/** The organizer confirms on the consignor's page, only when there is no address to mail. `changeId` is the change they looked at. */
export async function confirmPayoutAccountAsOrganizer(p: { consignorId: string; changeId: unknown; userId: string }): Promise<{ confirmed: true; active: boolean }> {
  const consignor = await prisma.consignor.findUnique({ where: { id: p.consignorId }, select: { email: true } });
  if (consignor?.email) {
    throw new PayoutAccountError(409, 'CONSIGNOR_HAS_EMAIL', 'This consignor has an email address, so they confirm the new account themselves with the link we mailed them.');
  }
  const done =
    typeof p.changeId === 'string' && p.changeId
      ? await confirmChange(p.changeId, { where: { pendingKey: p.consignorId }, confirmedBy: 'ORGANIZER', confirmedByUserId: p.userId })
      : null;
  if (!done) throw new PayoutAccountError(404, 'NOTHING_WAITING', 'That change is no longer waiting. Reload the page to see where it stands.');
  return { confirmed: true, active: done.active };
}
