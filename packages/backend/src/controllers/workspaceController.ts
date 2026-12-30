import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { Prisma, WorkspaceRole } from '@prisma/client';
import * as Sentry from '@sentry/node';
import { AuthRequest } from '../middleware/auth';
import type { WorkspaceAuthRequest } from '../middleware/workspaceAuth';
import { TIER_LIMITS } from '../constants/tierLimits';
import { TASK_TEMPLATES } from '../utils/taskTemplates';
import { transactionalEmailService } from '../lib/transactionalEmailService';
import { chargeStoredCard, computeSeatQuote, friendlyChargeFailureMessage, unconfirmedBillingMessage } from '../services/squareBillingService';
import { escapeHtml, sanitizeHeaderText } from '../utils/htmlEscape';
import { maskEmail } from '../utils/logMask';
import { saleBelongsToOrganizer } from '../lib/workspaceSales';
import { claimBillingCharge, completeBillingCharge, failBillingCharge, noteUnansweredCharge, UNANSWERED_PREFIX } from '../services/organizerBillingLedger';
import { saleDateFields } from '../utils/saleTimeZone';
import { WAITING_PAYOUT_ACCOUNT_SELECT } from '../utils/consignorSquareStatus';

// Joining a workspace needs an address the person has shown is theirs.
const VERIFY_EMAIL_FIRST = {
  code: 'EMAIL_NOT_VERIFIED',
  message: 'Please verify your email address first, then accept the invite.',
};

export const createWorkspace = async (req: AuthRequest, res: Response) => {
  try {
    const { name } = req.body;
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId) return res.status(401).json({ message: 'Unauthorized' });
    if (!name || typeof name !== 'string' || name.trim().length === 0)
      return res.status(400).json({ message: 'Workspace name is required' });
    const organizer = await prisma.organizer.findUnique({
      where: { id: organizerId },
      select: { subscriptionTier: true, workspace: true },
    });
    if (!organizer) return res.status(404).json({ message: 'Organizer not found' });
    if (organizer.subscriptionTier !== 'TEAMS') return res.status(403).json({ message: 'TEAMS tier required' });
    if (organizer.workspace) return res.status(400).json({ message: 'Workspace already exists' });
    const slug = name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').substring(0, 50);
    let finalSlug = slug;
    let counter = 0;
    while (true) {
      const existing = await prisma.organizerWorkspace.findUnique({ where: { slug: finalSlug } });
      if (!existing) break;
      counter++;
      finalSlug = `${slug}-${counter}`;
    }
    const workspace = await prisma.organizerWorkspace.create({ data: { name, slug: finalSlug, ownerId: organizerId } });
    // Auto-add owner as OWNER member so workspace middleware grants access
    await prisma.workspaceMember.create({
      data: { workspaceId: workspace.id, organizerId, role: 'OWNER', acceptedAt: new Date() },
    });
    return res.status(201).json(workspace);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error creating workspace:', error);
    return res.status(500).json({ message: 'Failed to create workspace' });
  }
};

export const getMyWorkspace = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    const organizerId = req.user?.organizerProfile?.id;

    // Common include pattern for workspace queries
    const workspaceInclude = {
      owner: {
        select: {
          id: true,
          businessName: true,
          user: { select: { id: true, name: true, email: true } }
        }
      },
      members: {
        include: {
          organizer: { select: { id: true, businessName: true, profilePhoto: true, user: { select: { email: true } } } },
        },
      },
    };

    // Ownership is inherently organizer-based, so this branch only applies when an organizer profile exists.
    let workspace = organizerId
      ? await prisma.organizerWorkspace.findUnique({
          where: { ownerId: organizerId },
          include: workspaceInclude,
        })
      : null;

    // If not owner, check if user is a member of a workspace (membership can be keyed by
    // organizerId OR userId - see WorkspaceMember schema / requireWorkspaceMember middleware).
    if (!workspace) {
      const membership = await prisma.workspaceMember.findFirst({
        where: {
          acceptedAt: { not: null },
          graceRemovedAt: null, // access that ended with the plan stays off until it is restored; the owner is found above
          OR: [
            ...(organizerId ? [{ organizerId }] : []),
            { userId: req.user.id },
          ],
        },
        include: {
          workspace: {
            include: workspaceInclude,
          },
        },
      });
      if (membership) workspace = membership.workspace;
    }

    if (!workspace) return res.status(404).json({ message: 'No workspace found' });
    const response = { ...workspace, ownerUserId: workspace.owner?.user?.id || null };
    return res.json(response);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error fetching workspace:', error);
    return res.status(500).json({ message: 'Failed to fetch workspace' });
  }
};

export const inviteMember = async (req: AuthRequest, res: Response) => {
  try {
    const { email, role } = req.body;
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId) return res.status(401).json({ message: 'Unauthorized' });
    if (!email || typeof email !== 'string') return res.status(400).json({ message: 'Email is required' });
    if (!role || !['OWNER', 'ADMIN', 'MANAGER', 'MEMBER', 'VIEWER'].includes(role)) return res.status(400).json({ message: 'Invalid role' });

    const workspace = await prisma.organizerWorkspace.findUnique({ where: { ownerId: organizerId } });
    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });

    const requester = await prisma.workspaceMember.findFirst({ where: { workspaceId: workspace.id, organizerId } });
    const isOwner = workspace.ownerId === organizerId;
    const isAdmin = requester && requester.role === 'ADMIN';
    if (!isOwner && !isAdmin) return res.status(403).json({ message: 'Insufficient permissions' });

    // Check member capacity (count pending invites + accepted members)
    const ownerOrganizer = await prisma.organizer.findUnique({ where: { id: organizerId }, select: { isEnterpriseAccount: true } });
    if (!ownerOrganizer?.isEnterpriseAccount) {
      const memberCount = await prisma.workspaceMember.count({ where: { workspaceId: workspace.id } });
      const inviteCount = await prisma.workspaceInvite.count({ where: { workspaceId: workspace.id } });
      // ADR-teams-extra-seat-billing-square-fix-2026-10-10: WorkspaceSettings.maxMembers is the
      // real, purchasable cap (base 5 + any $20/mo extra seats bought via addTeamSeat). The
      // TIER_LIMITS constant is kept only as a defensive floor -- nothing should ever set
      // maxMembers below it, but this guards against it anyway.
      const workspaceSettings = await prisma.workspaceSettings.findUnique({ where: { workspaceId: workspace.id }, select: { maxMembers: true } });
      const maxMembers = Math.max(TIER_LIMITS.TEAMS.maxTeamMembers, workspaceSettings?.maxMembers ?? TIER_LIMITS.TEAMS.maxTeamMembers);
      if (memberCount + inviteCount + 1 > maxMembers) {
        return res.status(403).json({ message: `Team member limit (${maxMembers}) reached. Add more seats ($20/mo each) or upgrade to Enterprise for unlimited members.`, code: 'MEMBER_CAP_EXCEEDED', limit: maxMembers, current: memberCount + inviteCount + 1 });
      }
    }

    // Check if already invited or member
    const existingUser = await prisma.user.findUnique({ where: { email }, include: { organizer: { select: { id: true } } } });
    if (existingUser) {
      // Check by organizerId if they're an organizer, or by userId otherwise
      const existingMember = await prisma.workspaceMember.findFirst({
        where: {
          workspaceId: workspace.id,
          acceptedAt: { not: null },
          OR: [
            ...(existingUser.organizer ? [{ organizerId: existingUser.organizer.id }] : []),
            { userId: existingUser.id },
          ],
        },
      });
      if (existingMember) {
        return res.status(400).json({ message: 'Already a member' });
      }
    }

    // Create magic link invite instead of immediate membership
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7); // 7 days from now

    const invite = await prisma.workspaceInvite.create({
      data: {
        workspaceId: workspace.id,
        inviteEmail: email.toLowerCase(),
        role: role as any,
        expiresAt,
      },
    });

    // Send invite email via Resend
    try {
      const joinLink = escapeHtml(`${process.env.FRONTEND_URL || 'https://finda.sale'}/join?token=${encodeURIComponent(invite.inviteToken)}`);
      const workspaceNameHtml = escapeHtml(sanitizeHeaderText(workspace.name, 120)); // typed by the owner

      await transactionalEmailService.emails.send({
        from: process.env.RESEND_FROM_EMAIL || 'FindA.Sale <noreply@finda.sale>',
        to: email,
        subject: `You're invited to join "${sanitizeHeaderText(workspace.name, 120)}" on FindA.Sale`,
        html: `
          <h2>You've been invited to join "${workspaceNameHtml}"</h2>
          <p>Click the link below to accept the invitation:</p>
          <p><a href="${joinLink}">${joinLink}</a></p>
          <p>This link expires in 7 days.</p>
        `,
      });
    } catch (emailError) {
      console.error('[workspace-invite] Failed to send invite email:', emailError);
      // Don't fail the request if email fails — the invite was created
    }

    return res.status(201).json({ success: true, inviteEmail: email, inviteToken: invite.inviteToken });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error inviting member:', error);
    return res.status(500).json({ message: 'Failed to invite member' });
  }
};

