import { Request, Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { toPublicUgcPhoto, UGC_AUTHOR_SELECT } from '../utils/publicUgcPhoto';
import { awardXp, XP_AWARDS, checkMonthlyXpCap, withUserXpLock } from '../services/xpService';

// D-XP-008: HAUL_POST XP is capped at 4 posts/month. MONTHLY_XP_CAPS.HAUL_POST (60)
// is an XP-total constant (4 posts x 15 XP), not a post-count ceiling — comparing a
// raw post COUNT against it directly under-enforces the cap 15x over. This constant
// is the correct post-count ceiling to compare monthlyCount against.
const MAX_HAUL_POSTS_PER_MONTH = 4; // also the cap on posts that earn the like bonus

/** Likes from other people that earn a post its one-time bonus. */
const HAUL_LIKES_FOR_BONUS = 2;

/**
 * One-time XP for the author once a post has enough likes from OTHER people, on at most 4 posts a calendar month. Likes
 * are counted per person across both like tables, so nobody counts twice and the author never does.
 */
async function awardHaulLikesBonus(photoId: number, authorId: string): Promise<void> {
  const where = { photoId, userId: { not: authorId } };
  const [reactions, likes] = await Promise.all([
    prisma.uGCPhotoReaction.findMany({ where: { ...where, type: 'LIKE' }, select: { userId: true }, take: HAUL_LIKES_FOR_BONUS }),
    prisma.uGCPhotoLike.findMany({ where, select: { userId: true }, take: HAUL_LIKES_FOR_BONUS }),
  ]);
  if (new Set([...reactions, ...likes].map((like) => like.userId)).size < HAUL_LIKES_FOR_BONUS) return;

  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  await withUserXpLock(authorId, async (tx) => {
    const mine = { userId: authorId, type: 'HAUL_POST_LIKES' };
    const alreadyAwarded = await tx.pointsTransaction.findFirst({ where: { ...mine, description: { contains: `(photoId: ${photoId})` } } });
    if (alreadyAwarded) return;
    const thisMonth = await tx.pointsTransaction.count({ where: { ...mine, createdAt: { gte: monthStart } } });
    if (thisMonth >= MAX_HAUL_POSTS_PER_MONTH) return;
    await awardXp(authorId, 'HAUL_POST_LIKES', XP_AWARDS.HAUL_POST_LIKES, {
      description: `Haul post milestone: ${HAUL_LIKES_FOR_BONUS}+ likes on post (photoId: ${photoId})`,
    }, tx);
  });
}

/**
 * GET /api/haul-posts — public trending feed
 * Paginated list of approved haul posts sorted by likes then recency
 */
export const listHaulPosts = async (req: Request, res: Response) => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 50);
    const skip = (page - 1) * limit;

    const hauls = await prisma.uGCPhoto.findMany({
      where: { isHaulPost: true, status: 'APPROVED' },
      orderBy: [
        { bumpedUntil: 'desc' },
        { likesCount: 'desc' },
        { createdAt: 'desc' }
      ],
      skip,
      take: limit,
      include: {
        user: { select: UGC_AUTHOR_SELECT },
        sale: { select: { id: true, title: true } },
      },
    });

    res.json(hauls.map((haul) => toPublicUgcPhoto(haul, (req as AuthRequest).user?.id)));
  } catch (error) {
    console.error('Error listing haul posts:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/haul-posts — create haul post (auth required)
 * Authenticated user creates a new haul post
 */
export const createHaulPost = async (req: AuthRequest, res: Response) => {
  try {
    if (!(req as any).user?.id) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { photoUrl, caption, saleId, linkedItemIds } = req.body;
    if (!photoUrl) {
      return res.status(400).json({ message: 'Photo URL is required' });
    }

    const haul = await prisma.uGCPhoto.create({
      data: {
        userId: (req as any).user.id,
        photoUrl,
        caption: caption?.trim() || null,
        saleId: saleId || null,
        linkedItemIds: linkedItemIds || [],
        isHaulPost: true,
        status: 'APPROVED',
        likesCount: 0,
      },
    });

    // Award XP for haul post — capped at 4/month (D-XP-008)
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);

    const monthlyCount = await prisma.pointsTransaction.count({
      where: {
        userId: (req as any).user.id,
        type: 'HAUL_POST',
        createdAt: { gte: monthStart },
      },
    });

    if (monthlyCount < MAX_HAUL_POSTS_PER_MONTH) {
      await awardXp((req as any).user.id, 'HAUL_POST', XP_AWARDS.HAUL_POST, {
        description: `Haul post created (id: ${haul.id})`,
      }).catch(err => console.error('[HaulPost] XP award failed:', err));
    }

    // Award XP to organizer if haul is linked to their sale
    if (saleId) {
      const sale = await prisma.sale.findUnique({
        where: { id: saleId },
        select: { organizer: { select: { userId: true } } },
      });
      if (sale?.organizer?.userId) {
        // MONTHLY_XP_CAPS.ORG_HAUL_FROM_SALE existed as a constant but was never enforced here — add the gate
        const orgRemaining = await checkMonthlyXpCap(sale.organizer.userId, 'ORG_HAUL_FROM_SALE');
        if (orgRemaining > 0) {
          awardXp(sale.organizer.userId, 'ORG_HAUL_FROM_SALE', XP_AWARDS.ORG_HAUL_FROM_SALE, {
            saleId,
            description: 'Haul published from your sale'
          }).catch(err => console.error('[HaulPost] Organizer XP award failed:', err));
        }
      }
    }

    res.status(201).json(haul);
  } catch (error) {
    console.error('Error creating haul post:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/sales/:saleId/haul-posts — hauls for a specific sale
 * Public endpoint to fetch approved haul posts linked to a sale
 */
export const getSaleHaulPosts = async (req: Request, res: Response) => {
  try {
    const { saleId } = req.params;
    const hauls = await prisma.uGCPhoto.findMany({
      where: { saleId, isHaulPost: true, status: 'APPROVED' },
      orderBy: [
        { bumpedUntil: 'desc' },
        { likesCount: 'desc' },
        { createdAt: 'desc' }
      ],
      include: { user: { select: UGC_AUTHOR_SELECT } },
      take: 100, // P2: bound unbounded public findMany — cap haul posts per sale
    });
    res.json(hauls.map((haul) => toPublicUgcPhoto(haul, (req as AuthRequest).user?.id)));
  } catch (error) {
    console.error('Error fetching sale haul posts:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * POST /api/ugc-photos/:photoId/reactions — add reaction (auth required)
 * Create a reaction (like) on a UGC photo using new UGCPhotoReaction model
 */
export const addReaction = async (req: AuthRequest, res: Response) => {
  try {
    if (!(req as any).user?.id) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const photoId = parseInt(req.params.photoId);
    if (isNaN(photoId)) {
      return res.status(400).json({ message: 'Invalid photo ID' });
    }

    // Check if reaction already exists
    const existing = await prisma.uGCPhotoReaction.findUnique({
      where: { userId_photoId_type: { userId: (req as any).user.id, photoId, type: 'LIKE' } },
    });

    if (existing) {
      return res.status(400).json({ message: 'Already reacted' });
    }

    // Create reaction and increment likesCount in transaction
    await prisma.$transaction([
      prisma.uGCPhotoReaction.create({
        data: { userId: (req as any).user.id, photoId, type: 'LIKE' },
      }),
      prisma.uGCPhoto.update({
        where: { id: photoId },
        data: { likesCount: { increment: 1 } },
      }),
    ]);

    const post = await prisma.uGCPhoto.findUnique({ where: { id: photoId }, select: { userId: true } });
    if (post?.userId) {
      awardHaulLikesBonus(photoId, post.userId).catch((err) => console.error('[HaulPost] HAUL_POST_LIKES XP award failed:', err));
    }

    res.status(201).json({ message: 'Reaction added' });
  } catch (error) {
    console.error('Error adding reaction:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * DELETE /api/ugc-photos/:photoId/reactions — remove reaction (auth required)
 * Remove a reaction (like) from a UGC photo
 */
export const removeReaction = async (req: AuthRequest, res: Response) => {
  try {
    if (!(req as any).user?.id) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const photoId = parseInt(req.params.photoId);
    if (isNaN(photoId)) {
      return res.status(400).json({ message: 'Invalid photo ID' });
    }

    // Check if reaction exists
    const reaction = await prisma.uGCPhotoReaction.findUnique({
      where: { userId_photoId_type: { userId: (req as any).user.id, photoId, type: 'LIKE' } },
    });

    if (!reaction) {
      return res.status(404).json({ message: 'Reaction not found' });
    }

    // Delete reaction and decrement likesCount in transaction
    await prisma.$transaction([
      prisma.uGCPhotoReaction.delete({
        where: { userId_photoId_type: { userId: (req as any).user.id, photoId, type: 'LIKE' } },
      }),
      prisma.uGCPhoto.update({
        where: { id: photoId },
        data: { likesCount: { decrement: 1 } },
      }),
    ]);

    res.json({ message: 'Reaction removed' });
  } catch (error) {
    console.error('Error removing reaction:', error);
    res.status(500).json({ message: 'Server error' });
  }
};
