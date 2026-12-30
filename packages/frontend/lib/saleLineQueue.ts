/**
 * Whether the organizer's print kit offers the line's check-in QR code for this sale: PRO/TEAMS, or a sale with the
 * paid $9.99 upgrade. Mirrors backend lib/saleProFeatures.ts, which is what actually enforces the line.
 * The two sale fields are only sent to the sale's owner.
 */
export function saleHasLineQueue(
  isPro: boolean,
  sale: { purchaseModel?: string | null; alaCarteFeePaid?: boolean | null } | null | undefined
): boolean {
  return isPro || (sale?.purchaseModel === 'ALA_CARTE' && sale.alaCarteFeePaid === true);
}
