import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import { isPublicItem } from '../helpers/itemQueries';
import { isItemEmbargoedForViewer } from '../lib/saleLocationPrivacy';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { suppressionService } from '../services/suppressionService';
import { publicShopperLabel } from '../utils/publicDisplayName';
import { escapeHtml, sanitizeHeaderText } from '../utils/htmlEscape';
import { maskEmail, safeErrorForLog } from '../utils/logMask';

/** A refusal decided inside a transaction: thrown to roll it back, answered as { message }. */
class PoolRefusal extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Pools still in play: an OPEN pool past its end date counts as closed. */
const activePoolWhere = (now: Date = new Date()) => ({
  OR: [{ status: 'FILLED' }, { status: 'OPEN', expiresAt: { gt: now } }],
});

/** Shoppers pool only for a published item in a published sale. */
const isPoolableItem = (item: any): boolean =>
  isPublicItem(item) && !item.deletedAt && item.sale?.status === 'PUBLISHED' && !item.sale?.deletedAt;

/**
 * Pool mail goes out as 'bulk' (lib/transactionalEmailService.ts): it stops when the day's bulk budget is used up, so
 * password resets and receipts always have room. Never throws, and one recipient's failure doesn't stop the next.
 */
async function sendPoolEmail(to: string, subject: string, jobName: string, html: string): Promise<void> {
  try {
    if (await suppressionService.isSuppressed(to)) {
      console.log(`[buyingPool] Skipping suppressed recipient: ${maskEmail(to)}`);
      return;
    }
    const result = await transactionalEmailService.emails.send({
      from: process.env.RESEND_FROM_EMAIL || 'FindA.Sale <noreply@finda.sale>',
      to,
      subject,
      jobName,
      category: 'bulk',
      html,
    });
    if (result && !result.sent) console.warn(`[buyingPool] ${jobName} not sent to ${maskEmail(to)}: ${result.reason}`);
  } catch (err) {
    console.warn(`[buyingPool] ${jobName} failed for ${maskEmail(to)}: ${safeErrorForLog(err)}`);
  }
}

// Create a new buying pool for an item
export const createPool = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { itemId } = req.body;

    if (!itemId) {
      return res.status(400).json({ message: 'itemId is required' });
    }

    // Fetch the item to get its price and sale info
    const item = await prisma.item.findUnique({
      where: { id: itemId },
      include: { sale: { include: { organizer: { include: { user: { select: { email: true, name: true } } } } } } },
    });

    if (!item) {
      return res.status(404).json({ message: 'Item not found' });
    }

    // 2026-10-13: an early-access / embargoed item does not exist yet for a viewer without access
    // (the response would reveal its title and price). The item's own organizer and admins are exempt.
    const isItemOrganizer = Boolean(item.sale?.organizer?.userId && item.sale.organizer.userId === req.user.id);
    const isAdminViewer = req.user?.role === 'ADMIN' || req.user?.roles?.includes?.('ADMIN');
    if (!isItemOrganizer && !isAdminViewer && isItemEmbargoedForViewer(item, req.user)) {
      return res.status(404).json({ message: 'Item not found' });
    }

    if (!isPoolableItem(item)) {
      return res.status(404).json({ message: 'Item not found' });
    }

    if (!item.price || item.price <= 0) {
      return res.status(400).json({ message: 'Item must have a valid price' });
    }

    if (item.status !== 'AVAILABLE') {
      return res.status(400).json({ message: 'Item is not available' });
    }

    if (item.sale?.sourceName != null && item.sale?.organizer?.isUnmanagedListing) {
      return res.status(403).json({ message: 'Buying pools are not available for unclaimed listings.', code: 'UNMANAGED_LISTING' });
    }

    // Convert price (dollars) to cents for targetAmount
    const targetAmount = Math.round(item.price * 100);

    // Create pool that expires in 7 days
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    const userId = req.user.id;
    const pool = await prisma.$transaction(async (tx) => {
      // One at a time per item, so two requests can't both find no pool and make one each.
      await tx.$queryRaw`SELECT "id" FROM "Item" WHERE "id" = ${itemId} FOR UPDATE`;
      const existingPool = await tx.buyingPool.findFirst({ where: { itemId, ...activePoolWhere() }, select: { id: true } });
      if (existingPool) throw new PoolRefusal(400, 'A buying pool already exists for this item');
      return tx.buyingPool.create({
        data: {
          itemId,
          creatorId: userId,
          targetAmount,
          status: 'OPEN',
          expiresAt,
        },
        include: {
          creator: { select: { id: true, name: true, email: true } },
          item: { select: { id: true, title: true, price: true } },
          participants: {
            select: { id: true, userId: true, pledgeAmount: true, joinedAt: true },
          },
        },
      });
    });

    res.status(201).json({
      message: 'Buying pool created',
      pool: {
        ...pool,
        totalPledged: 0,
        participantCount: 0,
      },
    });
  } catch (error) {
    if (error instanceof PoolRefusal) return res.status(error.status).json({ message: error.message });
    console.error('Create pool error:', error);
    res.status(500).json({ message: 'Server error while creating pool' });
  }
};

