import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { XP_AWARDS } from '../services/xpService';
import { awardSaleVisitXp, noXpNote } from '../services/saleVisitXpService';
import { prisma } from '../lib/prisma';
import { referralTrancheService } from '../services/referralTrancheService';

/**
 * POST /api/points/track-visit
 * Track a sale detail page view and award XP to authenticated users.
 * Uses optional authentication — logged-out users don't 404, they just skip XP.
 */
export const trackSaleVisit = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId } = req.body;

    // Validate saleId
    if (!saleId || typeof saleId !== 'string') {
      return res.status(400).json({ message: 'saleId is required' });
    }

    // If not authenticated, return success but no XP awarded
    if (!req.user?.id) {
      return res.status(200).json({
        message: 'Sale visit tracked',
        xpAwarded: 0,
        authenticated: false,
      });
    }

    // Only a live sale counts. One answer for a missing, hidden or ended sale: nothing recorded, nothing awarded.
    const sale = await prisma.sale.findFirst({
      where: { id: saleId, status: 'PUBLISHED', deletedAt: null },
      select: { id: true, organizerId: true },
    });
    if (!sale) {
      return res.status(200).json({ message: 'Sale visit not counted', xpAwarded: 0, authenticated: true });
    }

    // One page view award per member and sale, ever, inside the limits on visit XP. The key makes that hold for two
    // requests at the same moment too.
    const result = await awardSaleVisitXp({
      userId: req.user.id,
      sale,
      type: 'VISIT',
      baseXp: XP_AWARDS.VISIT,
      description: 'Sale detail page view',
      once: 'ever',
      idempotencyKey: `VISIT:${req.user.id}:${saleId}`,
    });

    if (result.reason === 'ALREADY_EARNED') {
      return res.status(200).json({
        message: 'Sale visit tracked',
        xpAwarded: 0,
        alreadyVisited: true,
        authenticated: true,
      });
    }

    // Track sale visit for referral tranche B BEFORE fraud early-return.
    // Fraud-flagged referred users should still count their sale visits for the referrer's Tranche B XP.
    // Looking at a sale you run yourself is no visit.
    // Fire-and-forget — don't block or fail the visit response if tranche logic errors
    if (result.reason !== 'OWN_SALE') {
      referralTrancheService.recordSaleVisit(req.user.id, saleId).catch(() => {});
    }

    if (result.reason) {
      // Limit reached, own sale, fraud suspect or other issue. Always a success, and noXpNote leaves the reason out when
      // the account is flagged, so the answer never gives that away.
      return res.status(200).json({
        message: 'Sale visit tracked',
        xpAwarded: 0,
        ...noXpNote(result),
        authenticated: true,
      });
    }

    res.status(200).json({
      message: 'Sale visit tracked and XP awarded',
      xpAwarded: result.xpAwarded,
      newXp: result.newXp,
      newRank: result.newRank,
      rankIncreased: result.rankIncreased,
      authenticated: true,
    });
  } catch (error) {
    console.error('Error tracking sale visit:', error);
    res.status(500).json({ message: 'Failed to track sale visit' });
  }
};
