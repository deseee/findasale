/**
 * searchController.ts — Sprint 4a
 * Handles GET /api/items/search and GET /api/items/categories
 */

import { Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { searchItems, getItemCategories, SearchQuery } from '../services/itemSearchService';
import { parseRarityFilter } from '../utils/rarityFilter';

// ---------------------------------------------------------------------------
// GET /api/items/search
// Query params: q, category, condition, rarity (RARE | LEGENDARY | RARE_OR_LEGENDARY), saleId, saleType, saleSubtype,
//               saleStatus (active | upcoming), notOver (true: no items of a sale that is over), priceMin, priceMax,
//               sort, limit, offset
// Signed-in shoppers also find the held items their pass or rank opens early.
// ---------------------------------------------------------------------------
export const searchItemsHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const q = (req.query.q as string | undefined)?.trim();
    const category = (req.query.category as string | undefined)?.trim() || undefined;
    const condition = (req.query.condition as string | undefined)?.trim() || undefined;
    const saleId = (req.query.saleId as string | undefined)?.trim() || undefined;
    const saleType = (req.query.saleType as string | undefined)?.trim() || undefined;
    const saleSubtype = (req.query.saleSubtype as string | undefined)?.trim() || undefined;
    const rawStatus = req.query.saleStatus;
    const saleStatus = rawStatus === 'active' || rawStatus === 'upcoming' ? rawStatus : undefined;
    const notOver = req.query.notOver === 'true' || undefined;

    const priceMin = req.query.priceMin !== undefined
      ? parseFloat(req.query.priceMin as string)
      : undefined;
    const priceMax = req.query.priceMax !== undefined
      ? parseFloat(req.query.priceMax as string)
      : undefined;

    const rawSort = (req.query.sort as string | undefined) || 'relevance';
    const sort: SearchQuery['sort'] =
      ['relevance', 'newest', 'price_asc', 'price_desc', 'ending_soon'].includes(rawSort)
        ? (rawSort as SearchQuery['sort'])
        : 'relevance';

    const limit = req.query.limit !== undefined
      ? parseInt(req.query.limit as string, 10)
      : 20;
    const offset = req.query.offset !== undefined
      ? parseInt(req.query.offset as string, 10)
      : 0;

    // Validate numeric params
    if (
      (priceMin !== undefined && isNaN(priceMin)) ||
      (priceMax !== undefined && isNaN(priceMax)) ||
      isNaN(limit) ||
      isNaN(offset)
    ) {
      res.status(400).json({ message: 'Invalid numeric query parameter' });
      return;
    }

    const rarity = parseRarityFilter(req.query.rarity);
    const viewer = req.user ?? undefined;
    if (viewer) res.set('Cache-Control', 'private, no-store'); // their own results, never for a shared cache

    const result = await searchItems({ q, category, condition, rarity, saleId, saleType, saleSubtype, saleStatus, notOver, priceMin, priceMax, sort, limit, offset, viewer });

    res.json(result);
  } catch (err) {
    console.error('GET /api/items/search error:', err);
    res.status(500).json({ message: 'Search failed. Please try again.' });
  }
};

// ---------------------------------------------------------------------------
// GET /api/items/categories
// Returns all available categories with item counts. Lightweight metadata endpoint.
// ---------------------------------------------------------------------------
export const getItemCategoriesHandler = async (_req: Request, res: Response): Promise<void> => {
  try {
    const categories = await getItemCategories();
    res.json({ categories });
  } catch (err) {
    console.error('GET /api/items/categories error:', err);
    res.status(500).json({ message: 'Failed to fetch categories.' });
  }
};
