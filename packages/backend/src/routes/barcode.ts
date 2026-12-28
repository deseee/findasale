/**
 * Barcode Routes
 *
 * Mounted at /api/barcode in index.ts
 */

import { Router } from 'express';
import { authenticate, requireOrganizer } from '../middleware/auth';
import { barcodeLookupLimiter } from '../middleware/rateLimiter';
import { lookupBarcode } from '../controllers/barcodeController';

const router = Router();

// POST /api/barcode/lookup — organizer scans barcode, enriches item from eBay Catalog
router.post('/lookup', authenticate, requireOrganizer, barcodeLookupLimiter, lookupBarcode);

export default router;
