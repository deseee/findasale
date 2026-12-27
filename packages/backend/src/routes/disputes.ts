import { Router, Request } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate } from '../middleware/auth';
import { createRateLimitStore } from '../middleware/rateLimitShared';
import {
  createDispute,
  getMyDisputes,
  getSellerDisputes,
  updateDisputeStatus,
  getAdminDisputes,
  getDisputeById,
} from '../controllers/disputeController';

const router = Router();

// Filing a dispute notifies the organizer by email, so it is limited per account (authenticate runs first).
const disputeCreateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: (req: Request) => (req as any).user?.id ?? req.ip ?? '0.0.0.0',
  validate: false,
  message: { message: 'You have filed several disputes in the last hour. Please try again later.' },
  standardHeaders: false,
  legacyHeaders: false,
  store: createRateLimitStore('rl:disputeCreate:'),
});

// POST /api/disputes — authenticated buyer creates dispute
router.post('/', authenticate, disputeCreateLimiter, createDispute);

// GET /api/disputes/my — buyer sees their disputes
router.get('/my', authenticate, getMyDisputes);

// GET /api/disputes/seller — organizer sees disputes against them
router.get('/seller', authenticate, getSellerDisputes);

// GET /api/disputes/admin — admin only, all disputes with filters
router.get('/admin', authenticate, getAdminDisputes);

// GET /api/disputes/:id — get single dispute by ID
router.get('/:id', authenticate, getDisputeById);

// PATCH /api/disputes/:id/status — admin only, update status and resolution
router.patch('/:id/status', authenticate, updateDisputeStatus);

export default router;
