import { Router } from 'express';
import {
  createPool,
  joinPool,
  getPoolsForItem,
  cancelPool,
} from '../controllers/buyingPoolController';
import { authenticate, optionalAuthenticate } from '../middleware/auth';
import { buyingPoolLimiter } from '../middleware/rateLimiter';

const router = Router();

// POST /api/buying-pools — create a new pool for an item
router.post('/', authenticate, buyingPoolLimiter, createPool);

// POST /api/buying-pools/:poolId/join — join an existing pool
router.post('/:poolId/join', authenticate, buyingPoolLimiter, joinPool);

// GET /api/buying-pools/item/:itemId — get all active pools for an item
router.get('/item/:itemId', optionalAuthenticate, getPoolsForItem); // viewer needed for viewerHasJoined

// DELETE /api/buying-pools/:poolId — cancel a pool (creator or organizer only)
router.delete('/:poolId', authenticate, buyingPoolLimiter, cancelPool);

export default router;
