import { Router } from 'express';
import { optionalAuthenticate } from '../middleware/auth';
import { getShopperLeaderboard, getOrganizerLeaderboard, getScoutLeaderboard } from '../controllers/leaderboardController';

const router = Router();

// Public endpoints — no authentication required
router.get('/shoppers', getShopperLeaderboard);
router.get('/organizers', getOrganizerLeaderboard);
router.get('/scouts', optionalAuthenticate, getScoutLeaderboard); // viewer needed to mark their own row

export default router;
