/**
 * Feature #45: Collector Passport Routes
 */

import express from 'express';
import { authenticate, optionalAuthenticate } from '../middleware/auth';
import {
  getMyPassport,
  updateMyPassport,
  getPublicPassportEndpoint,
  getMyMatches,
} from '../controllers/collectorPassportController';

const router = express.Router();

// Authenticated routes
router.get('/my', authenticate, getMyPassport);
router.patch('/my', authenticate, updateMyPassport);
router.get('/matches', authenticate, getMyMatches);

// Public routes (a signed-in member also gets their own XP on their own profile)
router.get('/users/:userId', optionalAuthenticate, getPublicPassportEndpoint);

export default router;