export const acceptInvite = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (req.user.emailVerified !== true) return res.status(403).json(VERIFY_EMAIL_FIRST);

    // Find pending membership by userId or organizerId
    const organizer = await prisma.organizer.findUnique({ where: { userId } });
    const member = await prisma.workspaceMember.findFirst({
      where: {
        acceptedAt: null,
        OR: [
          ...(organizer ? [{ organizerId: organizer.id }] : []),
          { userId },
        ],
      },
    });
    if (!member) return res.status(404).json({ message: 'No pending invitations' });

    // Update WorkspaceMember and create TeamMember in same transaction
    const updated = await prisma.workspaceMember.update({
      where: { id: member.id },
      data: {
        acceptedAt: new Date(),
        // Also ensure TeamMember exists for this WorkspaceMember
        teamMember: {
          connectOrCreate: {
            where: { workspaceMemberId: member.id },
            create: {
              role: member.role || 'MEMBER',
            }
          }
        }
      },
      include: {
        workspace: true,
        organizer: { select: { id: true, businessName: true, profilePhoto: true, user: { select: { email: true } } } },
        user: { select: { id: true, name: true, email: true } }
      },
    });
    return res.json(updated);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error accepting invite:', error);
    return res.status(500).json({ message: 'Failed to accept invite' });
  }
};

export const getPendingInvitations = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    // Find organizer if user has one
    const organizer = await prisma.organizer.findUnique({ where: { userId } });

    const pendingInvitations = await prisma.workspaceMember.findMany({
      where: {
        acceptedAt: null,
        OR: [
          ...(organizer ? [{ organizerId: organizer.id }] : []),
          { userId },
        ],
      },
      include: {
        workspace: {
          select: { id: true, name: true, slug: true },
        },
      },
      orderBy: { invitedAt: 'desc' },
    });
    return res.json(pendingInvitations);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error fetching pending invitations:', error);
    return res.status(500).json({ message: 'Failed to fetch pending invitations' });
  }
};

export const getSentInvites = async (req: AuthRequest, res: Response) => {
  try {
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId) return res.status(401).json({ message: 'Unauthorized' });

    const workspace = await prisma.organizerWorkspace.findUnique({ where: { ownerId: organizerId } });
    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });

    const requester = await prisma.workspaceMember.findFirst({ where: { workspaceId: workspace.id, organizerId } });
    const isOwner = workspace.ownerId === organizerId;
    const isAdmin = requester && requester.role === 'ADMIN';
    if (!isOwner && !isAdmin) return res.status(403).json({ message: 'Insufficient permissions' });

    // WorkspaceInvite rows are deleted on acceptance (see acceptMagicLinkInvite), so
    // every remaining row for this workspace is, by construction, unaccepted. Still
    // filter out expired ones -- an expired invite is no longer actionable for the
    // owner and would otherwise sit here forever.
    const invites = await prisma.workspaceInvite.findMany({
      where: { workspaceId: workspace.id, expiresAt: { gt: new Date() } },
      select: {
        id: true,
        inviteEmail: true,
        role: true,
        invitedAt: true,
        expiresAt: true,
      },
      orderBy: { invitedAt: 'desc' },
    });

    return res.json(invites);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error fetching sent invites:', error);
    return res.status(500).json({ message: 'Failed to fetch sent invites' });
  }
};

/** DELETE /workspace/invitations/:inviteId. The workspace owner cancels an invite nobody has accepted yet. */
export const cancelInvite = async (req: AuthRequest, res: Response) => {
  try {
    const { inviteId } = req.params;
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId) return res.status(401).json({ message: 'Unauthorized' });
    if (!inviteId) return res.status(400).json({ message: 'Invite ID is required' });
    // ownerId is unique, so only the owner finds a workspace here.
    const workspace = await prisma.organizerWorkspace.findUnique({ where: { ownerId: organizerId }, select: { id: true } });
    if (!workspace) return res.status(403).json({ message: 'Only the workspace owner can cancel an invite' });
    // An accepted invite no longer has a row, so whatever matches here is still pending.
    const cancelled = await prisma.workspaceInvite.deleteMany({ where: { id: inviteId, workspaceId: workspace.id } });
    if (cancelled.count === 0) return res.status(404).json({ message: 'Invite not found' });
    return res.json({ message: 'Invite cancelled' });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error cancelling invite:', error);
    return res.status(500).json({ message: 'Failed to cancel invite' });
  }
};

/**
 * DELETE /workspace/members/:organizerId
 * The id in the path is either the member's Organizer id or the membership's own id. People without an organizer
 * profile have no Organizer id, so the membership id is the only way to name them.
 */
export const removeMember = async (req: AuthRequest, res: Response) => {
  try {
    const { organizerId: targetId } = req.params;
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId) return res.status(401).json({ message: 'Unauthorized' });
    if (!targetId) return res.status(400).json({ message: 'Member ID is required' });
    const workspace = await prisma.organizerWorkspace.findUnique({ where: { ownerId: organizerId } });
    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });
    if (workspace.ownerId !== organizerId) return res.status(403).json({ message: 'Only workspace owner can remove members' });
    if (targetId === workspace.ownerId) return res.status(400).json({ message: 'Cannot remove workspace owner' });
    const member = await prisma.workspaceMember.findFirst({
      where: { workspaceId: workspace.id, OR: [{ id: targetId }, { organizerId: targetId }] },
    });
    if (!member) return res.status(404).json({ message: 'Member not found' });
    if (member.organizerId === workspace.ownerId) return res.status(400).json({ message: 'Cannot remove workspace owner' });
    await prisma.workspaceMember.delete({ where: { id: member.id } });
    return res.json({ message: 'Member removed' });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error removing member:', error);
    return res.status(500).json({ message: 'Failed to remove member' });
  }
};

export const listMembers = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    const organizerId = req.user?.organizerProfile?.id;
    let workspace = organizerId
      ? await prisma.organizerWorkspace.findUnique({ where: { ownerId: organizerId } })
      : null;
    if (!workspace) {
      // Membership can be keyed by organizerId OR userId (staff/team-member accounts with no
      // organizer profile) -- see WorkspaceMember schema / requireWorkspaceMember middleware.
      const membership = await prisma.workspaceMember.findFirst({
        where: {
          acceptedAt: { not: null },
          graceRemovedAt: null,
          OR: [
            ...(organizerId ? [{ organizerId }] : []),
            { userId: req.user.id },
          ],
        },
      });
      if (membership) workspace = await prisma.organizerWorkspace.findUnique({ where: { id: membership.workspaceId } });
    }
    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });
    const members = await prisma.workspaceMember.findMany({
      where: { workspaceId: workspace.id },
      include: {
        organizer: { select: { id: true, businessName: true, profilePhoto: true, user: { select: { email: true } } } },
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { invitedAt: 'desc' },
    });
    return res.json({ workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug, ownerId: workspace.ownerId }, members });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error listing members:', error);
    return res.status(500).json({ message: 'Failed to list members' });
  }
};

