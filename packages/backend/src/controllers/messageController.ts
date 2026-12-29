import { Response } from 'express';
import { isItemEmbargoedForViewer } from '../lib/saleLocationPrivacy';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middleware/auth';
import { createNotification } from '../lib/notificationService';
import { notifyNewMessage } from '../services/messageEmailService';

// GET /api/messages — list all conversations for the current user
export const getConversations = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });

    const userId = req.user.id;
    const isOrganizer = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isShopper = req.user?.roles?.includes('USER') || req.user?.role === 'USER';

    let conversations: any[] = [];

    // If user has ORGANIZER role, fetch organizer conversations
    if (isOrganizer) {
      const organizer = await prisma.organizer.findUnique({ where: { userId } });
      if (organizer) {
        const organizerConvs = await prisma.conversation.findMany({
          where: { organizerId: organizer.id },
          include: {
            shopperUser: { select: { id: true, name: true } },
            sale: { select: { id: true, title: true } },
            messages: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              include: { item: { select: { id: true, title: true } } }, // ADR-097
            },
            _count: { select: { messages: { where: { isRead: false, senderId: { not: userId } } } } },
          },
          orderBy: { lastMessageAt: 'desc' },
          take: 100, // M2: inbox hard cap — prevents memory spike for high-volume organizers
        });
        // Tag conversations with role context
        conversations.push(
          ...organizerConvs.map((c: any) => ({ ...c, roleContext: 'organizer' as const }))
        );
      }
    }

    // If user has USER (shopper) role, fetch shopper conversations
    if (isShopper) {
      const shopperConvs = await prisma.conversation.findMany({
        where: { shopperUserId: userId },
        include: {
          organizer: {
            select: { id: true, businessName: true, userId: true },
          },
          sale: { select: { id: true, title: true } },
          messages: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            include: { item: { select: { id: true, title: true } } }, // ADR-097
          },
          _count: { select: { messages: { where: { isRead: false, senderId: { not: userId } } } } },
        },
        orderBy: { lastMessageAt: 'desc' },
        take: 100, // M2: inbox hard cap — prevents memory spike for shoppers with many threads
      });
      // Tag conversations with role context
      conversations.push(
        ...shopperConvs.map((c: any) => ({ ...c, roleContext: 'shopper' as const }))
      );
    }

    // For dual-role users, merge and deduplicate conversations (unlikely to be duplicates but safe to sort)
    // Sort by lastMessageAt descending
    conversations.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
    // Take first 100 to maintain hard cap
    conversations = conversations.slice(0, 100);

    res.json(conversations);
  } catch (error) {
    console.error('[messages] getConversations error:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// GET /api/messages/:conversationId — get all messages in a thread
export const getThread = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });

    const { conversationId } = req.params;
    const userId = req.user.id;

    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        shopperUser: { select: { id: true, name: true } },
        organizer: { select: { id: true, businessName: true, userId: true } },
        sale: { select: { id: true, title: true } },
      },
    });

    if (!conversation) return res.status(404).json({ message: 'Conversation not found' });

    // Access check: user must be shopper or organizer in this conversation
    const isOrganizer = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const ownedByUser = isOrganizer
      ? conversation.organizer.userId === userId
      : conversation.shopperUserId === userId;

    if (!ownedByUser) return res.status(403).json({ message: 'Access denied' });

    const messages = await prisma.message.findMany({
      where: { conversationId },
      include: {
        sender: { select: { id: true, name: true } },
        item: { select: { id: true, title: true } }, // ADR-097
      },
      orderBy: { createdAt: 'asc' },
      take: 200, // M1: cap thread history — prevents runaway queries on long threads
    });

    // Mark unread messages from the other party as read
    await prisma.message.updateMany({
      where: {
        conversationId,
        senderId: { not: userId },
        isRead: false,
      },
      data: { isRead: true },
    });

    res.json({ conversation, messages });
  } catch (error) {
    console.error('[messages] getThread error:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// POST /api/messages — start or continue a conversation
export const sendMessage = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });

    const userId = req.user.id;
    const { organizerId, saleId, itemId, body } = req.body;

    if (!organizerId || !body?.trim()) {
      return res.status(400).json({ message: 'organizerId and body are required' });
    }

    // Guard: reject messages to unmanaged listings BEFORE creating any records
    if (saleId) {
      const sale = await prisma.sale.findUnique({
        where: { id: saleId },
        select: { id: true, sourceName: true, organizer: { select: { isUnmanagedListing: true } } },
      });
      if (sale?.sourceName != null && sale?.organizer?.isUnmanagedListing) {
        return res.status(403).json({
          message: 'This listing is not yet claimed by an organizer. Try one of our verified organizer sales.',
          code: 'UNMANAGED_LISTING',
        });
      }
    }

    // ADR-097: if an itemId was supplied, confirm it belongs to the sale being messaged
    // about BEFORE creating any records — defense against a client sending an itemId
    // from an unrelated sale (IDOR mitigation, CLAUDE.md §9 Security-QA Gate).
    //
    // findasale-hacker fix (2026-07-29, ADR-097 security review): the comparison used
    // to be gated behind `saleId && ...`, so a client that simply OMITTED saleId from
    // the request body made that expression short-circuit to false, skipping the
    // mismatch check entirely and letting an itemId from ANY unrelated sale/organizer
    // through. The check must run unconditionally, comparing against the resolved
    // (possibly-null) saleId with strict equality so an item with no sale (saleId:
    // null, e.g. an unsold inventory item) only matches a request that also has no
    // saleId — never a wildcard.
    if (itemId) {
      const item = await prisma.item.findUnique({
        where: { id: itemId },
        select: { saleId: true, rarity: true, createdAt: true, earlyAccessUntil: true, isLegendary: true, legendaryVisibleAt: true },
      });
      // An item the sender cannot see yet is rejected like a wrong one: the reply would echo its title.
      if (!item || item.saleId !== (saleId ?? null) || isItemEmbargoedForViewer(item, req.user)) {
        return res.status(400).json({ message: 'Invalid item for this sale.' });
      }
    }

    // Find existing conversation — upsert cannot be used here because Prisma 5's
    // compound unique input requires saleId: string (non-nullable), but saleId is
    // optional. Passing null throws PrismaClientValidationError at runtime.
    const existing = await prisma.conversation.findFirst({
      where: {
        shopperUserId: userId,
        organizerId,
        saleId: saleId ?? null,
      },
    });

    // Wrap conversation upsert + message creation in a transaction so an orphaned
    // Conversation is never left behind if message insertion fails.
    const [conversation, message] = await prisma.$transaction(async (tx) => {
      const conv = existing
        ? await tx.conversation.update({
            where: { id: existing.id },
            data: { lastMessageAt: new Date() },
          })
        : await tx.conversation.create({
            data: {
              shopperUserId: userId,
              organizerId,
              saleId: saleId ?? null,
              lastMessageAt: new Date(),
            },
          });

      const msg = await tx.message.create({
        data: {
          conversationId: conv.id,
          senderId: userId,
          itemId: itemId ?? null, // ADR-097
          body: body.trim(),
        },
        include: {
          sender: { select: { id: true, name: true } },
          item: { select: { id: true, title: true } }, // ADR-097
        },
      });

      return [conv, msg] as const;
    });

    // Notify the organizer of the new message (fire-and-forget)
    const organizer = await prisma.organizer.findUnique({
      where: { id: organizerId },
      select: { userId: true },
    });
    if (organizer) {
      createNotification({
        userId: organizer.userId,
        type: 'message',
        title: `New message from ${message.sender?.name ?? 'a shopper'}`,
        body: message.body.substring(0, 100),
        link: `/messages/${conversation.id}`,
      }).catch(() => {});
    }

    // Branded email notification (Resend rail, independent of Gmail suspension) --
    // was defined in messageEmailService.ts but never wired up; createNotification
    // above only writes the in-app bell notification unless sendEmail:true is passed.
    notifyNewMessage(conversation.id, message.id).catch(() => {});

    res.status(201).json({ conversation, message });
  } catch (error) {
    console.error('[messages] sendMessage error:', error);
    res.status(500).json({ message: 'Failed to send message. Please try again.' });
  }
};

