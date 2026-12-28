/**
 * Consignor portal Square payouts (2026-10-06). PUBLIC endpoints authorized only by the portal
 * capability token in the URL (Consignor.portalToken), mounted next to the existing portal routes
 * in routes/consignors.ts, all behind consignorPortalSquareLimiter. No FindA.Sale account needed.
 *
 *   GET  /api/consignors/portal/:token/square            cached status
 *   POST /api/consignors/portal/:token/square/start      returns { onboardingUrl }; body { change: true } to use a different account
 *   POST /api/consignors/portal/:token/square/callback   body { code, state }
 *   POST /api/consignors/portal/:token/square/refresh    re-check activation with Square
 *   POST /api/consignors/portal/:token/square/disconnect revoke + clear Square, organizer told, records kept (idempotent)
 *   POST /api/consignors/portal/:token/square/resend-confirmation  mails the link for a waiting account to the address on file again
 *   POST /api/consignors/payout-account/confirm          body { code } from the mailed link (no portal token)
 *   POST /api/consignors/portal/:token/data-removal-request  emails the organizer only; deletes nothing; 202
 *
 * Responses never include a merchant id, token, user id or any other consignor's data. Errors are
 * { error, code } from PortalSquareError (consignorSquareConnectService.ts).
 */
import { Request, Response } from 'express';
import {
  PortalSquareError,
  completePortalSquareConnection,
  disconnectPortalSquare as disconnectPortalSquareService,
  getPortalSquareStatus,
  refreshPortalSquareStatus,
  requestPortalDataRemoval,
  resendPortalPayoutConfirmation,
  startPortalSquareConnection,
} from '../services/consignorSquareConnectService';
import { PayoutAccountError, confirmPayoutAccountWithCode } from '../services/consignorPayoutAccountService';

function sendError(res: Response, err: unknown, label: string) {
  if (err instanceof PortalSquareError || err instanceof PayoutAccountError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error(`[${label}] Error:`, (err as any)?.message || err);
  return res.status(500).json({ error: 'Something went wrong. Please try again.', code: 'ERROR' });
}

export const getPortalSquare = async (req: Request, res: Response) => {
  try {
    return res.status(200).json(await getPortalSquareStatus(req.params.token));
  } catch (err) {
    return sendError(res, err, 'getPortalSquare');
  }
};

export const startPortalSquare = async (req: Request, res: Response) => {
  try {
    return res.status(200).json(await startPortalSquareConnection(req.params.token, { change: req.body?.change === true }));
  } catch (err) {
    return sendError(res, err, 'startPortalSquare');
  }
};

export const completePortalSquare = async (req: Request, res: Response) => {
  try {
    // Only code and state are read from the body; nothing else is ever written from it.
    const body = req.body || {};
    return res.status(200).json(
      await completePortalSquareConnection({ portalToken: req.params.token, code: body.code, state: body.state })
    );
  } catch (err) {
    return sendError(res, err, 'completePortalSquare');
  }
};

export const refreshPortalSquare = async (req: Request, res: Response) => {
  try {
    return res.status(200).json(await refreshPortalSquareStatus(req.params.token));
  } catch (err) {
    return sendError(res, err, 'refreshPortalSquare');
  }
};

export const disconnectPortalSquare = async (req: Request, res: Response) => {
  try {
    // The portal token in the URL is the only input; nothing is read from the body.
    return res.status(200).json(await disconnectPortalSquareService(req.params.token));
  } catch (err) {
    return sendError(res, err, 'disconnectPortalSquare');
  }
};

export const resendPortalSquareConfirmation = async (req: Request, res: Response) => {
  try {
    return res.status(200).json(await resendPortalPayoutConfirmation(req.params.token));
  } catch (err) {
    return sendError(res, err, 'resendPortalSquareConfirmation');
  }
};

/** The button on /consignor/confirm-payout-account. A POST on purpose: opening the mailed link changes nothing. */
export const confirmPayoutAccount = async (req: Request, res: Response) => {
  try {
    return res.status(200).json(await confirmPayoutAccountWithCode(req.body?.code));
  } catch (err) {
    return sendError(res, err, 'confirmPayoutAccount');
  }
};

export const requestPortalDataRemovalHandler = async (req: Request, res: Response) => {
  try {
    await requestPortalDataRemoval(req.params.token);
    return res.status(202).json({ requested: true });
  } catch (err) {
    return sendError(res, err, 'requestPortalDataRemoval');
  }
};