export const getPublicWorkspace = async (req: AuthRequest, res: Response) => {
  try {
    const { slug } = req.params;
    if (!slug || typeof slug !== 'string') return res.status(400).json({ error: 'Slug is required' });
    const workspace = await prisma.organizerWorkspace.findUnique({
      where: { slug },
      include: {
        owner: {
          select: {
            user: { select: { id: true, name: true, email: true } },
            timezone: true,
            sales: {
              where: { status: { in: ['PUBLISHED', 'ENDED', 'COMPLETED'] }, deletedAt: null },
              select: { id: true, title: true, startDate: true, endDate: true, city: true, state: true, sourceName: true, status: true },
              orderBy: { startDate: 'desc' }
            }
          }
        },
        members: {
          select: {
            id: true,
            organizerId: true,
            userId: true,
            role: true,
            acceptedAt: true,
            graceRemovedAt: true,
            organizer: { select: { id: true, businessName: true, profilePhoto: true, user: { select: { email: true } } } },
            user: { select: { id: true, name: true, email: true } },
          },
        },
        settings: {
          select: {
            description: true
          }
        }
      },
    });
    if (!workspace) return res.status(404).json({ error: 'Workspace not found' });

    // Require requester to be the workspace owner or an accepted member
    const requestingUserId = req.user?.id;
    const isOwner = workspace.owner?.user?.id === requestingUserId;
    const isMember = workspace.members.some(
      (m: any) => m.userId === requestingUserId && m.acceptedAt !== null && !m.graceRemovedAt
    );
    if (!isOwner && !isMember) {
      return res.status(403).json({ error: 'You are not a member of this workspace' });
    }

    const memberCount = workspace.members.filter((m: any) => m.acceptedAt !== null).length;
    const ownerName = workspace.owner?.user?.name || workspace.owner?.user?.email || 'Unknown';
    const ownerUserId = workspace.owner?.user?.id || null;
    const description = workspace.settings?.description || null;

    // Separate upcoming and past sales
    const now = new Date();
    const allSales = workspace.owner?.sales || [];
    const upcomingSales = allSales.filter((s: any) => new Date(s.endDate) >= now && s.status === 'PUBLISHED');
    const pastSales = allSales.filter((s: any) => new Date(s.endDate) < now || ['ENDED', 'COMPLETED'].includes(s.status));

    const publicSale = (s: any) => ({
      id: s.id, title: s.title, startDate: s.startDate, endDate: s.endDate, city: s.city,
      ...saleDateFields({ ...s, organizer: workspace.owner }),
    });

    return res.json({
      id: workspace.id,
      name: workspace.name,
      slug: workspace.slug,
      createdAt: workspace.createdAt,
      memberCount,
      ownerName,
      ownerUserId,
      ownerId: workspace.ownerId,  // Organizer ID for messaging
      description,
      members: workspace.members.map((m: any) => ({
        id: m.id,
        organizerId: m.organizerId,
        role: m.role,
        acceptedAt: m.acceptedAt,
        organizer: m.organizer ? { id: m.organizer.id, businessName: m.organizer.businessName, profilePhoto: m.organizer.profilePhoto, user: m.organizer.user } : null,
        user: m.user ? { id: m.user.id, name: m.user.name, email: m.user.email } : null,
      })),
      upcomingSales: upcomingSales.map(publicSale),
      pastSales: pastSales.map(publicSale)
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error fetching public workspace:', error);
    return res.status(500).json({ message: 'Failed to fetch public workspace' });
  }
};

export const getWorkspaceSettings = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;
    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID is required' });

    let settings = await prisma.workspaceSettings.findUnique({ where: { workspaceId } });

    // Create default settings if none exist
    if (!settings) {
      settings = await prisma.workspaceSettings.create({
        data: {
          workspaceId,
          name: null,
          description: null,
          brandRules: null,
          templateUsed: 'SOLO',
          maxMembers: 5,
          enableAnalytics: true,
          enableLeaderboard: true,
          enableTeamChat: true,
          commissionOverride: null,
          staffDiscountCapType: null,
          staffDiscountCapValue: null,
          consignmentMinimumPriceCents: null,
          maxRelistDays: null,
        },
      });
    }

    // Get member count and owner name
    const workspace = await prisma.organizerWorkspace.findUnique({
      where: { id: workspaceId },
      include: {
        owner: { select: { user: { select: { name: true, email: true } } } },
        members: true,
      },
    });

    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });

    const memberCount = workspace.members.filter((m: any) => m.acceptedAt !== null).length;
    const ownerName = workspace.owner?.user?.name || workspace.owner?.user?.email || 'Unknown';

    let brandRules: any = null;
    if (settings.brandRules) {
      try { brandRules = JSON.parse(settings.brandRules); } catch { brandRules = settings.brandRules; }
    }

    return res.json({
      id: settings.id,
      workspaceId: settings.workspaceId,
      name: settings.name,
      description: settings.description,
      brandRules,
      templateUsed: settings.templateUsed,
      maxMembers: settings.maxMembers,
      enableAnalytics: settings.enableAnalytics,
      enableLeaderboard: settings.enableLeaderboard,
      enableTeamChat: settings.enableTeamChat,
      commissionOverride: settings.commissionOverride?.toString() || null,
      // POS Cashier Discount Permission (2026-08-28)
      staffDiscountCapType: settings.staffDiscountCapType,
      staffDiscountCapValue: settings.staffDiscountCapValue?.toString() || null,
      // Configurable Consignment Intake Floor + Relist Cap (2026-09-25): null here means
      // "platform default" (itemController.ts falls back to 4000 cents / $40;
      // consignmentUnclaimedItemsJob.ts falls back to 90 days) -- see schema.prisma
      // comments on WorkspaceSettings for the full reasoning.
      consignmentMinimumPriceCents: settings.consignmentMinimumPriceCents,
      maxRelistDays: settings.maxRelistDays,
      memberCount,
      ownerName,
      createdAt: settings.createdAt,
      updatedAt: settings.updatedAt,
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error fetching workspace settings:', error);
    return res.status(500).json({ message: 'Failed to fetch workspace settings' });
  }
};

export const updateWorkspaceSettings = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;
    const { name, description, brandRules, templateUsed, enableAnalytics, enableLeaderboard, enableTeamChat, staffDiscountCapType, staffDiscountCapValue, consignmentMinimumPriceCents, maxRelistDays } = req.body;

    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID is required' });

    const settings = await prisma.workspaceSettings.upsert({
      where: { workspaceId },
      create: {
        workspaceId,
        name: name || null,
        description: description || null,
        brandRules: brandRules ? JSON.stringify(brandRules) : null,
        templateUsed: templateUsed || 'SOLO',
        maxMembers: 5,
        enableAnalytics: enableAnalytics !== undefined ? enableAnalytics : true,
        enableLeaderboard: enableLeaderboard !== undefined ? enableLeaderboard : true,
        enableTeamChat: enableTeamChat !== undefined ? enableTeamChat : true,
        commissionOverride: null,
        staffDiscountCapType: staffDiscountCapType || null,
        staffDiscountCapValue: staffDiscountCapValue != null ? staffDiscountCapValue : null,
        consignmentMinimumPriceCents: consignmentMinimumPriceCents != null ? parseInt(consignmentMinimumPriceCents, 10) : null,
        maxRelistDays: maxRelistDays != null ? parseInt(maxRelistDays, 10) : null,
      },
      update: {
        ...(name !== undefined && { name: name || null }),
        ...(description !== undefined && { description: description || null }),
        ...(brandRules !== undefined && { brandRules: brandRules ? JSON.stringify(brandRules) : null }),
        ...(templateUsed !== undefined && { templateUsed }),
        ...(enableAnalytics !== undefined && { enableAnalytics }),
        ...(enableLeaderboard !== undefined && { enableLeaderboard }),
        ...(enableTeamChat !== undefined && { enableTeamChat }),
        // POS Cashier Discount Permission (2026-08-28): explicit null clears the cap
        // (organizer sets "no limit"), undefined leaves the existing value untouched.
        ...(staffDiscountCapType !== undefined && { staffDiscountCapType }),
        ...(staffDiscountCapValue !== undefined && { staffDiscountCapValue }),
        // Configurable Consignment Intake Floor + Relist Cap (2026-09-25): same
        // undefined-untouched / explicit-null-clears-back-to-platform-default convention
        // as staffDiscountCapType/Value immediately above.
        ...(consignmentMinimumPriceCents !== undefined && { consignmentMinimumPriceCents: consignmentMinimumPriceCents != null ? parseInt(consignmentMinimumPriceCents, 10) : null }),
        ...(maxRelistDays !== undefined && { maxRelistDays: maxRelistDays != null ? parseInt(maxRelistDays, 10) : null }),
      },
    });

    const brandRulesParsed = settings.brandRules ? JSON.parse(settings.brandRules) : null;

    return res.json({
      id: settings.id,
      workspaceId: settings.workspaceId,
      name: settings.name,
      description: settings.description,
      brandRules: brandRulesParsed,
      templateUsed: settings.templateUsed,
      maxMembers: settings.maxMembers,
      enableAnalytics: settings.enableAnalytics,
      enableLeaderboard: settings.enableLeaderboard,
      enableTeamChat: settings.enableTeamChat,
      commissionOverride: settings.commissionOverride?.toString() || null,
      staffDiscountCapType: settings.staffDiscountCapType,
      staffDiscountCapValue: settings.staffDiscountCapValue?.toString() || null,
      consignmentMinimumPriceCents: settings.consignmentMinimumPriceCents,
      maxRelistDays: settings.maxRelistDays,
      createdAt: settings.createdAt,
      updatedAt: settings.updatedAt,
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error updating workspace settings:', error);
    return res.status(500).json({ message: 'Failed to update workspace settings' });
  }
};

