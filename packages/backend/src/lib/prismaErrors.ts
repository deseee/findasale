/** True when a query failed because its table or column does not exist yet: the code is live before its migration. */
export const isMissingTableError = (err: any): boolean =>
  err?.code === 'P2021' || err?.code === 'P2022' || /relation ".*" does not exist|table .* does not exist/i.test(String(err?.message || ''));

/**
 * True when a query or transaction gave up waiting: no free connection (P2024), or a transaction that could not start or
 * finish in time (P2028), as when many requests queue for one lock. Nothing was written, so the caller can simply try again.
 */
export const isBusyDatabaseError = (err: any): boolean => err?.code === 'P2024' || err?.code === 'P2028';
