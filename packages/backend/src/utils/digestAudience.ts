/** Who and what the weekend digest leaves out. */

/** Our own QA and placeholder addresses: a "+qa..." tag, or a reserved domain that can never receive mail. */
export function isInternalTestAddress(email: string): boolean {
  const [local = '', domain = ''] = email.trim().toLowerCase().split('@');
  return /\+qa/.test(local) || /(^|\.)(example\.(com|net|org)|test|invalid|example|localhost)$/.test(domain);
}

const norm = (value: unknown) => String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * One card per sale. The same sale can be listed several times (different sources or end dates), so rows with
 * the same title, city and state count as one; the first (soonest, as queried) is kept.
 */
export function dedupeDigestSales<T extends { title?: string | null; city?: string | null; state?: string | null }>(sales: T[]): T[] {
  const seen = new Set<string>();
  return sales.filter((sale) => {
    const title = norm(sale.title);
    if (!title) return true;
    const key = `${title}|${norm(sale.city)}|${norm(sale.state)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