/** The caller's own role in this workspace when they are not its owner, else undefined. Mounted after requireWorkspaceMember. */
async function nonOwnerRole(req: WorkspaceAuthRequest, workspaceId: string): Promise<WorkspaceRole | undefined> {
  const workspace = await prisma.organizerWorkspace.findUnique({ where: { id: workspaceId }, select: { ownerId: true } });
  const organizerId = req.user?.organizerProfile?.id;
  if (organizerId && workspace?.ownerId === organizerId) return undefined;
  return req.workspaceMember?.role as WorkspaceRole | undefined;
}

export const applyWorkspaceTemplate = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;
    const { template } = req.body;

    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID is required' });
    if (!template || typeof template !== 'string') return res.status(400).json({ message: 'Template name is required' });

    // Import the service and apply template
    const { applyTemplate } = await import('../services/workspacePermissionService');
    await applyTemplate(workspaceId, template, await nonOwnerRole(req, workspaceId));

    // Update the WorkspaceSettings.templateUsed
    const settings = await prisma.workspaceSettings.upsert({
      where: { workspaceId },
      create: {
        workspaceId,
        templateUsed: template,
        name: null,
        description: null,
        brandRules: null,
        maxMembers: 5,
        enableAnalytics: true,
        enableLeaderboard: true,
        enableTeamChat: true,
        commissionOverride: null,
      },
      update: { templateUsed: template },
    });

    return res.json({ message: 'Template applied successfully', templateUsed: settings.templateUsed });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error applying workspace template:', error);
    return res.status(500).json({ message: 'Failed to apply template' });
  }
};

export const getWorkspacePermissions = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;

    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID is required' });

    const { getPermissionsForRole } = await import('../services/workspacePermissionService');
    const { PERMISSION_CATEGORIES } = await import('../utils/workspacePermissions');

    const roles = ['ADMIN', 'MANAGER', 'MEMBER', 'VIEWER'];
    const result: any[] = [];

    for (const role of roles) {
      const allowedPerms = await getPermissionsForRole(workspaceId, role as any);
      const allowedSet = new Set(allowedPerms);

      // Build categorized permissions structure
      const categorizedPerms = PERMISSION_CATEGORIES.map(category => ({
        category: category.name,
        permissions: category.permissions.map(action => ({
          action,
          allowed: allowedSet.has(action),
        })),
      }));

      result.push({
        role,
        permissions: categorizedPerms,
      });
    }

    return res.json(result);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error fetching workspace permissions:', error);
    return res.status(500).json({ message: 'Failed to fetch workspace permissions' });
  }
};

export const updateWorkspacePermissions = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId, role } = req.params;
    const { permissions } = req.body;

    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID is required' });
    if (!role || typeof role !== 'string') return res.status(400).json({ message: 'Role is required' });
    if (!Array.isArray(permissions)) return res.status(400).json({ message: 'Permissions must be an array' });

    const { setPermissionsForRole, EDITABLE_ROLES } = await import('../services/workspacePermissionService');
    if (!EDITABLE_ROLES.includes(role)) return res.status(400).json({ message: "This role's permissions cannot be changed" });
    if ((await nonOwnerRole(req, workspaceId)) === role) {
      return res.status(403).json({ message: 'Only the workspace owner can change the permissions of your own role' });
    }
    await setPermissionsForRole(workspaceId, role as any, permissions);

    return res.json({ message: `Permissions updated for role ${role}`, role, permissions });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error updating workspace permissions:', error);
    return res.status(500).json({ message: 'Failed to update permissions' });
  }
};

export const getWorkspaceCostCalculator = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;

    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID is required' });

    const workspace = await prisma.organizerWorkspace.findUnique({
      where: { id: workspaceId },
      include: { members: true },
    });

    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });

    const settings = await prisma.workspaceSettings.findUnique({
      where: { workspaceId },
    });

    const maxMembers = settings?.maxMembers || 5;
    const currentMemberCount = workspace.members.filter((m: any) => m.acceptedAt !== null).length; // owner is in members table
    // ADR-teams-extra-seat-billing-square-fix-2026-10-10: this used to compute
    // currentMemberCount - maxMembers, which is always <= 0 once inviteMember actually enforces
    // maxMembers as the cap (you can never have more members than seats you've paid for). The
    // figure this calculator is meant to show is "how many extra seats beyond the base 5 has this
    // organizer purchased", i.e. maxMembers minus the base tier cap.
    const additionalSeats = Math.max(0, maxMembers - TIER_LIMITS.TEAMS.maxTeamMembers);
    const additionalSeatPrice = 20;
    const baseTeamsFee = 79;

    const totalMonthlyCost = baseTeamsFee + additionalSeats * additionalSeatPrice;

    return res.json({
      baseFee: baseTeamsFee,
      currentMembers: currentMemberCount,
      maxMembers,
      additionalSeats,
      additionalSeatsCost: additionalSeats * additionalSeatPrice,
      totalMonthlyCost,
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error calculating workspace cost:', error);
    return res.status(500).json({ message: 'Failed to calculate cost' });
  }
};

export const deleteWorkspace = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;

    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID is required' });

    const workspace = await prisma.organizerWorkspace.findUnique({
      where: { id: workspaceId },
      select: { ownerId: true },
    });

    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });
    // Ownership is inherently organizer-based (OrganizerWorkspace.ownerId -> Organizer, unique) --
    // an accepted userId-only member can never legitimately be the owner, so this correctly 403s
    // for them too instead of the previous misleading 401 "Unauthorized".
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId || workspace.ownerId !== organizerId) return res.status(403).json({ message: 'Only workspace owner can delete the workspace' });

    // Money trail guard (2026-10-06): the cascade removes Consignor rows (and their payouts), and Item.consignorId is SetNull, so a
    // workspace whose consignors have sold items, consignor price tags, payouts or payout lines must not be deleted.
    // 2026-11-05 (schema review #4): ConsignorSettlementBatch.workspaceId is ON DELETE RESTRICT now, so settlement history blocks too.
    const [consignorSoldItems, consignorPayouts, consignorPayoutLines, settlementBatches] = await Promise.all([
      prisma.item.count({ where: { consignor: { workspaceId }, OR: [{ status: 'SOLD' }, { listingType: 'CONSIGNOR_TAG' }] } }),
      prisma.consignorPayout.count({ where: { consignor: { workspaceId } } }),
      prisma.consignorPayoutItem.count({ where: { consignor: { workspaceId } } }),
      prisma.consignorSettlementBatch.count({ where: { workspaceId } }),
    ]);
    if (consignorSoldItems > 0 || consignorPayouts > 0 || consignorPayoutLines > 0 || settlementBatches > 0) {
      return res.status(409).json({
        message: 'This workspace has consignor sales or payouts on record and cannot be deleted. Archive the consignors instead so the money trail stays intact.',
        code: 'WORKSPACE_HAS_MONEY_TRAIL',
      });
    }

    // The consignors go with the workspace, so read which Square accounts they connected while the rows are still there.
    const [connected, waiting] = await Promise.all([
      prisma.consignor.findMany({
        where: { workspaceId, squareAccessTokenEncrypted: { not: null } },
        select: { id: true, squareAccountId: true, squareAccessTokenEncrypted: true },
      }),
      prisma.consignorPayoutAccountChange.findMany({
        where: { consignor: { workspaceId }, pendingKey: { not: null } },
        select: WAITING_PAYOUT_ACCOUNT_SELECT,
      }),
    ]);

    // Cascading delete is handled by Prisma schema
    await prisma.organizerWorkspace.delete({ where: { id: workspaceId } });

    if (connected.length + waiting.length > 0) {
      // Lazy import: loads the Square SDK. Neither call throws; a merchant still connected elsewhere is left alone.
      const { revokeConsignorSquareConnection, revokeForgottenPayoutAccount } = await import('../services/consignorSquareDisconnectService');
      for (const row of connected) await revokeConsignorSquareConnection(row);
      for (const row of waiting) await revokeForgottenPayoutAccount(row);
    }

    return res.json({ message: 'Workspace deleted successfully' });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error deleting workspace:', error);
    return res.status(500).json({ message: 'Failed to delete workspace' });
  }
};