// Join an existing pool with a pledge amount
export const joinPool = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { poolId, pledgeAmount } = req.body;

    if (!poolId || pledgeAmount === undefined) {
      return res.status(400).json({ message: 'poolId and pledgeAmount are required' });
    }

    // To cents first: a fraction of a cent is no pledge.
    const pledgeAmountCents = Math.round(Number(pledgeAmount) * 100);
    if (!Number.isFinite(pledgeAmountCents) || pledgeAmountCents <= 0) {
      return res.status(400).json({ message: 'pledgeAmount must be positive' });
    }

    const userId = req.user.id;
    const { pool, participant, newTotal, newStatus, participantCount } = await prisma.$transaction(async (tx) => {
      // One at a time per pool, so pledges that arrive together can't pass the target. Read the pool after the lock.
      await tx.$queryRaw`SELECT "id" FROM "BuyingPool" WHERE "id" = ${poolId} FOR UPDATE`;
      const pool = await tx.buyingPool.findUnique({
        where: { id: poolId },
        include: {
          item: { include: { sale: { include: { organizer: { include: { user: { select: { email: true, name: true } } } } } } } },
          participants: { select: { id: true, userId: true, pledgeAmount: true } },
        },
      });

      if (!pool) throw new PoolRefusal(404, 'Pool not found');
      if (pool.status === 'CANCELLED') throw new PoolRefusal(400, 'This pool has been cancelled');
      if (pool.status === 'COMPLETED') throw new PoolRefusal(400, 'This pool has been completed');
      if (pool.status === 'FILLED') throw new PoolRefusal(400, 'This pool is already full');
      if (new Date() > pool.expiresAt) throw new PoolRefusal(400, 'This pool has expired');
      if (!isPoolableItem(pool.item) || pool.item.status !== 'AVAILABLE') throw new PoolRefusal(400, 'Item is not available');
      if (pool.participants.some((p) => p.userId === userId)) {
        throw new PoolRefusal(400, 'You are already a participant in this pool');
      }

      const pledgedBefore = pool.participants.reduce((sum, p) => sum + p.pledgeAmount, 0);
      const newTotal = pledgedBefore + pledgeAmountCents;
      if (newTotal > pool.targetAmount) {
        throw new PoolRefusal(400, `Pledge amount exceeds remaining target. Maximum: $${((pool.targetAmount - pledgedBefore) / 100).toFixed(2)}`);
      }
      const filled = newTotal >= pool.targetAmount;
      if (filled && userId === pool.creatorId && pool.participants.length === 0) {
        throw new PoolRefusal(400, 'A pool needs at least one other shopper. Pledge less than the full price.');
      }

      const participant = await tx.poolParticipant.create({
        data: { poolId, userId, pledgeAmount: pledgeAmountCents },
        include: { user: { select: { id: true, name: true, email: true } } },
      });
      if (filled) {
        await tx.buyingPool.update({ where: { id: poolId }, data: { status: 'FILLED', updatedAt: new Date() } });
      }
      return { pool, participant, newTotal, newStatus: filled ? 'FILLED' : pool.status, participantCount: pool.participants.length + 1 };
    });

    // The transaction above lets exactly one pledge fill a pool, so the organizer is told once.
    const organizerUser = pool.item.sale?.organizer?.user;
    if (newStatus === 'FILLED' && organizerUser?.email) {
      const itemTitle = pool.item.title;
      await sendPoolEmail(
        organizerUser.email,
        `Buying Pool Filled: ${sanitizeHeaderText(itemTitle)}`,
        'buyingPoolFilled',
        `
              <h2>Pool Filled!</h2>
              <p>Hi ${escapeHtml(organizerUser.name)},</p>
              <p>A buying pool for <strong>${escapeHtml(itemTitle)}</strong> has reached its target amount of $${(pool.targetAmount / 100).toFixed(2)}.</p>
              <p><strong>${participantCount}</strong> shoppers have pledged together to purchase this item.</p>
              <p>Please coordinate with the group to finalize the sale.</p>
              <p>Best regards,<br>FindA.Sale Team</p>
            `,
      );
    }

    res.status(201).json({
      message: newStatus === 'FILLED' ? 'Pool filled! Participants notified.' : 'Joined pool successfully',
      participant,
      pool: {
        id: poolId,
        status: newStatus,
        totalPledged: newTotal,
        targetAmount: pool.targetAmount,
        participantCount,
      },
    });
  } catch (error) {
    if (error instanceof PoolRefusal) return res.status(error.status).json({ message: error.message });
    console.error('Join pool error:', error);
    res.status(500).json({ message: 'Server error while joining pool' });
  }
};

