/**
 * A town's name as an importer sent it, without the pieces of an address that came along: "Suite 101 Carlsbad", "PO Box 220 Great
 * Neck", "Ste A 3 West Palm Beach", "Seattle WA Seattle" (all live pages on 2026-12-30). No imports, no lookups.
 */
export interface TidiedCity {
  /** The name without what can only be address. The name as sent when there is nothing to take off, or nothing left. */
  city: string;
  /** What is left without a word that starts some real names too ("Boulevard West Palm Beach", but also Boulevard, CA). Use it only when it is a known town and `city` isn't. */
  maybe: string | null;
}

const PO_BOX = /^(?:p\.?\s?o\.?|post\s+office)\s+box\s+#?[a-z]?\d[\w-]*[\s,]+/i;
// The number or letter behind it is what tells "Ste B Clearwater" from Ste. Genevieve and "Lot 5" from Lott.
const UNIT_ID = String.raw`(?:#?[a-z]?-?\d[\w-]*|#?[a-z](?=[\s,]))`;
const UNIT = new RegExp(String.raw`^(?:suites?|ste|units?|apartment|apt|building|bldg|floor|flr|room|rm|lot|space|spc)\.?\s*${UNIT_ID}(?:[\s,&]+${UNIT_ID})*[\s,]+`, 'i');
const HASH_UNIT = /^#\s?[\w-]+[\s,]+/;
const STREET_WORD = 'avenue|ave|boulevard|blvd|parkway|pkwy|road|rd|street|highway|hwy|drive|lane|ln|turnpike|tpke';
const HOUSE_AND_STREET = new RegExp(
  String.raw`^\d.*?\b(?:${STREET_WORD}|st|dr|ct|court|way|pl|place|cir|circle|trl|trail|ter|terrace|loop|pike)\.?(?:\s+(?:n|s|e|w|ne|nw|se|sw)\b\.?)?\s+([a-z][a-z .'\u2019-]*)$`,
  'i'
);
const AFTER_STREET_WORD = new RegExp(String.raw`^(?:[a-z.'\u2019]+\s+){0,2}?(?:${STREET_WORD})\.?\s+([a-z][a-z .'\u2019-]*)$`, 'i');

export function tidyCity(sent: string, state: string): TidiedCity {
  const asSent = sent.replace(/\s+/g, ' ').trim();
  const code = /^[a-z]{2}$/i.test(state.trim()) ? state.trim().toUpperCase() : null;

  let city = asSent.replace(/^[\s,.;-]+|[\s,;-]+$/g, '').replace(/[\s,]+\d{5}(?:-\d{4})?$/, '');
  if (code) {
    const twice = new RegExp(String.raw`^(.+?),?\s+${code}[\s,]+(.+)$`).exec(city);
    if (twice && twice[1].toLowerCase() === twice[2].toLowerCase()) city = twice[1];
    city = city.replace(new RegExp(String.raw`(?<=[a-z.])[\s,]+${code}$`), '');
  }
  for (let before = ''; before !== city; ) {
    before = city;
    city = city.replace(PO_BOX, '').replace(UNIT, '').replace(HASH_UNIT, '');
  }
  city = HOUSE_AND_STREET.exec(city)?.[1].trim() ?? city;
  if (!/[a-z]{2}/i.test(city)) city = asSent;
  return { city, maybe: AFTER_STREET_WORD.exec(city)?.[1].trim() ?? null };
}
