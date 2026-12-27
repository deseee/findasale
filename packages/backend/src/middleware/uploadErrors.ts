/**
 * uploadErrors.ts: a file upload that can't be read is the sender's problem to fix, so it answers 400 (413 when a file is
 * too large) with a plain message, and is not reported as a server error.
 *
 * Mounted in index.ts after every route and before the Sentry and global error handlers. Routes with a friendlier
 * message of their own (middleware/aiUploadGate.ts, the card tools, the price book) answer before this is reached.
 */
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';

/** Limits on the text fields of a form, for every multer instance that has no tighter ones of its own. */
export const UPLOAD_FIELD_LIMITS = { fields: 100, fieldNestingDepth: 3, fieldArrayIndexLimit: 100 };

/** Refused by a multer fileFilter: the file is of a kind the route doesn't take. */
export class UploadTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadTypeError';
  }
}

// What multer and its parser (busboy) say about a body that is cut short, not valid multipart, or abandoned.
const UNREADABLE_UPLOAD =
  /^(Unexpected end of (form|file)|Malformed (part header|content type)|Multipart: Boundary not found|Unsupported content type|Missing Content-Type|Request (aborted|closed))/i;

/** The answer for an upload error, or null when the error is something else. */
export function uploadErrorResponse(err: unknown, req: Request): { status: number; message: string } | null {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') return { status: 413, message: 'This file is too large.' };
    return { status: 400, message: err.message || 'This upload could not be read.' };
  }
  if (err instanceof UploadTypeError) return { status: 400, message: err.message };
  const isMultipart = /^multipart\//i.test(String(req.headers['content-type'] ?? ''));
  if (isMultipart && err instanceof Error && UNREADABLE_UPLOAD.test(err.message)) {
    return { status: 400, message: 'This upload could not be read. Please try again.' };
  }
  return null;
}

export function uploadErrorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  const answer = uploadErrorResponse(err, req);
  if (!answer) {
    next(err);
    return;
  }
  if (!res.headersSent) res.status(answer.status).json({ message: answer.message });
}
