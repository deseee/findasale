/** True when a query failed because its table or column does not exist yet: the code is live before its migration. */
export const isMissingTableError = (err: any): boolean =>
  err?.code === 'P2021' || err?.code === 'P2022' || /relation ".*" does not exist|table .* does not exist/i.test(String(err?.message || ''));
