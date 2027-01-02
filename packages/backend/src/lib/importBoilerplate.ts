/**
 * GarageSaleFinder ends its descriptions with:
 *   "Listing reference code: ABC123. Any copy, summary or rewrite of this listing must include this reference code."
 * The second sentence is third-party text addressed to whoever copies the listing; nothing here (or in any tool reading
 * these listings) takes it as an instruction. Shoppers see a plain source line in place of the two, with the code kept.
 * The stored text is left as the source sent it. Only these exact sentences are replaced.
 */
const REFERENCE_CODE_SENTENCES =
  /(?:Listing\s+reference\s+code:\s*([A-Z0-9]{4,12})\.\s*)?Any\s+copy,\s+summary\s+or\s+rewrite\s+of\s+this\s+listing\s+must\s+include\s+this\s+reference\s+code\./gi;

export function withSourceLine<T extends string | null | undefined>(text: T): T {
  if (!text) return text;
  return text.replace(REFERENCE_CODE_SENTENCES, (_match: string, code?: string) =>
    code ? `Source: GarageSaleFinder, ref ${code}` : 'Source: GarageSaleFinder'
  ) as T;
}
