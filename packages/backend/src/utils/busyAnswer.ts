import type { Response } from 'express';
import { isBusyDatabaseError } from '../lib/prismaErrors';

/**
 * Answers 503 with Retry-After when a request only failed because it waited too long for its turn (lib/prismaErrors), and
 * says whether it did. Nothing was written then, so the same request may be sent again. `what` completes "We could not ...".
 */
export function answeredBusy(error: unknown, res: Response, what: string): boolean {
  if (!isBusyDatabaseError(error)) return false;
  res.set('Retry-After', '5');
  res.status(503).json({ message: `We are busy right now and could not ${what}. Please try again in a few seconds.`, code: 'BUSY' });
  return true;
}