export const validateInviteToken = async (req: Request, res: Response) => {
  try {
    const { token } = req.params;
    if (!token || typeof token !== 'string') return res.status(400).json({ valid: false, reason: 'not_found' });

    const invite = await prisma.workspaceInvite.findUnique({
      where: { inviteToken: token },
      include: { workspace: { select: { id: true, name: true, slug: true } } },
    });

    if (!invite) return res.json({ valid: false, reason: 'not_found' });
    if (invite.expiresAt < new Date()) return res.json({ valid: false, reason: 'expired' });

    return res.json({
      valid: true,
      workspaceName: invite.workspace.name,
      workspaceSlug: invite.workspace.slug,
      inviteEmail: maskEmail(invite.inviteEmail), // public answer: enough to recognise your own address
      role: invite.role,
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error validating invite token:', error);
    return res.status(500).json({ valid: false, reason: 'error' });
  }
};

export const acceptMagicLinkInvite = async (req: AuthRequest, res: Response) => {
  try {
    const { token } = req.params;
    const userId = req.user?.id;

    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (!token || typeof token !== 'string') return res.status(400).json({ message: 'Invalid invite token' });

    const invite = await prisma.workspaceInvite.findUnique({
      where: { inviteToken: token },
      include: { workspace: { select: { id: true, slug: true, name: true } } },
    });

    if (!invite) return res.status(404).json({ message: 'Invite not found' });
    if (invite.expiresAt < new Date()) return res.status(400).json({ message: 'Invite expired' });

    // Get the user to verify email matches
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ message: 'User not found' });
    // Security fix (2026-11-04, #173): the comment above said this, but nothing checked it. A forwarded
    // or leaked join link must not let a different account join with the invited role (which can be ADMIN).
    const invitedEmail = (invite.inviteEmail ?? '').trim().toLowerCase();
    const userEmail = (user.email ?? '').trim().toLowerCase();
    if (!invitedEmail || invitedEmail !== userEmail) {
      return res.status(403).json({ message: 'This invite was sent to a different email address. Sign in with that email to accept it.' });
    }

    if (user.emailVerified !== true) return res.status(403).json(VERIFY_EMAIL_FIRST);

    // Find organizer if user has one
    const organizer = await prisma.organizer.findUnique({ where: { userId: user.id } });

    // Create WorkspaceMember in transaction with invite deletion
    // Use organizerId if they're an organizer, userId otherwise
    try {
      await prisma.$transaction(async (tx: any) => {
        // Create member
        await tx.workspaceMember.create({
          data: {
            workspaceId: invite.workspace.id,
            ...(organizer ? { organizerId: organizer.id } : { userId: user.id }),
            role: invite.role,
            acceptedAt: new Date(),
          },
        });

        // Delete the invite
        await tx.workspaceInvite.delete({ where: { id: invite.id } });
      });
    } catch (txError) {
      // Invite already accepted (double-click, retry, stale tab, or a genuinely
      // concurrent accept request racing this one) -- the unique constraint on
      // WorkspaceMember (@@unique([workspaceId, organizerId]) /
      // @@unique([workspaceId, userId])) rejects the duplicate create. Treat this
      // as a harmless no-op success instead of a 500.
      if (txError instanceof Prisma.PrismaClientKnownRequestError && txError.code === 'P2002') {
        // The failed transaction rolled back its own invite delete, so the invite
        // row may still exist if this request lost a genuine race with a
        // concurrent accept. Clean it up here (no-op if it's already gone).
        await prisma.workspaceInvite.deleteMany({ where: { id: invite.id } });

        return res.json({
          success: true,
          workspaceSlug: invite.workspace.slug,
          workspaceName: invite.workspace.name,
        });
      }
      throw txError;
    }

    return res.json({
      success: true,
      workspaceSlug: invite.workspace.slug,
      workspaceName: invite.workspace.name,
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error accepting invite:', error);
    return res.status(500).json({ message: 'Failed to accept invite' });
  }
};

export const getMyWorkspaceMemberships = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    // Find organizer if user has one
    const organizer = await prisma.organizer.findUnique({ where: { userId } });

    // Find all workspaces where this user is a member (not the owner)
    const memberships = await prisma.workspaceMember.findMany({
      where: {
        acceptedAt: { not: null }, // Only accepted invitations
        OR: [
          ...(organizer ? [{ organizerId: organizer.id }] : []),
          { userId },
        ],
      },
      include: {
        workspace: {
          select: {
            id: true,
            name: true,
            slug: true,
            ownerId: true,
          },
        },
      },
    });

    // Filter out workspaces where this user (if organizer) is the owner
    const organizerId = organizer?.id;
    const filteredMemberships = memberships.filter((m: any) => m.workspace.ownerId !== organizerId);

    // Register access + reachable hubs (2026-07-30, Patrick-directed): a plain team
    // member has register access iff a TeamMember row exists for their WorkspaceMember
    // (staffService.grantRegisterAccess upserts this row -- staffService.ts:556-580).
    // When granted, also resolve the hub(s) owned by the workspace's owning Organizer
    // (SaleHub.organizerId === workspace.ownerId -- workspace.ownerId IS the Organizer.id
    // per OrganizerWorkspace.ownerId, same tenancy join documented in
    // requireBoothAuth.ts's header comment, walked from the other end). This is additive
    // -- every field this endpoint returned before is unchanged. Before this, a plain
    // team member (no ORGANIZER role, no own TEAMS subscription) had no UI surface
    // anywhere that told them which hub's register they could open; they had to be
    // handed a raw /organizer/pos?venue=<hubId> URL. See MyTeamsCard.tsx and
    // pages/team/registers.tsx for the consuming UI.
    const teamWorkspaces = await Promise.all(
      filteredMemberships.map(async (m: any) => {
        const teamMember = await prisma.teamMember.findUnique({
          where: { workspaceMemberId: m.id },
          select: { id: true },
        });

        let hubs: { id: string; name: string }[] = [];
        if (teamMember) {
          hubs = await prisma.saleHub.findMany({
            where: { organizerId: m.workspace.ownerId, isActive: true },
            select: { id: true, name: true },
          });
        }

        return {
          workspaceId: m.workspace.id,
          workspaceName: m.workspace.name,
          workspaceSlug: m.workspace.slug,
          role: m.role,
          registerAccessGranted: !!teamMember,
          hubs,
        };
      })
    );

    return res.json({ memberships: teamWorkspaces });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2023') {
        return res.status(400).json({ message: 'Invalid ID format' });
      }
      if (error.code === 'P2025') {
        return res.status(404).json({ message: 'Record not found' });
      }
    }
    Sentry.captureException(error);
    console.error('Error fetching workspace memberships:', error);
    return res.status(500).json({ message: 'Failed to fetch workspace memberships' });
  }
};

