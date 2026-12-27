// 2026-12-24: on 2026-12-23 (US) the extension, signed into one account with another account's saved removal list, marked four
// unsold listings "Sold" on Facebook. A closure made by our own extension is not a sale: these are never sold-checked, sold or
// renewed, until the item is listed again (a newer FACEBOOK posting row). Later closures are remembered by the extension itself.
const CLOSED_AT = Date.parse('2026-12-24T03:10:00Z');
const CLOSED_BY_OUR_EXTENSION: ReadonlySet<string> = new Set([
  'cmsuoznpe000h6zyro59yf98o', // Camel Turkish Jade poster
  'cmo3eu4ku007hjqsun9d5whez', // Cruwell-Tabak sign
  'cmo3esymb001tjqsuth1nzza2', // Greenbrier tin
  'cmo3ety6b006ljqsu4ugjy79u', // Yankee Girl pouch
]);

export function closedByOurExtension(itemId: string, postedAt: Date | null | undefined): boolean {
  return CLOSED_BY_OUR_EXTENSION.has(itemId) && !(postedAt && postedAt.getTime() > CLOSED_AT);
}
