import dotenv from 'dotenv';
import path from 'path';

// Load env before anything else — modules imported after this will have process.env populated
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import * as Sentry from '@sentry/node';
import { redactSentryEvent } from './utils/redactPath';

// Must be imported as the very first module in index.ts.
// Initializes Sentry before any other code runs so all errors are captured.
// Gracefully disabled if SENTRY_DSN is not set (local dev without monitoring).
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV || 'development',
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 0,
  enabled: !!process.env.SENTRY_DSN,
  // 2026-11-08 span budget: Express middleware/router/handler spans were ~80% of all spans (28M+ middleware spans
  // in 14 days) and carry no signal beyond the http.server span. Log-ingest endpoints are traced for nothing.
  ignoreSpans: [{ op: 'middleware.express' }, { op: 'router.express' }, { op: 'request_handler.express' }],
  ignoreTransactions: ['POST /api/crawler-log', 'POST /api/internal/isr-log'],
  beforeSend(event, hint) {
    // Drop MulterError: Unexpected field — this is a handled 400 (stale client sending wrong
    // field name to POST /upload/rapidfire). Sentry v8 OTEL instrumentation captures it at
    // the HTTP layer before Express's inline multer error guard can suppress it. The route
    // already returns a clean 400 JSON response; this event is noise, not a bug.
    const err = hint?.originalException;
    if (
      err &&
      typeof err === 'object' &&
      (err as any).name === 'MulterError' &&
      (err as any).code === 'LIMIT_UNEXPECTED_FILE'
    ) {
      return null;
    }
    return redactSentryEvent(event);
  },
  beforeSendTransaction: (event) => redactSentryEvent(event),
});