export const getWorkspaceSaleChat = async (req: any, res: Response) => {
  try {
    const { workspaceId, saleId } = req.params;

    // requireWorkspaceMember() middleware already verified real membership (organizerId- OR
    // userId-keyed) upstream -- this only needs a basic auth check, not the redundant
    // organizer-only re-check that used to wrongly 401 userId-only (staff/team-member) members.
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    if (!workspaceId || !saleId) return res.status(400).json({ message: 'Workspace ID and Sale ID required' });

    // Auto-create WorkspaceSaleChat if it doesn't exist
    let chat = await prisma.workspaceSaleChat.findUnique({
      where: { workspaceId_saleId: { workspaceId, saleId } },
    });

    if (!chat) {
      chat = await prisma.workspaceSaleChat.create({
        data: { workspaceId, saleId },
      });
    }

    // Fetch last 50 messages ordered chronologically (oldest first for scrolling)
    const messages = await prisma.workspaceChatMessage.findMany({
      where: { chatId: chat.id },
      select: {
        id: true,
        content: true,
        createdAt: true,
        organizer: {
          select: {
            id: true,
            businessName: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });

    return res.json({ messages });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error fetching workspace sale chat:', error);
    return res.status(500).json({ message: 'Failed to fetch chat messages' });
  }
};

export const postWorkspaceSaleChat = async (req: any, res: Response) => {
  try {
    const { workspaceId, saleId } = req.params;
    const { message } = req.body;

    // requireWorkspaceMember() middleware already verified real membership (organizerId- OR
    // userId-keyed) upstream, so auth here is just a basic check.
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    if (!workspaceId || !saleId) return res.status(400).json({ message: 'Workspace ID and Sale ID required' });
    if (!message || typeof message !== 'string') return res.status(400).json({ message: 'Message is required' });

    const trimmedMessage = message.trim();
    if (trimmedMessage.length === 0) return res.status(400).json({ message: 'Message cannot be empty' });
    if (trimmedMessage.length > 1000) return res.status(400).json({ message: 'Message cannot exceed 1000 characters' });

    // KNOWN SEPARATE GAP (not fixed here, root-caused and flagged, not papered over):
    // WorkspaceChatMessage.organizerId is a required (non-nullable) FK in the current schema --
    // there is no userId column -- so a userId-only workspace member (a staff/team-member account
    // with no Organizer profile) still cannot be attributed as a message author. This is a schema
    // limitation, not the 401-auth bug this pass fixes (membership itself is already correctly
    // admitted above). A real fix needs a migration (nullable userId + relation on
    // WorkspaceChatMessage) -- routing to findasale-architect + the Schema Change Protocol rather
    // than silently working around it here. Until then, this gives an honest 403, not a
    // misleading 401.
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId) {
      return res.status(403).json({ message: 'Posting to team chat currently requires an organizer profile on your account. Ask the workspace owner for help.' });
    }

    // Get or create WorkspaceSaleChat
    let chat = await prisma.workspaceSaleChat.findUnique({
      where: { workspaceId_saleId: { workspaceId, saleId } },
    });

    if (!chat) {
      chat = await prisma.workspaceSaleChat.create({
        data: { workspaceId, saleId },
      });
    }

    // Create the message
    const createdMessage = await prisma.workspaceChatMessage.create({
      data: {
        chatId: chat.id,
        organizerId,
        content: trimmedMessage,
      },
      select: {
        id: true,
        content: true,
        createdAt: true,
        organizer: {
          select: {
            id: true,
            businessName: true,
          },
        },
      },
    });

    return res.status(201).json(createdMessage);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error posting workspace sale chat message:', error);
    return res.status(500).json({ message: 'Failed to create message' });
  }
};

export const getWorkspaceTasks = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;
    const { saleId } = req.query;

    // requireWorkspaceMember() middleware already verified real membership (organizerId- OR
    // userId-keyed) upstream. Fetch ALL workspace members (not filtered to the caller) -- the
    // assignee-name lookup below needs every member's info, not just the caller's own row, which
    // was the previous behavior and silently broke assignee names for anyone but self.
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID required' });

    const workspace = await prisma.organizerWorkspace.findUnique({
      where: { id: workspaceId },
      include: { members: { include: { organizer: { include: { user: true } }, user: true } } },
    });
    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });

    // Build query filter
    const where: any = { workspaceId };
    if (saleId && typeof saleId === 'string') {
      where.saleId = saleId;
    }

    const tasks = await prisma.workspaceTask.findMany({
      where,
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        dueAt: true,
        assignedTo: true,
        createdAt: true,
        sale: {
          select: { id: true, title: true },
        },
      },
      orderBy: [
        { status: 'asc' }, // DONE last
        { dueAt: 'asc' },  // soonest first
      ],
    });

    // Format response to include assignedTo name if available
    const formattedTasks = await Promise.all(
      tasks.map(async (task: any) => {
        let assigneeInfo: { id: string; businessName: string } | null = null;
        if (task.assignedTo) {
          // assignedTo now stores WorkspaceMember.id instead of organizerId
          const member = workspace.members.find((m: any) => m.id === task.assignedTo);
          if (member) {
            // Get the member's name from organizer or user
            let businessName = 'Team Member';
            if (member.organizer?.businessName) {
              businessName = member.organizer.businessName;
            } else if (member.user?.name) {
              businessName = member.user.name;
            } else if (member.organizer?.user?.email) {
              businessName = member.organizer.user.email;
            } else if (member.user?.email) {
              businessName = member.user.email;
            }
            assigneeInfo = { id: member.id, businessName };
          }
        }
        return {
          ...task,
          assignedToInfo: assigneeInfo,
        };
      })
    );

    return res.json({ tasks: formattedTasks });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error fetching workspace tasks:', error);
    return res.status(500).json({ message: 'Failed to fetch tasks' });
  }
};

export const createWorkspaceTask = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;
    const { title, description, dueAt, assignedToId, saleId } = req.body;

    // requireWorkspaceMember() middleware already verified real membership (organizerId- OR
    // userId-keyed) upstream. The role-permission check below needs the CALLER's own membership
    // row found the same way, not filtered to organizerId only.
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    if (!workspaceId) return res.status(400).json({ message: 'Workspace ID required' });
    if (!title || typeof title !== 'string' || title.trim().length === 0) {
      return res.status(400).json({ message: 'Title is required' });
    }
    if (title.length > 200) return res.status(400).json({ message: 'Title cannot exceed 200 characters' });
    if (!saleId || typeof saleId !== 'string') {
      return res.status(400).json({ message: 'Sale ID is required' });
    }

    const organizerId = req.user?.organizerProfile?.id;
    const workspace = await prisma.organizerWorkspace.findUnique({
      where: { id: workspaceId },
      include: { members: true },
    });
    if (!workspace) return res.status(404).json({ message: 'Workspace not found' });

    const isOwner = workspace.ownerId === organizerId;
    const member = workspace.members.find(
      (m: any) => (organizerId && m.organizerId === organizerId) || m.userId === req.user!.id
    );
    const isAdmin = member?.role === 'ADMIN';
    const isManager = member?.role === 'MANAGER';

    if (!isOwner && !isAdmin && !isManager) {
      return res.status(403).json({ message: 'Insufficient permissions to create tasks' });
    }

    // 2026-12-27: the sale must belong to this workspace's owner, the same check the prep tasks use.
    if (!(await saleBelongsToOrganizer(saleId, workspace.ownerId))) return res.status(404).json({ message: 'Sale not found' });

    // Create task
    const task = await prisma.workspaceTask.create({
      data: {
        workspaceId,
        saleId,
        title: title.trim(),
        description: description && typeof description === 'string' ? description.trim() : null,
        dueAt: dueAt ? new Date(dueAt) : null,
        assignedTo: assignedToId && typeof assignedToId === 'string' ? assignedToId : null,
        status: 'PENDING',
      },
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        dueAt: true,
        assignedTo: true,
        createdAt: true,
        sale: {
          select: { id: true, title: true },
        },
      },
    });

    return res.status(201).json(task);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error creating workspace task:', error);
    return res.status(500).json({ message: 'Failed to create task' });
  }
};

