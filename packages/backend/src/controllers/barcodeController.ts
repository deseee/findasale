/**
 * Barcode Controller
 *
 * POST /api/barcode/lookup
 * Organizer scans a product barcode → eBay Catalog enrichment → prefill form fields.
 */

import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { lookupByBarcode, EbayCatalogResult } from '../services/ebayCatalogLookup';
import { isEbayRateLimited } from '../lib/ebayRateLimiter';

const MAX_CODE_LENGTH = 64;

// Numeric barcodes: UPC-A (12), EAN-13 (13), EAN-8 (8), ISBN-13 (13), ISBN-10 (10)
const NUMERIC_CODE_TYPES = new Set([
  'UPC', 'UPC_A', 'UPC-A', 'UPC_E', 'UPC-E',
  'EAN', 'EAN_13', 'EAN-13', 'EAN_8', 'EAN-8',
  'ISBN',
]);

export const lookupBarcode = async (req: AuthRequest, res: Response): Promise<void> => {
  const { code, codeType } = req.body as { code?: string; codeType?: string };

  // ── Input validation ──────────────────────────────────────────────────────
  if (!code || typeof code !== 'string' || !code.trim()) {
    res.status(400).json({ message: 'code is required' });
    return;
  }
  if (!codeType || typeof codeType !== 'string') {
    res.status(400).json({ message: 'codeType is required' });
    return;
  }

  const trimmedCode = code.trim();
  if (trimmedCode.length > MAX_CODE_LENGTH) {
    res.status(400).json({ message: 'That code is too long to look up.' });
    return;
  }
  const upperType = codeType.toUpperCase();

  // Numeric barcode types must consist solely of digits (an ISBN-10 may end in X)
  if (NUMERIC_CODE_TYPES.has(upperType) && !(upperType === 'ISBN' ? /^\d+X?$/i : /^\d+$/).test(trimmedCode)) {
    res.status(400).json({ message: `Invalid ${codeType} barcode. Expected digits only.` });
    return;
  }

  // ── Lookup ────────────────────────────────────────────────────────────────
  if (isEbayRateLimited()) {
    res.status(429).json({ code: 'EBAY_RATE_LIMITED', message: 'Daily eBay API limit reached. Try again tomorrow, or fill in the item manually.' });
    return;
  }

  let result: EbayCatalogResult | null;
  try {
    // lookupByBarcode counts its own eBay calls. The seller reviews this form, so the item's own weight and size are shown too.
    result = await lookupByBarcode(trimmedCode, codeType, { includeItemMeasures: true });
  } catch (err: any) {
    console.error('[barcodeController] Lookup error:', err?.message ?? err);
    res.status(500).json({ message: 'Lookup failed. Try again or fill in manually.' });
    return;
  }

  if (!result) {
    res.status(404).json({ found: false, code: trimmedCode });
    return;
  }

  res.json(result);
};
