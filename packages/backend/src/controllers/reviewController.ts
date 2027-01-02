import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import { recalculateShopperRating } from '../services/reputationService';
import { awardCappedXp, XP_AWARDS } from '../services/xpService';
import { awardStamp } from '../services/loyaltyService'; // Feature #29: Sale Passport (Storyteller stamp)

// POST /api/reviews — authenticated shoppers only, one review per sale
export const createReview = async (req: AuthRequest, res: Response) => {
  try {
    const { saleId, rating, comment } = req.body;
    const userId = req.user.id;

    if (!saleId || rating === undefined) {
      return res.status(400).json({ message: 'saleId and rating are required.' });
    }
    const ratingNum = Number(rating);
    if (!Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5) {
      return res.status(400).json({ message: 'Rating must be an integer between 1 and 5.' });
    }

    const sale = await prisma.sale.findUnique({
      where: { id: saleId },
      include: { organizer: { select: { userId: true, id: true } } },
    });
    if (!sale) return res.status(404).json({ message: 'Sale not found.' });

    // Organizers cannot review their own sales
    if (sale.organizer.userId === userId) {
      return res.status(403).json({ message: 'Organizers cannot review their own sales.' });
    }

    // One review per user per sale
    const existing = await prisma.review.findFirst({ where: { userId, saleId } });
    if (existing) {
      return res.status(409).json({ message: 'You have already reviewed this sale.' });
    }

    // #115: Verified Purchase Badge — check if user has purchased from this sale
    // isTestTransaction exclusion (2026-08-29): test-transaction rows must never count as a real sale here
    const purchase = await prisma.purchase.findFirst({
      where: {
        userId,
        saleId,
        status: { in: ['PAID', 'COMPLETED'] },
        isTestTransaction: false,
      }
    });
    const verifiedPurchase = !!purchase;

    // #116: Review Timing Anomaly Detection
    let timingFlag: string | null = null;
    let moderationStatus = 'APPROVED';
    const reviewerIp = (req as any).ip || '0.0.0.0';

    // Check for rapid submission (within 1 hour of purchase)
    if (purchase && (new Date().getTime() - purchase.createdAt.getTime()) < 3600000) {
      timingFlag = 'RAPID';
      moderationStatus = 'PENDING';
    }

    // Check for bulk reviews from same IP in last 24h
    if (!timingFlag && reviewerIp) {
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const recentReviewsFromIp = await prisma.review.count({
        where: {
          reviewerIp: reviewerIp,
          createdAt: { gte: oneDayAgo }
        }
      });
      if (recentReviewsFromIp >= 3) {
        timingFlag = 'BULK';
        moderationStatus = 'PENDING';
      }
    }

    const review = await prisma.review.create({
      data: {
        userId,
        saleId,
        rating: ratingNum,
        comment: comment?.trim() || null,
        verifiedPurchase,
        timingFlag,
        reviewerIp,
        moderationStatus,
      },
      include: { user: { select: { name: true } } },
    });

    // Recalculate organizer avgRating + totalReviews (only APPROVED reviews)
    const allReviews = await prisma.review.findMany({
      where: {
        sale: { organizerId: sale.organizer.id },
        moderationStatus: 'APPROVED' // #116: Only count approved reviews
      },
      select: { rating: true },
    });
    const avg = allReviews.reduce((sum, r) => sum + r.rating, 0) / allReviews.length;
    await prisma.organizer.update({
      where: { id: sale.organizer.id },
      data: {
        avgRating: Math.round(avg * 10) / 10,
        totalReviews: allReviews.length,
      },
    });

    // Wave 2B: Update OrganizerReputation.shopperRating (fire-and-forget)
    recalculateShopperRating(sale.organizer.id).catch((err) => {
      console.error('[reviewController] Error updating shopperRating:', err);
    });

    // Award XP to organizer if review is 5-star, at most 100 a month (after approval moderation clears)
    // For APPROVED reviews, award immediately; for PENDING, we'd need async approval webhook
    if (ratingNum === 5 && moderationStatus === 'APPROVED') {
      awardCappedXp(sale.organizer.userId, 'ORG_FIVE_STAR_REVIEW', XP_AWARDS.ORG_FIVE_STAR_REVIEW, {
        saleId,
        description: '5-star review received'
      }).catch((err) => {
        console.error('[reviewController] XP award failed:', err);
      });
    }

    // Sale Passport (2026-09-29): Storyteller stamp + legacy WRITE_REVIEW tally. Only APPROVED
    // reviews count (RAPID/BULK-flagged ones wait in PENDING moderation and the stamp is derived
    // later, on the next passport read, once approved). Fire-and-forget, idempotent per review id.
    if (moderationStatus === 'APPROVED') {
      awardStamp(userId, 'WRITE_REVIEW', saleId, review.id).catch((err) => {
        console.error('[reviewController] Sale Passport stamp failed:', err);
      });
    }

    return res.status(201).json(review);
  } catch (error) {
    console.error('Create review error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};

// GET /api/reviews/sale/:saleId — public, paginated
export const getSaleReviews = async (req: Request, res: Response) => {
  try {
    const { saleId } = req.params;
    const page = Math.max(1, parseInt(String(req.query.page || '1')));
    const limit = Math.min(50, parseInt(String(req.query.limit || '10')));
    const skip = (page - 1) * limit;

    // #116: Filter out PENDING moderation reviews from public view
    const [reviews, total] = await Promise.all([
      prisma.review.findMany({
        where: {
          saleId,
          moderationStatus: 'APPROVED' // Only show approved reviews to public
        },
        select: {
          id: true,
          userId: true,
          saleId: true,
          rating: true,
          comment: true,
          response: true,
          respondedAt: true,
          verifiedPurchase: true,
          createdAt: true,
          user: { select: { name: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.review.count({
        where: {
          saleId,
          moderationStatus: 'APPROVED'
        }
      }),
    ]);

    return res.json({ reviews, total, page, pages: Math.ceil(total / limit) });
  } catch (error) {
    console.error('Get sale reviews error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};

// GET /api/reviews/organizer/:organizerId — public, paginated
export const getOrganizerReviews = async (req: Request, res: Response) => {
  try {
    const { organizerId } = req.params;
    const page = Math.max(1, parseInt(String(req.query.page || '1')));
    const limit = Math.min(50, parseInt(String(req.query.limit || '10')));
    const skip = (page - 1) * limit;

    // #116: Filter out PENDING moderation reviews from public view
    const [reviews, total] = await Promise.all([
      prisma.review.findMany({
        where: {
          sale: { organizerId },
          moderationStatus: 'APPROVED' // Only show approved reviews to public
        },
        select: {
          id: true,
          userId: true,
          saleId: true,
          rating: true,
          comment: true,
          response: true,
          respondedAt: true,
          verifiedPurchase: true,
          createdAt: true,
          user: { select: { name: true } },
          sale: { select: { id: true, title: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.review.count({
        where: {
          sale: { organizerId },
          moderationStatus: 'APPROVED'
        }
      }),
    ]);

    return res.json({ reviews, total, page, pages: Math.ceil(total / limit) });
  } catch (error) {
    console.error('Get organizer reviews error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};

// GET /api/reviews/organizer/:organizerId/all — authenticated organizer only, all reviews for their sales
export const getOrganizerAllReviews = async (req: AuthRequest, res: Response) => {
  try {
    const { organizerId } = req.params;
    const page = Math.max(1, parseInt(String(req.query.page || '1')));
    const limit = Math.min(50, parseInt(String(req.query.limit || '10')));
    const skip = (page - 1) * limit;

    // Verify this organizer belongs to the authenticated user
    const organizer = await prisma.organizer.findUnique({
      where: { id: organizerId }
    });
    if (!organizer || organizer.userId !== req.user!.id) {
      return res.status(403).json({ error: 'Not your organizer profile' });
    }

    // Get all reviews for this organizer's sales (including unapproved ones)
    const [reviews, total] = await Promise.all([
      prisma.review.findMany({
        where: {
          sale: { organizerId }
        },
        select: {
          id: true,
          userId: true,
          saleId: true,
          rating: true,
          comment: true,
          response: true,
          respondedAt: true,
          verifiedPurchase: true,
          createdAt: true,
          user: { select: { name: true, id: true } },
          sale: { select: { id: true, title: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.review.count({
        where: {
          sale: { organizerId }
        }
      }),
    ]);

    return res.json({ reviews, total, page, pages: Math.ceil(total / limit) });
  } catch (error) {
    console.error('Get organizer all reviews error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};

// GET /api/reviews/organizer/me — authenticated organizer, reviews for their own sales (no organizerId param needed)
export const getMyOrganizerReviews = async (req: AuthRequest, res: Response) => {
  try {
    const page = Math.max(1, parseInt(String(req.query.page || '1')));
    const limit = Math.min(50, parseInt(String(req.query.limit || '10')));
    const skip = (page - 1) * limit;

    const organizer = await prisma.organizer.findUnique({ where: { userId: req.user!.id } });
    if (!organizer) return res.status(403).json({ error: 'Not an organizer' });

    const [reviews, total] = await Promise.all([
      prisma.review.findMany({
        where: { sale: { organizerId: organizer.id } },
        select: {
          id: true,
          userId: true,
          saleId: true,
          rating: true,
          comment: true,
          response: true,
          respondedAt: true,
          verifiedPurchase: true,
          createdAt: true,
          user: { select: { name: true, id: true } },
          sale: { select: { id: true, title: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
      prisma.review.count({ where: { sale: { organizerId: organizer.id } } }),
    ]);

    return res.json({ reviews, total, page, pages: Math.ceil(total / limit) });
  } catch (error) {
    console.error('Get my organizer reviews error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};

// PATCH /api/reviews/:reviewId/respond — Organizer responds to a review
export const respondToReview = async (req: AuthRequest, res: Response) => {
  try {
    const { reviewId } = req.params;
    const { response } = req.body;

    if (!response || response.trim().length === 0) {
      return res.status(400).json({ error: 'Response text is required' });
    }

    // Get the organizer record for this user
    const organizer = await prisma.organizer.findUnique({
      where: { userId: req.user!.id }
    });
    if (!organizer) {
      return res.status(403).json({ error: 'Not an organizer' });
    }

    // Find the review and verify it belongs to one of this organizer's sales
    const review = await prisma.review.findUnique({
      where: { id: reviewId },
      include: { sale: true }
    });
    if (!review) {
      return res.status(404).json({ error: 'Review not found' });
    }
    if (review.sale?.organizerId !== organizer.id) {
      return res.status(403).json({ error: 'Not your review to respond to' });
    }

    // Update response + timestamp
    const updated = await prisma.review.update({
      where: { id: reviewId },
      data: {
        response: response.trim(),
        respondedAt: new Date()
      },
      include: {
        user: { select: { name: true, id: true } },
        sale: { select: { id: true, title: true, organizerId: true } }
      }
    });

    // Wave 2B: Update shopperRating (fire-and-forget)
    recalculateShopperRating(updated.sale.organizerId).catch((err) => {
      console.error('[reviewController] Error updating shopperRating after response:', err);
    });

    return res.json(updated);
  } catch (error) {
    console.error('Respond to review error:', error);
    return res.status(500).json({ message: 'Server error.' });
  }
};