export const updateWorkspaceTask = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId, taskId } = req.params;
    const { status, title, description, dueAt, assignedToId } = req.body;

    // requireWorkspaceMember() middleware already verified real membership (organizerId- OR
    // userId-keyed) upstream. Fetch ALL workspace members so the caller's own membership can be
    // found regardless of which key it uses, not filtered to organizerId only.
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    if (!workspaceId || !taskId) return res.status(400).json({ message: 'Workspace ID and Task ID required' });

    // Fetch the task
    const task = await prisma.workspaceTask.findUnique({
      where: { id: taskId },
      include: { workspace: { include: { members: true } } },
    });
    if (!task) return res.status(404).json({ message: 'Task not found' });
    if (task.workspaceId !== workspaceId) return res.status(403).json({ message: 'Task does not belong to this workspace' });

    // Check permissions -- find the requesting user's own workspace membership (organizerId- OR
    // userId-keyed)
    const requestingOrganizerId = req.user?.organizerProfile?.id;
    const membership = task.workspace.members.find(
      (m: any) => (requestingOrganizerId && m.organizerId === requestingOrganizerId) || m.userId === req.user!.id
    );
    const memberRole = membership?.role;

    const isOwner = task.workspace.ownerId === requestingOrganizerId;
    const isAdminOrManager = memberRole === 'ADMIN' || memberRole === 'MANAGER';
    // Check if the requesting user is the assignee (task.assignedTo is now a WorkspaceMember.id)
    const isAssignee = membership && task.assignedTo === membership.id;

    if (!isOwner && !isAdminOrManager && !isAssignee) {
      return res.status(403).json({ message: 'Insufficient permissions to update task' });
    }

    // Assignees can only update status; others can update all fields
    if (!isOwner && !isAdminOrManager && isAssignee && (title || description || dueAt || assignedToId)) {
      return res.status(403).json({ message: 'Assignees can only update task status' });
    }

    // Build update data
    const updateData: any = {};
    if (status && typeof status === 'string' && ['PENDING', 'IN_PROGRESS', 'COMPLETED'].includes(status)) {
      updateData.status = status;
      if (status === 'COMPLETED') {
        updateData.completedAt = new Date();
      } else {
        updateData.completedAt = null;
      }
    }
    if (title !== undefined) {
      if (title && typeof title === 'string' && title.trim().length > 0) {
        if (title.length > 200) return res.status(400).json({ message: 'Title cannot exceed 200 characters' });
        updateData.title = title.trim();
      }
    }
    if (description !== undefined) {
      updateData.description = description && typeof description === 'string' ? description.trim() : null;
    }
    if (dueAt !== undefined) {
      updateData.dueAt = dueAt ? new Date(dueAt) : null;
    }
    if (assignedToId !== undefined) {
      updateData.assignedTo = assignedToId && typeof assignedToId === 'string' ? assignedToId : null;
    }

    const updated = await prisma.workspaceTask.update({
      where: { id: taskId },
      data: updateData,
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        dueAt: true,
        assignedTo: true,
        completedAt: true,
        createdAt: true,
        sale: {
          select: { id: true, title: true },
        },
      },
    });

    return res.json(updated);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error updating workspace task:', error);
    return res.status(500).json({ message: 'Failed to update task' });
  }
};

export const deleteWorkspaceTask = async (req: AuthRequest, res: Response) => {
  try {
    const { workspaceId, taskId } = req.params;

    // Same-pattern gap found during this pass (not in the original bug list, fixed here per
    // "fix everything found in the same file"): requireWorkspaceMember() middleware already
    // verified real membership (organizerId- OR userId-keyed) upstream. Fetch ALL workspace
    // members so the caller's own membership can be found regardless of which key it uses.
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' });
    if (!workspaceId || !taskId) return res.status(400).json({ message: 'Workspace ID and Task ID required' });

    // Fetch the task
    const task = await prisma.workspaceTask.findUnique({
      where: { id: taskId },
      include: { workspace: { include: { members: true } } },
    });
    if (!task) return res.status(404).json({ message: 'Task not found' });
    if (task.workspaceId !== workspaceId) return res.status(403).json({ message: 'Task does not belong to this workspace' });

    // Check permissions -- find the requesting user's own workspace membership (organizerId- OR
    // userId-keyed)
    const requestingOrganizerId = req.user?.organizerProfile?.id;
    const membership = task.workspace.members.find(
      (m: any) => (requestingOrganizerId && m.organizerId === requestingOrganizerId) || m.userId === req.user!.id
    );
    const memberRole = membership?.role;

    const isOwner = task.workspace.ownerId === requestingOrganizerId;
    const isAdminOrManager = memberRole === 'ADMIN' || memberRole === 'MANAGER';

    if (!isOwner && !isAdminOrManager) {
      return res.status(403).json({ message: 'Insufficient permissions to delete task' });
    }

    // Delete task
    await prisma.workspaceTask.delete({
      where: { id: taskId },
    });

    return res.status(204).send();
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error deleting workspace task:', error);
    return res.status(500).json({ message: 'Failed to delete task' });
  }
};

export const getTaskTemplates = async (req: Request, res: Response) => {
  try {
    return res.json({ templates: TASK_TEMPLATES });
  } catch (error) {
    Sentry.captureException(error);
    console.error('getTaskTemplates error:', error);
    return res.status(500).json({ error: 'Failed to load task templates' });
  }
};

const NO_PAYMENT_METHOD_BODY = { message: 'Add a payment method on your subscription page first, then try again.', code: 'NO_PAYMENT_METHOD' };

/**
 * GET /workspace/seat-quote
 * What an extra seat costs today (prorated for the rest of the current billing period), when the
 * next renewal is, and the monthly price from then on. Same math as addTeamSeat (computeSeatQuote).
 */
export const getSeatQuote = async (req: AuthRequest, res: Response) => {
  try {
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId) return res.status(401).json({ message: 'Unauthorized' });
    const organizer = await prisma.organizer.findUnique({
      where: { id: organizerId },
      select: { subscriptionTier: true, isEnterpriseAccount: true, billingProcessor: true, squareCustomerId: true, squareCardId: true, billingCurrentPeriodEnd: true },
    });
    if (!organizer) return res.status(404).json({ message: 'Organizer not found' });
    if (organizer.subscriptionTier !== 'TEAMS') return res.status(403).json({ message: 'Additional seats are only available for TEAMS tier organizers' });
    if (organizer.isEnterpriseAccount) return res.status(403).json({ message: 'Enterprise accounts have unlimited seats' });
    if (organizer.billingProcessor !== 'square' || !organizer.squareCustomerId || !organizer.squareCardId || !organizer.billingCurrentPeriodEnd) {
      return res.status(400).json(NO_PAYMENT_METHOD_BODY);
    }
    const quote = computeSeatQuote(organizer.billingCurrentPeriodEnd, new Date());
    if (!(quote.amountCents > 0)) {
      return res.status(400).json({ message: 'Your current billing period has already ended. Please try again after your next renewal.' });
    }
    return res.json(quote);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error computing seat quote:', error);
    return res.status(500).json({ message: 'Failed to load the seat price' });
  }
};

/**
 * POST /workspace/add-seat
 * Add an additional team member seat ($20/mo). TEAMS tier only.
 * ADR-teams-extra-seat-billing-square-fix-2026-10-10: this used to call Stripe
 * (subscriptionItems.create against organizer.stripeSubscriptionId), which is dead -- Stripe is
 * no longer the live billing processor. Rewritten against the live Square flat-charge model
 * (squareBillingService.ts / squareBillingChargeJob.ts): an immediate prorated charge for the
 * remainder of the current period, then WorkspaceSettings.maxMembers is incremented so
 * inviteMember's cap check and the next renewal (squareBillingChargeJob.ts) both pick it up.
 */
