/** 'Left-Handed' / 'Right-Handed' when the title says so (LH, RH, left hand...), else null. Never guesses when it says both. */
export function handednessFromTitle(title: string | null | undefined): 'Left-Handed' | 'Right-Handed' | null {
  const t = title || '';
  const left = /\b(LH|left[- ]hand(ed)?|lefty)\b/i.test(t);
  const right = /\b(RH|right[- ]hand(ed)?)\b/i.test(t);
  if (left === right) return null;
  return left ? 'Left-Handed' : 'Right-Handed';
}

/**
 * Sends an inventory item, and when eBay refuses its box (errorId 25101) tries again without the box type, then
 * without the dimensions too (err:216305 mailing boxes stays even with no type). Weight is always kept.
 */
export async function putInventoryWithBoxFallback<T extends { ok: boolean; status: number; clone(): { text(): Promise<string> } }>(
  body: Record<string, any>,
  send: (body: Record<string, any>) => Promise<T>
): Promise<T> {
  let res = await send(body);
  const refused = async (r: T) => !r.ok && r.status !== 204 && (await r.clone().text()).includes('25101');
  const box = body.packageWeightAndSize;
  if (box?.packageType && (await refused(res))) {
    const { packageType: _type, ...rest } = box;
    res = await send({ ...body, packageWeightAndSize: rest });
  }
  if (box?.dimensions && box.weight && (await refused(res))) {
    console.warn('[eBay] box dimensions refused (25101), sending weight only');
    res = await send({ ...body, packageWeightAndSize: { weight: box.weight } });
  }
  return res;
}
