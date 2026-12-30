/**
 * Consignor Square disconnect helpers (2026-10-06). Shared by the portal self-serve disconnect
 * (consignorSquareConnectService.disconnectPortalSquare) and the organizer-side archive purge
 * (consignorController.setConsignorArchived), so both clear exactly the same columns and revoke the
 * same way. Ledger, payout and sales records are never touched here.
 *
 * Revoke rule: Square's POST /oauth2/revoke revokes EVERY OAuth token the merchant has granted this
 * application, whichever token is named (Square docs, RevokeToken). One Square merchant can
 * legitimately be connected on several rows (same person consigning for several organizers, or also
 * an organizer / booth operator; see consignorSquareConnectService header). So the revoke is skipped
 * whenever any OTHER row still holds a token for the same merchant, to avoid breaking those
 * connections; the stored tokens are still cleared locally. Any failure is non-fatal and logged
 * without token material.
 */
import { prisma } from '../lib/prisma';
import { decryptToken } from '../utils/tokenCrypto';
import { revokeSquareAccessToken } from './squareConnectService';
import { CONSIGNOR_SQUARE_CLEARED_FIELDS, consignorHasSquareData, type ConsignorSquareRow, type WaitingPayoutAccount } from '../utils/consignorSquareStatus';

// Re-exported so service callers have one import; the controller imports them from utils directly
// (it must not pull the Square SDK into its import graph, see utils/consignorSquareStatus.ts).
export { CONSIGNOR_SQUARE_CLEARED_FIELDS, consignorHasSquareData };
export type { ConsignorSquareRow };

export interface ConsignorSquareRevokeResult {
  revoked: boolean;
  skippedSharedMerchant: boolean;
}

/** Whether any row still holds a token for this merchant, leaving out `excludeConsignorId` when that connection is the one going. */
async function otherHoldersOfMerchant(merchantId: string, excludeConsignorId: string | null): Promise<boolean> {
  const [consignors, organizers, booths, waiting] = await Promise.all([
    prisma.consignor.count({
      where: { squareAccountId: merchantId, ...(excludeConsignorId ? { id: { not: excludeConsignorId } } : {}), squareAccessTokenEncrypted: { not: null } },
    }),
    prisma.organizer.count({ where: { squareMerchantId: merchantId, squareAccessTokenEncrypted: { not: null } } }),
    prisma.vendorBooth.count({ where: { squareAccountId: merchantId, squareAccessTokenEncrypted: { not: null } } }),
    prisma.consignorPayoutAccountChange.count({ where: { squareAccountId: merchantId, pendingKey: { not: null } } }),
  ]);
  return consignors + organizers + booths + waiting > 0;
}

/** Revokes the consignor's stored Square token at Square when safe. Never throws. */
export async function revokeConsignorSquareConnection(row: ConsignorSquareRow): Promise<ConsignorSquareRevokeResult> {
  return revokeStoredToken(row, row.id, row.id);
}

/**
 * Revokes a payout account that was waiting for confirmation and is now replaced or dropped. Call it once the waiting row
 * is gone: whoever still holds a token for that merchant then counts, this consignor's own connection included. Never throws.
 */
export async function revokeForgottenPayoutAccount(change: WaitingPayoutAccount | null | undefined): Promise<ConsignorSquareRevokeResult> {
  if (!change) return { revoked: false, skippedSharedMerchant: false };
  return revokeStoredToken(change, change.consignorId, null);
}

async function revokeStoredToken(
  row: Pick<ConsignorSquareRow, 'squareAccountId' | 'squareAccessTokenEncrypted'>,
  consignorId: string,
  excludeConsignorId: string | null
): Promise<ConsignorSquareRevokeResult> {
  try {
    if (!row.squareAccessTokenEncrypted) return { revoked: false, skippedSharedMerchant: false };
    if (row.squareAccountId) {
      let shared = true; // fail safe: if the lookup fails, do not risk revoking someone else's connection
      try {
        shared = await otherHoldersOfMerchant(row.squareAccountId, excludeConsignorId);
      } catch (err: any) {
        console.warn('[consignorSquareDisconnect] shared-merchant lookup failed; skipping Square revoke:', err?.message || err);
      }
      if (shared) {
        console.log(`[consignorSquareDisconnect] Square merchant also connected elsewhere; not revoking at Square for consignor ${consignorId}.`);
        return { revoked: false, skippedSharedMerchant: true };
      }
    }
    let accessToken: string;
    try {
      accessToken = decryptToken(row.squareAccessTokenEncrypted);
    } catch {
      console.warn(`[consignorSquareDisconnect] could not decrypt stored token for consignor ${consignorId}; not revoked at Square.`);
      return { revoked: false, skippedSharedMerchant: false };
    }
    const revoked = await revokeSquareAccessToken(accessToken);
    if (!revoked) console.warn(`[consignorSquareDisconnect] Square revoke not confirmed for consignor ${consignorId}; clearing locally anyway.`);
    return { revoked, skippedSharedMerchant: false };
  } catch (err: any) {
    console.warn('[consignorSquareDisconnect] revoke failed (non-fatal):', err?.message || err);
    return { revoked: false, skippedSharedMerchant: false };
  }
}