export const addTeamSeat = async (req: AuthRequest, res: Response) => {
  try {
    const organizerId = req.user?.organizerProfile?.id;
    if (!organizerId) return res.status(401).json({ message: 'Unauthorized' });

    const organizer = await prisma.organizer.findUnique({
      where: { id: organizerId },
      select: {
        subscriptionTier: true,
        isEnterpriseAccount: true,
        billingProcessor: true,
        squareCustomerId: true,
        squareCardId: true,
        billingCurrentPeriodEnd: true,
        workspace: { select: { id: true } },
      },
    });

    if (!organizer) return res.status(404).json({ message: 'Organizer not found' });
    if (organizer.subscriptionTier !== 'TEAMS') {
      return res.status(403).json({ message: 'Additional seats are only available for TEAMS tier organizers' });
    }
    if (organizer.isEnterpriseAccount) {
      return res.status(403).json({ message: 'Enterprise accounts have unlimited seats' });
    }
    if (!organizer.workspace) {
      return res.status(404).json({ message: 'Workspace not found' });
    }
    if (
      organizer.billingProcessor !== 'square' ||
      !organizer.squareCustomerId ||
      !organizer.squareCardId ||
      !organizer.billingCurrentPeriodEnd
    ) {
      return res.status(400).json(NO_PAYMENT_METHOD_BODY);
    }

    const workspaceId = organizer.workspace.id;
    const settings = await prisma.workspaceSettings.findUnique({ where: { workspaceId }, select: { maxMembers: true } });
    const currentMaxMembers = Math.max(TIER_LIMITS.TEAMS.maxTeamMembers, settings?.maxMembers ?? TIER_LIMITS.TEAMS.maxTeamMembers);
    const targetMaxMembers = currentMaxMembers + 1;

    const quote = computeSeatQuote(organizer.billingCurrentPeriodEnd, new Date());
    const amountCents = quote.amountCents;
    if (!(amountCents > 0)) {
      return res.status(400).json({ message: 'Your current billing period has already ended. Please try again after your next renewal.' });
    }

    // The person confirmed a specific amount in the modal. If the server-side amount is now
    // different (the period rolled, the day changed), do NOT charge: hand back the new quote so
    // the modal can show it and ask for another click.
    const expected = (req.body as { expectedAmountCents?: unknown } | undefined)?.expectedAmountCents;
    if (expected !== undefined && expected !== null && expected !== amountCents) {
      return res.status(409).json({
        code: 'SEAT_PRICE_CHANGED',
        message: 'The amount for this seat has changed. Please review the new amount and confirm again.',
        ...quote,
      });
    }

    // Idempotency: keyed on the TARGET seat count + current period, so a double-submit of the
    // same purchase reuses this row (in_progress / already_completed), while a later, separate
    // seat purchase naturally gets a different key (different targetMaxMembers).
    let periodKey = `seat:${organizerId}:${targetMaxMembers}:${organizer.billingCurrentPeriodEnd.toISOString()}`;

    // Across a period roll the key above changes, so also look for a COMPLETED charge for this same
    // target seat count made in the last 15 minutes (a retry of the same purchase). If one exists the
    // customer already paid for exactly this seat: apply it, never charge again. Deliberately NOT a
    // longer window: maxMembers only ever goes up via this endpoint, but deleteWorkspace cascades the
    // settings row away, so a recreated workspace is back at the base cap and a long window would
    // hand out a free seat for the same target count.
    const recentCutoff = new Date(Date.now() - 15 * 60 * 1000);
    const priorPaid = await prisma.organizerBillingCharge.findFirst({
      where: {
        organizerId,
        kind: 'SEAT_ADD',
        status: 'COMPLETED',
        periodKey: { startsWith: `seat:${organizerId}:${targetMaxMembers}:` },
        createdAt: { gte: recentCutoff },
      },
      select: { id: true, periodKey: true },
    });
    if (priorPaid && priorPaid.periodKey !== periodKey) {
      console.warn(`[add-seat] organizer ${organizerId}: seat ${targetMaxMembers} already paid (${priorPaid.periodKey}); applying without a new charge`);
      Sentry.captureMessage('add-seat: reconciled an existing completed seat charge (no new charge)', {
        level: 'warning',
        extra: { organizerId, periodKey, priorPeriodKey: priorPaid.periodKey, targetMaxMembers },
      });
    }

    // An earlier charge for this same seat that Square never answered: use its row, so that charge is repeated (same key).
    if (!priorPaid) {
      const unanswered = await prisma.organizerBillingCharge.findFirst({
        where: {
          organizerId,
          kind: 'SEAT_ADD',
          status: 'PENDING',
          periodKey: { startsWith: `seat:${organizerId}:${targetMaxMembers}:` },
          failureReason: { startsWith: UNANSWERED_PREFIX },
        },
        select: { periodKey: true },
      });
      if (unanswered) periodKey = unanswered.periodKey;
    }

    const claim: any = priorPaid && priorPaid.periodKey !== periodKey
      ? { state: 'already_completed', id: priorPaid.id }
      : await claimBillingCharge({
          organizerId,
          periodKey,
          kind: 'SEAT_ADD',
          tier: 'TEAMS',
          amountCents,
        });
    if (claim.state === 'in_progress') {
      return res.status(409).json({ code: 'PAYMENT_IN_PROGRESS', message: 'A payment for this seat is already being processed. Please wait a moment and check your team before trying again.' });
    }

    if (claim.state !== 'already_completed') {
      const chargeRequest = claim.repeat?.charge ?? {
        customerId: organizer.squareCustomerId,
        cardId: organizer.squareCardId,
        amountCents,
        idempotencyParts: ['seat-add', organizerId, periodKey, organizer.squareCardId, String(amountCents)],
        note: 'FindA.Sale additional team seat (prorated)',
        referenceId: organizerId,
        requireCompleted: true,
      };
      const charge = await chargeStoredCard(chargeRequest);
      if (!charge.ok && charge.unanswered) {
        // The card may have been charged: the ledger row stays PENDING with this request, for the next try to repeat.
        console.error(`[add-seat] no answer from Square for organizer ${organizerId} period ${periodKey}`);
        await noteUnansweredCharge(claim.id, chargeRequest);
        return res.status(502).json({ code: 'PAYMENT_UNCONFIRMED', message: unconfirmedBillingMessage('The seat has not been added yet.') });
      }
      if (!charge.ok) {
        // Square's raw wording (charge.message) goes to the log, the ledger and Sentry only; the
        // user gets a mapped, friendly message.
        console.warn(`[add-seat] charge failed for organizer ${organizerId}: code=${charge.code ?? 'none'} raw="${charge.message}"`);
        Sentry.captureMessage('add-seat: stored-card charge failed', {
          level: 'warning',
          extra: { organizerId, periodKey, amountCents, code: charge.code ?? null, rawMessage: charge.message },
        });
        const marked = await failBillingCharge(claim.id, charge.message);
        if (!marked) {
          return res.status(409).json({ code: 'PAYMENT_IN_PROGRESS', message: 'A payment for this seat is already being processed. Please wait a moment and check your team before trying again.' });
        }
        return res.status(400).json({ message: friendlyChargeFailureMessage(charge.code), code: 'CARD_CHARGE_FAILED' });
      }
      try {
        await completeBillingCharge(claim.id, charge.paymentId);
      } catch (ledgerErr) {
        console.error(`[add-seat] CRITICAL: payment ${charge.paymentId} COMPLETED for organizer ${organizerId} but the ledger write failed:`, ledgerErr);
      }
    } else {
      console.warn(`[add-seat] organizer ${organizerId} period ${periodKey} already COMPLETED -- re-applying the seat without a new charge`);
    }

    // Grant the seat. createWorkspace does not create a WorkspaceSettings row (getSettings creates
    // it lazily), so a brand-new workspace has none: create it at the target cap. Otherwise (or if
    // another request created the row first) do a conditional increment that only applies while
    // maxMembers is still at or below what this charge was priced against, so a retried or
    // duplicate request can never increment twice.
    let granted = false;
    if (!settings) {
      const created = await prisma.workspaceSettings.createMany({
        data: [{ workspaceId, maxMembers: targetMaxMembers, templateUsed: 'SOLO' }],
        skipDuplicates: true,
      });
      granted = created.count === 1;
    }
    if (!granted) {
      const updated = await prisma.workspaceSettings.updateMany({
        where: { workspaceId, maxMembers: { lte: currentMaxMembers } },
        data: { maxMembers: targetMaxMembers },
      });
      granted = updated.count === 1;
    }
    if (!granted) {
      const latest = await prisma.workspaceSettings.findUnique({ where: { workspaceId }, select: { maxMembers: true } });
      if (latest && latest.maxMembers >= targetMaxMembers) {
        // Another request already advanced maxMembers to (or past) this seat; double-applying
        // would overcount, so this is a benign no-op.
        console.warn(`[add-seat] organizer ${organizerId} workspace ${workspaceId} maxMembers already ${latest.maxMembers} -- not re-applying this seat's increment`);
      } else {
        // The charge COMPLETED (or was already completed) but the seat was not granted and nothing
        // else granted it. Never report success here: log loudly, alert, and tell the user the truth.
        // A retry is safe: the same period key re-applies the seat without charging again.
        console.error(`[add-seat] CRITICAL: payment completed for organizer ${organizerId} workspace ${workspaceId} (${periodKey}) but the seat was NOT granted (maxMembers=${latest?.maxMembers ?? 'no row'}, target ${targetMaxMembers})`);
        Sentry.captureMessage('add-seat: payment completed but seat not granted', {
          level: 'error',
          extra: { organizerId, workspaceId, periodKey, currentMaxMembers, targetMaxMembers, latestMaxMembers: latest?.maxMembers ?? null },
        });
        return res.status(500).json({
          code: 'SEAT_NOT_APPLIED',
          message: 'Your payment went through, but the seat was not added to your team yet. Please try again in a moment. You will not be charged twice.',
        });
      }
    }

    const finalSettings = await prisma.workspaceSettings.findUnique({ where: { workspaceId }, select: { maxMembers: true } });

    console.log(`[add-seat] Added seat for organizer ${organizerId}, maxMembers now ${finalSettings?.maxMembers ?? targetMaxMembers}`);

    return res.json({
      success: true,
      seatAdded: true,
      maxMembers: finalSettings?.maxMembers ?? targetMaxMembers,
      message: 'Additional seat added successfully. You can now invite more team members.',
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error('Error adding team seat:', error);
    return res.status(500).json({ message: 'Failed to add team seat' });
  }
};
