/**
 * Asking a consignor to accept changed terms, and recording that they did (2026-12-28). See consignorTermsService.ts for
 * what the terms are and which ones an item is paid at.
 */
import { prisma } from '../lib/prisma';
import { renderConsignorAgreementForConsignor } from './consignorAgreementService';
import { sendConsignorTermsChanged } from './consignorEmailService';
import {
  TERMS_SELECT,
  figuresOfTermsRow,
  keepTermsOnItems,
  loadTermsViews,
  lockConsignor,
  offeredFigures,
  termsKey,
  termsRowData,
} from './consignorTermsService';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type AskOutcome = { sent: boolean; reason?: string };

/**
 * Mails the consignor that the terms on offer changed, once per change (termsAskedAt is claimed before the send).
 * Never throws. The portal asks as well, so a mail that does not arrive only delays the answer.
 */
export async function askConsignorToAcceptTerms(consignorId: string): Promise<AskOutcome> {
  try {
    const c: any = await prisma.consignor.findUnique({
      where: { id: consignorId },
      select: { ...TERMS_SELECT, name: true, email: true, portalToken: true, termsAskedAt: true, workspace: { select: { name: true } } },
    });
    if (!c) return { sent: false, reason: 'ERROR' };
    const view = (await loadTermsViews(prisma, [c])).get(consignorId);
    // Set back to what they already accepted: nothing to ask.
    if (!view || !view.waiting) return { sent: false, reason: 'NOT_NEEDED' };
    if (!c.email) return { sent: false, reason: 'NO_EMAIL' };

    const at = new Date();
    const claimed = await prisma.consignor.updateMany({ where: { id: consignorId, termsAskedAt: null }, data: { termsAskedAt: at } });
    if (claimed.count === 0) return { sent: false, reason: 'ALREADY_ASKED' };
    const result = await sendConsignorTermsChanged({
      consignorName: c.name,
      consignorEmail: c.email,
      organizerName: c.workspace?.name || 'Your organizer',
      portalToken: c.portalToken,
      offered: view.offered,
      current: view.offered === view.current ? null : view.current,
    });
    if (!result.sent) {
      await prisma.consignor.updateMany({ where: { id: consignorId, termsAskedAt: at }, data: { termsAskedAt: null } });
    }
    return result;
  } catch (err: any) {
    console.error('[consignor-terms] asking failed:', err?.message || err);
    return { sent: false, reason: 'ERROR' };
  }
}

export class TermsChangedError extends Error {}

/**
 * Records that the consignor accepted the agreement as it stands: the text, the version, the terms and the time. From
 * then on new items come in under these terms; items already here keep theirs. `seenKey` is the acceptKey that came
 * with the text the consignor read. When the terms or the text changed since, nothing is recorded (TermsChangedError).
 */
export async function acceptOfferedTerms(consignorId: string, seenKey: string | null) {
  const agreement = await renderConsignorAgreementForConsignor(consignorId);
  if (!agreement) return null;
  return (prisma as Db).$transaction(async (tx: Db) => {
    await lockConsignor(tx, consignorId);
    const c = await tx.consignor.findUnique({ where: { id: consignorId }, select: { ...TERMS_SELECT, agreementAcceptedVersion: true } });
    if (!c) return null;
    const offered = await offeredFigures(tx, c);
    const key = termsKey(offered);
    // Without a key (a page from before it was sent) only a first acceptance goes through.
    const seen = seenKey ?? (c.agreementAcceptedAt ? null : agreement.acceptKey);
    if (key !== agreement.termsKey || seen !== agreement.acceptKey) throw new TermsChangedError('The terms changed');

    const current = c.currentTermsId ? await tx.consignorTerms.findUnique({ where: { id: c.currentTermsId } }) : null;
    if (
      current?.acceptedAt &&
      c.agreementAcceptedVersion === agreement.version &&
      current.agreementText === agreement.renderedMarkdown &&
      termsKey(figuresOfTermsRow(current)) === key
    ) {
      return { agreementAcceptedAt: c.agreementAcceptedAt, agreementAcceptedVersion: c.agreementAcceptedVersion }; // pressed twice
    }

    await keepTermsOnItems(tx, consignorId);
    const acceptedAt = new Date();
    const row = await tx.consignorTerms.create({
      data: {
        ...termsRowData(consignorId, offered),
        agreementVersion: agreement.version,
        agreementText: agreement.renderedMarkdown,
        acceptedAt,
      },
      select: { id: true },
    });
    return tx.consignor.update({
      where: { id: consignorId },
      data: { agreementAcceptedAt: acceptedAt, agreementAcceptedVersion: agreement.version, currentTermsId: row.id },
      select: { agreementAcceptedAt: true, agreementAcceptedVersion: true },
    });
  });
}
