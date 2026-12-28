/**
 * Keeps link tokens out of logs and error reports. Some public pages carry their access token as a path segment
 * (consignor portal, consignor intake form, vendor booth, invites), so a logged path or URL would hold a working link.
 * Works on a bare path, a full URL, or any text that contains one.
 */
const TOKEN_SEGMENTS: RegExp[] = [
  /(\/portal\/)[^/?#\s"']+/gi, // /api/consignors/portal/:token and the /consignor/portal/:token page
  /(\/consignor-intake\/)(?!(?:link|requests)(?![^/?#\s"']))[^/?#\s"']+/gi, // not the organizer's own /link and /requests routes
  /(\/consign\/)[^/?#\s"']+/gi, // the public intake page
  /(\/vendor-booth\/)(?!my-booths(?![^/?#\s"']))[^/?#\s"']+(?=\/claim|[?#\s"']|$)/gi, // :boothToken routes; :vendorBoothId/... is an id, not a token
  /(\/invite\/(?:validate|accept)\/)[^/?#\s"']+/gi,
  /(\/claim\/verify\/)[^/?#\s"']+/gi,
];

export function redactPath(value: string): string {
  return TOKEN_SEGMENTS.reduce((out, re) => out.replace(re, '$1:token'), value);
}

/** Redacts every string value of a flat record (headers, span data) in place. */
function redactValues(record: unknown): void {
  if (!record || typeof record !== 'object') return;
  const r = record as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    const v = r[key];
    if (typeof v === 'string') r[key] = redactPath(v);
  }
}

/** Sentry beforeSend / beforeSendTransaction: redacts the places an event carries a URL. Never throws, never drops the event. */
export function redactSentryEvent<T>(event: T): T {
  try {
    const e = event as any;
    if (typeof e.transaction === 'string') e.transaction = redactPath(e.transaction);
    if (typeof e.message === 'string') e.message = redactPath(e.message);
    if (e.request) {
      redactValues(e.request);
      redactValues(e.request.headers);
    }
    redactValues(e.contexts?.trace?.data);
    for (const span of e.spans ?? []) {
      if (typeof span.description === 'string') span.description = redactPath(span.description);
      redactValues(span.data);
    }
    for (const crumb of e.breadcrumbs ?? []) {
      if (typeof crumb.message === 'string') crumb.message = redactPath(crumb.message);
      redactValues(crumb.data);
    }
  } catch {
    // reporting must never break because an event has an unexpected shape
  }
  return event;
}
