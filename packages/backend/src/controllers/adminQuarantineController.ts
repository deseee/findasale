/** Admin: what the automatic quarantine has done, and undoing it. Routes are admin-only (routes/admin.ts). */
import type { Response } from 'express';
import { prisma } from '../lib/prisma';
import type { AuthRequest } from '../middleware/auth';
import { isMissingTableError } from '../services/refreshTokenService';
import { releaseQuarantineAction } from '../services/quarantineService';

export const listQuarantine = async (_req: AuthRequest, res: Response) => {
  try {
    const actions = await prisma.quarantineAction.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
    const userIds = [...new Set(actions.flatMap((a) => (a.userId ? [a.userId] : [])))];
    const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } });
    const byId = new Map(users.map((u) => [u.id, u]));
    res.json({ actions: actions.map(({ undo, ...a }) => ({ ...a, user: a.userId ? byId.get(a.userId) ?? null : null })) });
  } catch (err) {
    if (isMissingTableError(err)) return res.json({ actions: [] });
    console.error('[accountWatch] list failed:', err);
    res.status(500).json({ message: 'Failed to load the quarantine list' });
  }
};

export const releaseQuarantine = async (req: AuthRequest, res: Response) => {
  try {
    const released = await releaseQuarantineAction(req.params.id, req.user?.id);
    if (!released) return res.status(404).json({ message: 'Already released, or not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('[accountWatch] release failed:', err);
    res.status(500).json({ message: 'Failed to release' });
  }
};
