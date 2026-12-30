import { Response } from 'express';
import { AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { MAX_RETURN_REASON, listOrganizerReturns, requestReturn, resolveReturn } from '../services/returnService';

export const requestReturnHandler = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { purchaseId, reason } = req.body ?? {};

    if (typeof purchaseId !== 'string' || typeof reason !== 'string' || !purchaseId || !reason.trim()) {
      return res.status(400).json({ message: 'purchaseId and reason are required' });
    }
    if (reason.trim().length > MAX_RETURN_REASON) {
      return res.status(400).json({ message: `Please keep the reason under ${MAX_RETURN_REASON} characters.` });
    }

    const result = await requestReturn(purchaseId, reason.trim(), req.user.id);

    if (!result.ok) {
      const { code } = result.refusal;
      const status = code === 'PURCHASE_NOT_FOUND' ? 404 : code === 'RETURN_ALREADY_REQUESTED' || code === 'RETURN_ALREADY_APPROVED' ? 409 : 400;
      return res.status(status).json(result.refusal);
    }

    res.status(201).json({ returnRequest: result.returnRequest });
  } catch (error) {
    console.error('requestReturn error:', error);
    res.status(500).json({ message: 'Failed to create return request' });
  }
};

/** The caller's own organizer, or undefined after a refusal was sent. The Orders page and its refunds are the owner's alone. */
const ownOrganizer = async (req: AuthRequest, res: Response) => {
  const hasOrganizerRole = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
  if (!req.user || !hasOrganizerRole) {
    res.status(403).json({ message: 'Organizer access required' });
    return;
  }
  const organizer = await prisma.organizer.findUnique({ where: { userId: req.user.id }, select: { id: true } });
  if (!organizer) res.status(404).json({ message: 'Organizer profile not found' });
  return organizer ?? undefined;
};

export const resolveReturnHandler = async (req: AuthRequest, res: Response) => {
  try {
    const organizer = await ownOrganizer(req, res);
    if (!organizer) return;

    const status = req.body?.status;
    if (status !== 'APPROVED' && status !== 'DENIED') {
      return res.status(400).json({ message: 'status must be APPROVED or DENIED' });
    }
    if (!/^[1-9]\d{0,8}$/.test(req.params.id)) {
      return res.status(404).json({ message: 'Return request not found' });
    }

    const result = await resolveReturn(Number(req.params.id), status, organizer.id);
    if (!result.ok) return res.status(result.status).json({ message: result.message });

    res.json({ message: status === 'APPROVED' ? 'Return approved' : 'Return declined' });
  } catch (error) {
    console.error('resolveReturn error:', error);
    res.status(500).json({ message: 'Failed to resolve return request' });
  }
};

export const getOrganizerReturns = async (req: AuthRequest, res: Response) => {
  try {
    const organizer = await ownOrganizer(req, res);
    if (!organizer) return;
    res.json(await listOrganizerReturns(organizer.id));
  } catch (error) {
    console.error('getOrganizerReturns error:', error);
    res.status(500).json({ message: 'Failed to fetch return requests' });
  }
};

export const getReturnRequests = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Get return requests for user's purchases
    const returnRequests = await prisma.returnRequest.findMany({
      where: {
        purchase: {
          userId: req.user.id,
        },
      },
      include: {
        purchase: {
          select: {
            id: true,
            amount: true,
            status: true,
            createdAt: true,
            item: {
              select: {
                id: true,
                title: true,
              },
            },
          },
        },
      },
      orderBy: {
        requestedAt: 'desc',
      },
    });

    res.json({ returnRequests });
  } catch (error) {
    console.error('getReturnRequests error:', error);
    res.status(500).json({ message: 'Failed to fetch return requests' });
  }
};
