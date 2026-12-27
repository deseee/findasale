/**
 * webCors (2026-12-27): which websites' pages may call this API from a browser.
 *
 * A page on any other site gets a plain 403. It used to be passed to the error handler, which answered 500 and filed a
 * Sentry error for something that is not a fault. Requests with no Origin (servers, webhooks, apps) are unaffected.
 */
import cors from 'cors';
import type { NextFunction, Request, Response } from 'express';
import { isAllowedWebOrigin } from './requireSameSiteOrigin';

const allow = cors({ origin: true, credentials: true });

export function webCors(allowedOrigins: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    if (origin && !isAllowedWebOrigin(origin, allowedOrigins)) {
      res.vary('Origin');
      res.status(403).json({ message: 'Request origin not allowed.', code: 'ORIGIN_NOT_ALLOWED' });
      return;
    }
    allow(req, res, next);
  };
}
