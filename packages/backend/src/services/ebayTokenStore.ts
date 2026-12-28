/**
 * The stored form of EbayConnection.accessToken and refreshToken. Everything that reads or writes those two columns goes
 * through here.
 *
 * A stored value is either the token itself or an encrypted envelope (utils/tokenCrypto, `enc:v1:...`); eBay's own tokens
 * never start with `enc:`. Both forms are always read. Which form is written follows EBAY_TOKENS_ENCRYPTED: "true" writes
 * encrypted values, anything else writes plain ones. scripts/ebay-token-encryption.ts converts the rows already there, in
 * either direction.
 *
 * utils/tokenCrypto throws when it loads without SOCIAL_TOKEN_ENC_KEY, so it is loaded on first use: plain values keep
 * working without the key. No database import here, so that the stand-alone scripts can use it too.
 */
const ENCRYPTED_MARK = 'enc:';
const ENVELOPE = 'enc:v1:';

/** A stored eBay token that can't be read or written. The message never holds any part of the value. */
export class EbayTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EbayTokenError';
  }
}

export const ebayTokensEncrypted = (): boolean => process.env.EBAY_TOKENS_ENCRYPTED === 'true';

export const isEncryptedEbayToken = (stored: string): boolean => typeof stored === 'string' && stored.startsWith(ENCRYPTED_MARK);

function loadTokenCrypto(): typeof import('../utils/tokenCrypto') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../utils/tokenCrypto');
  } catch {
    throw new EbayTokenError('SOCIAL_TOKEN_ENC_KEY is missing or not valid, so encrypted eBay tokens can not be used');
  }
}

/** The token itself, from either stored form. Throws EbayTokenError when an encrypted value can't be decrypted. */
export function readEbayToken(stored: string): string {
  if (!isEncryptedEbayToken(stored)) return stored;
  const { decryptToken } = loadTokenCrypto();
  if (stored.startsWith(ENVELOPE)) {
    try {
      return decryptToken(stored);
    } catch {
      // Falls through: the reason is always the same for the reader, and the original error is not worth the risk of quoting it.
    }
  }
  throw new EbayTokenError('A stored eBay token could not be decrypted. Check that SOCIAL_TOKEN_ENC_KEY is the key it was stored with');
}

/** The value to store for a token: encrypted when EBAY_TOKENS_ENCRYPTED is "true", otherwise the token as it is. */
export function ebayTokenForStorage(token: string, encrypted = ebayTokensEncrypted()): string {
  if (!token || !encrypted) return token;
  return loadTokenCrypto().encryptToken(token);
}

/** A stored value in the wanted form. One that already has that form comes back unchanged, not encrypted again. */
export function convertStoredEbayToken(stored: string, encrypted = ebayTokensEncrypted()): string {
  if (!stored || isEncryptedEbayToken(stored) === encrypted) return stored;
  return ebayTokenForStorage(readEbayToken(stored), encrypted);
}

/** The access token of a connection already loaded, or null (with a log line) when it can't be read. */
export function storedEbayAccessToken(connection: { accessToken: string }, organizerId: string): string | null {
  try {
    return readEbayToken(connection.accessToken);
  } catch (error) {
    console.error(`[eBay] Stored token of organizer ${organizerId} not usable: ${ebayTokenErrorForLog(error)}`);
    return null;
  }
}

/** An error in words that are safe to log: other errors can quote the query or the answer they came from, tokens included. */
export function ebayTokenErrorForLog(error: unknown): string {
  if (error instanceof EbayTokenError) return error.message;
  const e = error as { name?: string; code?: string | number; cause?: { code?: string } } | null | undefined;
  return [e?.name ?? 'Error', e?.code, e?.cause?.code].filter(Boolean).join(' ');
}

