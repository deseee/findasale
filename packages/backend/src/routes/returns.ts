import express from 'express';
import { authenticate } from '../middleware/auth';
import { requestReturnHandler, resolveReturnHandler, getReturnRequests, getOrganizerReturns } from '../controllers/returnController';

const router = express.Router();

router.post('/request', authenticate, requestReturnHandler);
router.patch('/:id/resolve', authenticate, resolveReturnHandler);
router.get('/my-returns', authenticate, getReturnRequests);
router.get('/organizer', authenticate, getOrganizerReturns); // the list on the organizer's Orders page

export default router;