// Get all active pools for an item
// Public answer: totals and counts, the creator by the shared public-name rule, and whether the signed-in viewer is
// already in the pool. No account ids, and the individual pledges stay private.
export const getPoolsForItem = async (req: AuthRequest, res: Response) => {
  try {
    const { itemId } = req.params;

    if (!itemId) {
      return res.status(400).json({ message: 'itemId is required' });
    }

    const pools = await prisma.buyingPool.findMany({
      where: {
        itemId,
        ...activePoolWhere(), // an expired pool is closed, so the item page offers a new one
      },
      include: {
        creator: { select: { name: true, notificationPrefs: true } },
        participants: {
          select: { userId: true, pledgeAmount: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const viewerId = req.user?.id;
    const poolsWithCalcFields = pools.map(({ creatorId, creator, participants, ...pool }) => {
      const totalPledged = participants.reduce((sum, p) => sum + p.pledgeAmount, 0);
      return {
        ...pool,
        creator: { name: publicShopperLabel(creator?.name, creator?.notificationPrefs) },
        totalPledged,
        percentageToTarget: Math.round((totalPledged / pool.targetAmount) * 100),
        participantCount: participants.length,
        viewerIsCreator: Boolean(viewerId && creatorId === viewerId),
        viewerHasJoined: Boolean(viewerId && participants.some(p => p.userId === viewerId)),
      };
    });

    res.json({ pools: poolsWithCalcFields });
  } catch (error) {
    console.error('Get pools for item error:', error);
    res.status(500).json({ message: 'Server error while fetching pools' });
  }
};

// Cancel a pool (creator or organizer only)
export const cancelPool = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { poolId } = req.params;

    if (!poolId) {
      return res.status(400).json({ message: 'poolId is required' });
    }

    const pool = await prisma.buyingPool.findUnique({
      where: { id: poolId },
      include: {
        creator: { select: { id: true } },
        item: { select: { id: true, title: true, sale: { include: { organizer: { include: { user: { select: { id: true, email: true, name: true } } } } } } } },
      },
    });

    if (!pool) {
      return res.status(404).json({ message: 'Pool not found' });
    }

    // Check authorization: only creator or organizer can cancel
    const isCreator = pool.creator.id === req.user.id;
    const isOrganizerOwner = pool.item.sale?.organizer?.user?.id === req.user.id;

    if (!isCreator && !isOrganizerOwner) {
      return res.status(403).json({ message: 'Only the pool creator or organizer can cancel' });
    }

    // Only a pool still open or filled can be cancelled, and only one request can do it, so mail goes out once.
    const cancelled = await prisma.buyingPool.updateMany({
      where: { id: poolId, status: { in: ['OPEN', 'FILLED'] } },
      data: { status: 'CANCELLED', updatedAt: new Date() },
    });
    if (cancelled.count === 0) {
      return res.status(409).json({ message: 'This pool is already closed' });
    }

    // Read after the change: nobody can join any more. A failure here must not fail the cancellation.
    const participants = await prisma.poolParticipant
      .findMany({ where: { poolId }, select: { pledgeAmount: true, user: { select: { email: true, name: true } } } })
      .catch((err) => {
        console.warn(`[buyingPool] could not load participants of a cancelled pool: ${safeErrorForLog(err)}`);
        return [];
      });
    for (const participant of participants) {
      if (!participant.user?.email) continue;
      await sendPoolEmail(
        participant.user.email,
        `Buying Pool Cancelled: ${sanitizeHeaderText(pool.item.title)}`,
        'buyingPoolCancelled',
        `
              <h2>Pool Cancelled</h2>
              <p>Hi ${escapeHtml(participant.user.name)},</p>
              <p>The buying pool for <strong>${escapeHtml(pool.item.title)}</strong> has been cancelled.</p>
              <p>Your pledge of $${(participant.pledgeAmount / 100).toFixed(2)} has been released.</p>
              <p>Best regards,<br>FindA.Sale Team</p>
            `,
      );
    }

    res.json({ message: 'Pool cancelled successfully' });
  } catch (error) {
    console.error('Cancel pool error:', error);
    res.status(500).json({ message: 'Server error while cancelling pool' });
  }
};