// POST /api/messages/:conversationId/reply — organizer or shopper replies in thread
export const replyInThread = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });

    const { conversationId } = req.params;
    const { body, itemId } = req.body;
    const userId = req.user.id;

    if (!body?.trim()) return res.status(400).json({ message: 'body is required' });

    const conversation = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: { organizer: { select: { userId: true } } },
    });

    if (!conversation) return res.status(404).json({ message: 'Conversation not found' });

    const isOrganizer = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const ownedByUser = isOrganizer
      ? conversation.organizer.userId === userId
      : conversation.shopperUserId === userId;

    if (!ownedByUser) return res.status(403).json({ message: 'Access denied' });

    // ADR-097 (findasale-hacker fix 2026-07-29, security review): replyInThread accepted
    // a client-supplied itemId with NO validation whatsoever — either party in an
    // existing conversation could attach any itemId in the system, including items
    // belonging to a completely unrelated sale/organizer, or private/unpublished items.
    // Mirror sendMessage's IDOR check, but derive the authoritative saleId from the
    // conversation record itself (server-side), never from client input.
    if (itemId) {
      const item = await prisma.item.findUnique({
        where: { id: itemId },
        select: { saleId: true },
      });
      if (!item || item.saleId !== (conversation.saleId ?? null)) {
        return res.status(400).json({ message: 'Invalid item for this conversation.' });
      }
    }

    const [message] = await prisma.$transaction([
      prisma.message.create({
        data: {
          conversationId,
          senderId: userId,
          itemId: itemId ?? null, // ADR-097
          body: body.trim(),
        },
        include: {
          sender: { select: { id: true, name: true } },
          item: { select: { id: true, title: true } }, // ADR-097
        },
      }),
      prisma.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: new Date() },
      }),
    ]);

    // Notify the recipient of the new message
    const recipientId = isOrganizer ? conversation.shopperUserId : conversation.organizer.userId;
    createNotification({
      userId: recipientId,
      type: 'message',
      title: 'New message from ' + (message.sender?.name ?? 'a shopper'),
      body: message.body.substring(0, 100),
      link: `/messages/${conversationId}`,
    }).catch(() => {});

    // Branded email notification (Resend rail) -- see note in sendMessage above.
    notifyNewMessage(conversationId, message.id).catch(() => {});

    res.status(201).json(message);
  } catch (error) {
    console.error('[messages] replyInThread error:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// GET /api/messages/unread-count — total unread across all conversations
export const getUnreadCount = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });

    const userId = req.user.id;
    const isOrganizer = req.user?.roles?.includes('ORGANIZER') || req.user?.role === 'ORGANIZER';
    const isShopper = req.user?.roles?.includes('USER') || req.user?.role === 'USER';

    let conversationIds: string[] = [];

    if (isOrganizer) {
      const organizer = await prisma.organizer.findUnique({ where: { userId } });
      if (organizer) {
        const conversations = await prisma.conversation.findMany({
          where: { organizerId: organizer.id },
          select: { id: true },
        });
        conversationIds.push(...conversations.map((c: any) => c.id));
      }
    }

    if (isShopper) {
      const conversations = await prisma.conversation.findMany({
        where: { shopperUserId: userId },
        select: { id: true },
      });
      conversationIds.push(...conversations.map((c: any) => c.id));
    }

    // Deduplicate and count unread messages
    const uniqueIds = [...new Set(conversationIds)];
    const count = await prisma.message.count({
      where: { conversationId: { in: uniqueIds }, senderId: { not: userId }, isRead: false },
    });

    res.json({ unread: count });
  } catch (error) {
    console.error('[messages] getUnreadCount error:', error);
    res.status(500).json({ message: 'Server error' });
  }
};