export interface EbayTokenConversion {
  connections: number;
  /** Rows that already have the wanted form. */
  alreadyDone: number;
  /** Rows converted, or to convert when only counting. */
  toConvert: number;
  converted: number;
  /** Rows that kept changing while this ran. Running it again picks them up. */
  changedMeanwhile: number;
  /** Organizers whose encrypted value this key can't read. Those rows are never touched. */
  unreadable: string[];
  /** Why nothing was written although it was asked for. */
  refused?: string;
}

const TOKEN_ROW = { id: true, organizerId: true, accessToken: true, refreshToken: true } as const;
type TokenRow = { id: string; organizerId: string; accessToken: string; refreshToken: string };

/**
 * Convert the stored tokens of every connection to the encrypted form, or back to the plain one. Counts only, unless
 * `write` is set. Safe to run twice and beside the server: a row is replaced only while it still holds the values read.
 */
export async function convertStoredEbayTokens(db: any, options: { encrypted: boolean; write: boolean }): Promise<EbayTokenConversion> {
  const { encrypted, write } = options;
  const rows: TokenRow[] = await db.ebayConnection.findMany({ select: TOKEN_ROW, orderBy: { id: 'asc' } });
  const result: EbayTokenConversion = { connections: rows.length, alreadyDone: 0, toConvert: 0, converted: 0, changedMeanwhile: 0, unreadable: [] };
  const pending: TokenRow[] = [];
  let readWithThisKey = 0;

  for (const row of rows) {
    const stored = [row.accessToken, row.refreshToken];
    try {
      stored.forEach(readEbayToken);
    } catch (error) {
      if (!(error instanceof EbayTokenError)) throw error;
      result.unreadable.push(row.organizerId);
      continue;
    }
    if (stored.some(isEncryptedEbayToken)) readWithThisKey++;
    if (stored.every((value) => !value || isEncryptedEbayToken(value) === encrypted)) result.alreadyDone++;
    else pending.push(row);
  }
  result.toConvert = pending.length;
  if (!write || pending.length === 0) return result;

  if (encrypted !== ebayTokensEncrypted()) {
    result.refused = encrypted
      ? 'EBAY_TOKENS_ENCRYPTED is not "true" here. Turn it on for the server first.'
      : 'EBAY_TOKENS_ENCRYPTED is still "true" here. Turn it off for the server first, or it will write encrypted values again.';
    return result;
  }
  // Encrypting with another key than the server's would cut every connection off, so the server has to have written one first.
  if (encrypted && (readWithThisKey === 0 || result.unreadable.length > 0)) {
    result.refused = result.unreadable.length > 0
      ? 'Some stored values can not be read with this SOCIAL_TOKEN_ENC_KEY. Nothing is encrypted with a key that may be the wrong one.'
      : 'The server has not stored an encrypted token yet, so this SOCIAL_TOKEN_ENC_KEY can not be checked. It does so at its next token refresh, within about two hours.';
    return result;
  }

  for (const first of pending) {
    let row: TokenRow | null = first;
    let settled = false;
    for (let attempt = 0; attempt < 3 && row && !settled; attempt++) {
      const data = { accessToken: convertStoredEbayToken(row.accessToken, encrypted), refreshToken: convertStoredEbayToken(row.refreshToken, encrypted) };
      if (readEbayToken(data.accessToken) !== readEbayToken(row.accessToken) || readEbayToken(data.refreshToken) !== readEbayToken(row.refreshToken)) {
        throw new EbayTokenError('A converted eBay token did not read back the same. Stopped');
      }
      const { count } = await db.ebayConnection.updateMany({
        where: { id: row.id, accessToken: row.accessToken, refreshToken: row.refreshToken },
        data,
      });
      settled = count > 0;
      if (!settled) row = await db.ebayConnection.findUnique({ where: { id: row.id }, select: TOKEN_ROW });
    }
    if (settled) result.converted++;
    else if (row) result.changedMeanwhile++; // no row: disconnected meanwhile, nothing left to convert
  }
  return result;
}
