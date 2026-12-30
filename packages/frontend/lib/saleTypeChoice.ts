/**
 * The kinds of sale an organizer can pick, for create-sale and edit-sale. What is stored is a type, a subtype under it
 * (lib/sale-subtypes.ts) and two flags: benefit or charity, and online only.
 *
 * Older sales can have a type the server no longer takes (MOVING, SWAP_MEET, CHARITY, ...). saleTypeOf reads those as the type
 * and subtype that say the same today, and saleTypeToSave leaves what is stored alone until the organizer changes it.
 *
 * Pure: no React. Tested in lib/__tests__/saleTypeChoice.test.ts.
 */
import { getSubtypesFor } from './sale-subtypes';

/** The types the server takes (saleType in saleCreateSchema, packages/backend/src/controllers/saleController.ts). */
export const SALE_TYPES = {
  ESTATE: 'Estate Sale',
  YARD: 'Yard & Moving',
  AUCTION: 'Auction',
  FLEA_MARKET: 'Market & Pop-Up',
  DORM_DASH: 'Dorm Dash',
  RETAIL: 'Storefront',
  BOOTH: 'Vendor Booth',
} as const;
export type SaleTypeKey = keyof typeof SALE_TYPES;

export interface SaleTypeFields {
  saleType: string;
  /** '' for a type without subtypes. */
  saleSubtype: string;
  isCharitySale: boolean;
  isOnlineOnly: boolean;
}

/** The type of a stored sale, as GET /sales/:id sends it. */
export type StoredSaleType = { [K in keyof SaleTypeFields]?: SaleTypeFields[K] | null };

const OLD_TYPES: Record<string, Partial<SaleTypeFields> & { saleType: SaleTypeKey }> = {
  GARAGE: { saleType: 'YARD', saleSubtype: 'yard' },
  MOVING: { saleType: 'YARD', saleSubtype: 'moving' },
  DOWNSIZING: { saleType: 'ESTATE', saleSubtype: 'downsizing' },
  LIQUIDATION: { saleType: 'ESTATE', saleSubtype: 'liquidation' },
  SWAP_MEET: { saleType: 'FLEA_MARKET', saleSubtype: 'swap_meet' },
  POPUP: { saleType: 'FLEA_MARKET', saleSubtype: 'popup' },
  CONSIGNMENT: { saleType: 'RETAIL', saleSubtype: 'consignment' },
  CHARITY: { saleType: 'ESTATE', isCharitySale: true },
  ONLINE: { saleType: 'ESTATE', isOnlineOnly: true },
};

/** What the form shows for a stored sale. */
export function saleTypeOf(stored: StoredSaleType): SaleTypeFields {
  const now = { ...stored, ...OLD_TYPES[stored.saleType ?? ''] };
  const saleType = now.saleType || 'ESTATE';
  const subtypes = getSubtypesFor(saleType);
  return {
    saleType,
    // One left behind by an earlier type says nothing about this one.
    saleSubtype: (subtypes.find((s) => s.value === now.saleSubtype) ?? subtypes[0])?.value ?? '',
    isCharitySale: !!now.isCharitySale,
    isOnlineOnly: !!now.isOnlineOnly,
  };
}

/** What to send: only what changed. An old type goes as a whole, because its parts mean nothing without each other. */
export function saleTypeToSave(fields: SaleTypeFields, stored: StoredSaleType): Partial<SaleTypeFields> {
  const shown = saleTypeOf(stored);
  const changed = (key: keyof SaleTypeFields) => fields[key] !== shown[key];
  const flags = (['isCharitySale', 'isOnlineOnly'] as const).filter(changed);
  const all = (changed('saleType') || changed('saleSubtype') || flags.length > 0) && !!OLD_TYPES[stored.saleType ?? ''];
  const send: Partial<SaleTypeFields> = {};
  if (all || changed('saleType') || changed('saleSubtype')) {
    send.saleType = fields.saleType;
    // A type without subtypes gets none: the server drops the old one when the type changes.
    if (fields.saleSubtype) send.saleSubtype = fields.saleSubtype;
  }
  for (const key of all ? (['isCharitySale', 'isOnlineOnly'] as const) : flags) send[key] = fields[key];
  return send;
}

/** One value for a <select>: "YARD:moving", or "BOOTH:" for a type without subtypes. */
export const saleTypeValue = ({ saleType, saleSubtype }: Pick<SaleTypeFields, 'saleType' | 'saleSubtype'>) => `${saleType}:${saleSubtype}`;

export function parseSaleTypeValue(value: string): Pick<SaleTypeFields, 'saleType' | 'saleSubtype'> {
  const [saleType, saleSubtype = ''] = value.split(':');
  return { saleType, saleSubtype };
}

export interface SaleTypeGroup {
  label: string;
  options: { value: string; label: string }[];
}

/** The groups of the edit-sale list. A stored type that isn't known at all stays in the list, so nothing else is shown for it. */
export function saleTypeGroups(stored?: StoredSaleType): SaleTypeGroup[] {
  const groups = (Object.keys(SALE_TYPES) as SaleTypeKey[]).map((type) => {
    const label = SALE_TYPES[type];
    const subtypes = getSubtypesFor(type).map((s) => ({ value: saleTypeValue({ saleType: type, saleSubtype: s.value }), label: s.label }));
    return { label, options: subtypes.length > 0 ? subtypes : [{ value: saleTypeValue({ saleType: type, saleSubtype: '' }), label }] };
  });
  const now = stored && saleTypeOf(stored);
  if (!now || now.saleType in SALE_TYPES) return groups;
  const label = now.saleType.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return [{ label: 'Now', options: [{ value: saleTypeValue(now), label }] }, ...groups];
}
