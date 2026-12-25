/** 'Left-Handed' / 'Right-Handed' when the title says so (LH, RH, left hand...), else null. Never guesses when it says both. */
export function handednessFromTitle(title: string | null | undefined): 'Left-Handed' | 'Right-Handed' | null {
  const t = title || '';
  const left = /\b(LH|left[- ]hand(ed)?|lefty)\b/i.test(t);
  const right = /\b(RH|right[- ]hand(ed)?)\b/i.test(t);
  if (left === right) return null;
  return left ? 'Left-Handed' : 'Right-Handed';
}

export const BOX_REFUSED_MESSAGE =
  'eBay would not accept this package size with calculated shipping, so your listing details on eBay were not changed. Check the package size and box type on this item, or choose a flat-rate shipping policy.';

/** True unless eBay positively says every option on the policy is flat rate (free shipping is flat rate). */
export async function isCalculatedShippingPolicy(getPolicy: () => Promise<{ ok: boolean; json(): Promise<any> }>): Promise<boolean> {
  try {
    const res = await getPolicy();
    if (!res.ok) return true;
    const options = (await res.json())?.shippingOptions;
    return !(Array.isArray(options) && options.length > 0 && options.every((o: any) => o?.costType === 'FLAT_RATE'));
  } catch {
    return true;
  }
}

const OTHER_BOX_TYPES = ['PARCEL_OR_PADDED_ENVELOPE', 'BULKY_GOODS', 'EXTRA_LARGE_PACK', 'VERY_LARGE_PACK'];

/**
 * Sends an inventory item and handles eBay refusing its box (errorId 25101). First without the box type. Then, for
 * flat or free shipping, with weight only; for calculated shipping the size sets what the buyer pays, so it is never
 * dropped: other box types are tried and, if all are refused, boxRefused is returned and nothing changes on eBay.
 */
export async function putInventoryWithBoxFallback<T extends { ok: boolean; status: number; clone(): { text(): Promise<string> } }>(
  body: Record<string, any>,
  send: (body: Record<string, any>) => Promise<T>,
  isCalculated: () => Promise<boolean>
): Promise<{ res: T; boxRefused: boolean }> {
  let res = await send(body);
  const refused = async () => !res.ok && res.status !== 204 && (await res.clone().text()).includes('25101');
  const box = body.packageWeightAndSize;
  if (!box || !(await refused())) return { res, boxRefused: false };
  const { packageType, ...untyped } = box;
  if (packageType) res = await send({ ...body, packageWeightAndSize: untyped });
  if (!(await refused())) return { res, boxRefused: false };
  if (!box.dimensions || !box.weight) return { res, boxRefused: true };
  if (!(await isCalculated())) {
    console.warn('[eBay] box dimensions refused (25101) on a flat-rate policy, sending weight only');
    res = await send({ ...body, packageWeightAndSize: { weight: box.weight } });
    return { res, boxRefused: await refused() };
  }
  for (const type of OTHER_BOX_TYPES.filter((t) => t !== packageType)) {
    res = await send({ ...body, packageWeightAndSize: { ...untyped, packageType: type } });
    if (res.ok || res.status === 204) return { res, boxRefused: false };
  }
  return { res, boxRefused: true };
}

/** The organizer's template with the item's description in it, so their shipping and warranty text stays. */
export function composeEbayDescription(template: string | null | undefined, description: string): string {
  if (!template) return description;
  if (template.includes('{{DESCRIPTION}}')) return template.split('{{DESCRIPTION}}').join(description);
  return description ? `${description}\n\n${template}` : template;
}
