import { stripOrganizerCredentials } from '../utils/authSecurity';
import { Router, Response } from 'express';
import {
  getPurchases,
  getFavorites,
  getUserProfile,
  getLeaderboard,
  getPublicShopperProfile,
  getBadges,
  activateHuntPassTrial,
  getUserQRData,
  deleteAccount,
  exportMyData
} from '../controllers/userController';
import { getBrandFollows, addBrandFollow, removeBrandFollow } from '../controllers/brandFollowController';
import { getMyShowcasePhotos } from '../controllers/ugcPhotoController';
import {
  listMyAddresses,
  createMyAddress,
  updateMyAddress,
  deleteMyAddress,
  getCheckoutAddressDefaults,
} from '../controllers/addressController';
import { authenticate, AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { spendXp, getSpendableXp } from '../services/xpService';
import { getRankProgressInfo, getRankBenefits, RANK_NAMES } from '../utils/rankUtils';
import { mergeNotificationPrefs, validateIncomingNotificationPrefs, validateMergedNotificationPrefs } from '../utils/notificationPrefsMerge';
import { organizerHasTier } from '../utils/tierAccess';
import { reissuedTokenTtl, supportSessionClaims } from '../lib/sessionReissue';
import { hasQaBypass, isEmailRefusedForSignup, SIGNUP_EMAIL_REFUSED } from '../lib/signupEmailPolicy';
import { withSaleDateFields } from '../utils/saleTimeZone';
import { huntPassFields, hasRankHuntPass, RANK_PASS_SELECT } from '../lib/huntPass';
import { effectiveRank, RANK_SELECT, xpTowardRank, shownXp } from '../lib/explorerRank';
import { organizerPinToSave } from '../lib/addressPin';
import { lookUpOrganizerPin } from '../services/pinLookupService';

const router = Router();

/**
 * Profile slugs that must never be claimable: they collide with top-level app routes, system paths
 * and impersonation-friendly words. Compared case-insensitively.
 */
export const RESERVED_PROFILE_SLUGS: ReadonlySet<string> = new Set([
  'admin', 'administrator', 'api', 'app', 'auth', 'login', 'logout', 'signin', 'signup', 'register',
  'settings', 'account', 'profile', 'profiles', 'user', 'users', 'me', 'organizer', 'organizers',
  'shopper', 'shoppers', 'sale', 'sales', 'item', 'items', 'crew', 'crews', 'guild', 'support', 'help',
  'about', 'contact', 'pricing', 'billing', 'checkout', 'cart', 'search', 'map', 'cities', 'city',
  'blog', 'guides', 'terms', 'privacy', 'legal', 'security', 'staff', 'team', 'teams', 'workspace',
  'finda', 'findasale', 'finda-sale', 'null', 'undefined', 'root', 'system', 'moderator', 'mod', 'official',
  'static', 'public', 'assets', 'www', 'mail', 'email', 'status', 'health', 'webhook', 'webhooks',
]);

const MAX_PROFILE_SLUG_LENGTH = 50;

/** Thrown inside the slug transaction when the XP spend is refused, so the whole transaction rolls back. */
class SlugXpError extends Error {}

/**
 * Create the TEAMS workspace for an organizer (if missing) together with its OWNER member row, so the
 * workspace middleware grants the owner access (same shape as workspaceController.createWorkspace).
 * Repairs a workspace that exists without an owner row. Never throws: onboarding must not fail on it.
 */
async function ensureTeamsWorkspace(organizer: { id: string; businessName: string }): Promise<void> {
  try {
    const existing = await prisma.organizerWorkspace.findUnique({
      where: { ownerId: organizer.id },
      select: { id: true },
    });
    let workspaceId: string | undefined = existing?.id;

    if (!workspaceId) {
      let slug = (organizer.businessName || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .substring(0, 50);
      if (!slug) slug = `workspace-${organizer.id.substring(0, 8)}`;

      for (let attempt = 0; attempt < 2 && !workspaceId; attempt++) {
        try {
          const created = await prisma.$transaction(async (tx: any) => {
            const ws = await tx.organizerWorkspace.create({
              data: { name: organizer.businessName, slug, ownerId: organizer.id },
            });
            await tx.workspaceMember.create({
              data: { workspaceId: ws.id, organizerId: organizer.id, role: 'OWNER', acceptedAt: new Date() },
            });
            return ws;
          });
          workspaceId = created.id;
        } catch (err: any) {
          if (err?.code === 'P2002' && attempt === 0) {
            const again = await prisma.organizerWorkspace.findUnique({
              where: { ownerId: organizer.id },
              select: { id: true },
            });
            if (again) {
              workspaceId = again.id; // lost a race with another request: use theirs
            } else {
              slug = `${slug}-${Math.random().toString(36).substring(2, 8)}`; // slug taken: retry once
            }
          } else {
            console.error('Error creating OrganizerWorkspace during TEAMS onboarding:', err);
            return;
          }
        }
      }
    }

    if (workspaceId) {
      const ownerRow = await prisma.workspaceMember.findFirst({
        where: { workspaceId, organizerId: organizer.id },
        select: { id: true },
      });
      if (!ownerRow) {
        try {
          await prisma.workspaceMember.create({
            data: { workspaceId, organizerId: organizer.id, role: 'OWNER', acceptedAt: new Date() },
          });
        } catch (err: any) {
          if (err?.code !== 'P2002') console.error('Error creating workspace owner member during TEAMS onboarding:', err);
        }
      }
    }
  } catch (err) {
    console.error('Error ensuring TEAMS workspace during onboarding:', err);
  }
}

// Authenticated endpoints
router.get('/purchases', authenticate, getPurchases);

// Fetch single purchase by purchase ID (for confirmation page)
router.get('/purchases/:purchaseId', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { purchaseId } = req.params;

    // Attempt to fetch by purchase ID first
    const purchase = await prisma.purchase.findUnique({
      where: { id: purchaseId },
      include: {
        item: {
          select: {
            id: true,
            title: true,
            photoUrls: true,
            listingType: true,
            auctionStartPrice: true,
          },
        },
        sale: {
          select: {
            startDate: true,
            endDate: true,
            address: true,
            city: true,
            state: true,
            zip: true,
            // #402: the buyer's own receipt page splits the amount they paid into
            // "winning bid" + "buyer premium". There is no premium at all when the organizer
            // covered it, so the page needs to know.
            coversFee: true,
            sourceName: true,
            organizer: {
              select: {
                businessName: true,
                timezone: true,
              },
            },
          },
        },
      },
    });

    if (!purchase || purchase.userId !== req.user.id) {
      return res.status(404).json({ message: 'Purchase not found' });
    }

    // Return purchase with full details
    res.json({ ...purchase, sale: purchase.sale && withSaleDateFields(purchase.sale) });
  } catch (error) {
    console.error('Error fetching purchase:', error);
    res.status(500).json({ message: 'Server error while fetching purchase' });
  }
});
router.get('/favorites', authenticate, getFavorites);
router.get('/me', authenticate, getUserProfile);

// Get user's XP status (for Early Access Cache and other XP features)
router.get('/xp-status', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        ...RANK_SELECT,
      },
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json({
      guildXp: shownXp(user.guildXp),
      explorerRank: effectiveRank(user),
    });
  } catch (error) {
    console.error('Error fetching user XP status:', error);
    res.status(500).json({ message: 'Server error while fetching XP status' });
  }
});

router.get('/leaderboard', getLeaderboard);

// GDPR Article 20: Data Export
router.get('/me/export', authenticate, exportMyData);

// CCPA Opt-Out
router.post('/me/do-not-sell', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: { ccpaOptOut: true },
    });

    res.json({
      success: true,
      message: 'Your preference has been recorded.',
    });
  } catch (error) {
    console.error('Error setting CCPA opt-out:', error);
    res.status(500).json({ message: 'Server error while recording your preference' });
  }
});

// Shopper QR code data: the shopper themself, or an organizer / register staff scanning at the POS
// (2026-10-13: was public and leaked any user's email + holds). Must come before /:id catch-all.
router.get('/qr/:userId', authenticate, getUserQRData);

// Public endpoint — must come after /me to avoid route collision
router.get('/:id/public', getPublicShopperProfile);

// New endpoints for profile enhancements
router.get('/me/bids', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const bids = await prisma.bid.findMany({
      where: {
        userId: req.user.id
      },
      include: {
        item: {
          select: {
            title: true,
            photoUrls: true
          }
        }
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    // Return bids with their actual status from the database
    res.json(bids);
  } catch (error) {
    console.error('Error fetching user bids:', error);
    res.status(500).json({ message: 'Server error while fetching bids' });
  }
});

router.get('/me/referrals', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const referrals = await prisma.referral.findMany({
      where: {
        referrerId: req.user.id
      },
      include: {
        referredUser: {
          select: {
            name: true,
            email: true
          }
        }
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    res.json(referrals);
  } catch (error) {
    console.error('Error fetching user referrals:', error);
    res.status(500).json({ message: 'Server error while fetching referrals' });
  }
});

router.get('/me/points', authenticate, getBadges);

// Profile showcase picker: the signed-in shopper's own approved UGC photos (pages/profile.tsx)
router.get('/me/ugc-photos', authenticate, getMyShowcasePhotos);

// Create or update organizer profile
// Allow any authenticated user (including SHOPPER) to register as organizer
// This enables role transition from SHOPPER to ORGANIZER while preserving existing data
router.post('/setup-organizer', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const jwt = require('jsonwebtoken');
    const { businessName, phone, address } = req.body;

    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const existing = await prisma.organizer.findUnique({ where: { userId: req.user.id } });

    if (existing) {
      // User already has organizer profile — just update it
      const updated = await prisma.organizer.update({
        where: { userId: req.user.id },
        data: {
          businessName: businessName || existing.businessName,
          phone: phone || existing.phone,
          address: address || existing.address,
          ...(address ? organizerPinToSave(existing, { address }) : {}),
        }
      });

      if (address) void lookUpOrganizerPin(updated);

      // Bugfix (2026-09-25, S-HEIDI-ORGANIZER-NO-TOKEN): this branch used to return
      // without a fresh JWT. useOrganizerSetup.ts on the frontend treats any response
      // missing `token` as a hard failure ("No token received from server") and shows
      // that to the user even though the organizer profile update above succeeded --
      // reproduced live against a real account (organizer row pre-existed without
      // ORGANIZER having made it into that user's roles array yet). Forward-sync
      // ORGANIZER into roles/role here too, mirroring the create-path below, since an
      // organizer row existing without that sync having happened is exactly the state
      // that lands a user in this branch.
      const currentRoles = req.user.roles || ['USER'];
      const newRoles = [...new Set([...currentRoles, 'ORGANIZER'])];
      const roleNeedsSync = !currentRoles.includes('ORGANIZER') || req.user.role === 'USER';

      const updatedUser = roleNeedsSync
        ? await prisma.user.update({
            where: { id: req.user.id },
            data: { roles: newRoles, ...(req.user.role === 'USER' ? { role: 'ORGANIZER' } : {}) }
          })
        : await prisma.user.findUniqueOrThrow({ where: { id: req.user.id } });

      const roleSubscription = await prisma.userRoleSubscription.findFirst({
        where: { userId: updatedUser.id, role: 'ORGANIZER' },
      });
      const subscriptionLapsed =
        roleSubscription !== null &&
        roleSubscription.tierLapsedAt !== null &&
        roleSubscription.tierResumedAt === null;

      const token = jwt.sign(
        {
          id: updatedUser.id,
          email: updatedUser.email,
          name: updatedUser.name,
          role: updatedUser.role,
          roles: updatedUser.roles,
          referralCode: updatedUser.referralCode,
          tokenVersion: updatedUser.tokenVersion,
          subscriptionTier: updated?.subscriptionTier ?? 'SIMPLE',
          subscriptionStatus: updated?.subscriptionStatus ?? null,
          subscriptionLapsed: subscriptionLapsed,
          organizerTokenVersion: updated?.tokenVersion ?? 0,
          onboardingComplete: updated?.onboardingComplete ?? false,
          guildXp: shownXp(updatedUser.guildXp),
          huntPassActive: updatedUser.huntPassActive,
          huntPassExpiry: updatedUser.huntPassExpiry,
          ...huntPassFields(updatedUser),
          ...supportSessionClaims(req.user),
        },
        process.env.JWT_SECRET!,
        { expiresIn: reissuedTokenTtl(req.user) }
      );

      return res.json({ organizer: updated && stripOrganizerCredentials(updated), created: false, token });
    }

    // 2026-12-27: an account opened on a throwaway inbox before sign-up refused them can't become an organizer either.
    // Everyone else can still set up before verifying their email; publishing is what needs a verified one (publishGate).
    if (isEmailRefusedForSignup(req.user.email, { qaBypass: hasQaBypass(req) })) {
      return res.status(403).json(SIGNUP_EMAIL_REFUSED);
    }

    // User doesn't have organizer profile yet
    // Add ORGANIZER to their roles array (for role-based access control)
    const currentRoles = req.user.roles || ['USER'];
    const newRoles = [...new Set([...currentRoles, 'ORGANIZER'])]; // Avoid duplicates

    // Create organizer profile and update user roles atomically
    const [organizer, updatedUser] = await prisma.$transaction([
      prisma.organizer.create({
        data: {
          userId: req.user.id,
          businessName: businessName || req.user.name,
          phone: phone || '',
          address: address || '',
        }
      }),
      prisma.user.update({
        where: { id: req.user.id },
        // Forward-sync the deprecated scalar role alongside the canonical roles array.
        // Never downgrade an ADMIN — only promote a plain USER to ORGANIZER.
        data: { roles: newRoles, ...(req.user.role === 'USER' ? { role: 'ORGANIZER' } : {}) }
      })
    ]);

    // S-TIER-RECONCILE: this token previously carried NO `subscriptionTier` claim.
    // AuthContext.resolveOrganizerTier() no longer falls back to 'SIMPLE', so a token
    // without the claim leaves the organizer in the UNKNOWN-tier state and
    // useOrganizerTier.canAccess() returns false for every tier above SIMPLE.
    // useOrganizerSetup.ts feeds this token straight into login(), so the organizer
    // landed on the dashboard with paid navigation hidden. Claim block copied from
    // authController.ts login() (:897) — the `organizer` row is already in hand from
    // the transaction above, so the tier costs no extra query here.
    //
    // Feature #75: lapse state must travel WITH the tier. Shipping subscriptionTier
    // without subscriptionLapsed would let a lapsed organizer's PRO/TEAMS features
    // un-gate on the client (AuthContext defaults a missing lapse flag to false).
    const roleSubscription = await prisma.userRoleSubscription.findFirst({
      where: { userId: updatedUser.id, role: 'ORGANIZER' },
    });
    const subscriptionLapsed =
      roleSubscription !== null &&
      roleSubscription.tierLapsedAt !== null &&
      roleSubscription.tierResumedAt === null;

    // Generate fresh JWT with updated roles
    const token = jwt.sign(
      {
        id: updatedUser.id,
        email: updatedUser.email,
        name: updatedUser.name,
        role: updatedUser.role,
        roles: updatedUser.roles,
        referralCode: updatedUser.referralCode,
        tokenVersion: updatedUser.tokenVersion,
        subscriptionTier: organizer?.subscriptionTier ?? 'SIMPLE',
        subscriptionStatus: organizer?.subscriptionStatus ?? null,
        subscriptionLapsed: subscriptionLapsed, // Feature #75: Tier lapse state
        organizerTokenVersion: organizer?.tokenVersion ?? 0,
        onboardingComplete: organizer?.onboardingComplete ?? false,
        guildXp: shownXp(updatedUser.guildXp), // Phase 2a: Explorer's Guild XP
        huntPassActive: updatedUser.huntPassActive,
        huntPassExpiry: updatedUser.huntPassExpiry,
        ...huntPassFields(updatedUser),
        ...supportSessionClaims(req.user),
      },
      process.env.JWT_SECRET!,
      { expiresIn: reissuedTokenTtl(req.user) }
    );

    res.status(201).json({ organizer: stripOrganizerCredentials(organizer), created: true, token });
    void lookUpOrganizerPin(organizer);
  } catch (error) {
    console.error('Error setting up organizer profile:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Update user's sale interest categories (for buyer-to-sale matching)
router.patch('/me/interests', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { categoryInterests } = req.body;

    // Validate that categoryInterests is an array of strings
    if (!Array.isArray(categoryInterests)) {
      return res.status(400).json({ message: 'categoryInterests must be an array' });
    }

    // Optionally validate against known categories
    const knownCategories = [
      'furniture', 'decor', 'vintage', 'textiles', 'collectibles', 'art',
      'antiques', 'jewelry', 'books', 'tools', 'electronics', 'clothing', 'home', 'other'
    ];
    const validInterests = categoryInterests.filter((cat: string) => knownCategories.includes(cat));

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: { categoryInterests: validInterests },
      select: { id: true, email: true, name: true, categoryInterests: true }
    });

    res.json(updated);
  } catch (error) {
    console.error('Error updating user interests:', error);
    res.status(500).json({ message: 'Server error while updating interests' });
  }
});

// Update user's notification preferences and profile settings
router.patch('/me', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { notificationPrefs, profileSlug, purchasesVisible, teamsOnboardingComplete, name, phone } = req.body;

    // Validate notification preferences if provided
    // (arrays, strings and oversized documents are rejected; null/undefined mean "not sent")
    if (notificationPrefs) {
      const prefsError = validateIncomingNotificationPrefs(notificationPrefs);
      if (prefsError) {
        return res.status(400).json({ message: prefsError });
      }
    }

    // ADR-126 §9.2 (2026-09-16): phone is now genuinely shopper-settable from Account
    // Settings -- this is the account's OWN phone number (see schema.prisma's comment on
    // User.phone for why this is deliberately separate from any per-Address.phone).
    // Loose validation only (digits, spaces, dashes, parens, leading +), same permissive
    // shape organizer-entered phone numbers already use elsewhere in this codebase --
    // this is a contact number, not something billed against, so no carrier-format check.
    if (phone !== undefined && phone !== null) {
      if (typeof phone !== 'string') {
        return res.status(400).json({ message: 'Phone must be a string' });
      }
      const trimmedPhone = phone.trim();
      if (trimmedPhone && !/^[\d\s()+-]{7,30}$/.test(trimmedPhone)) {
        return res.status(400).json({ message: 'Enter a valid phone number' });
      }
    }

    // Validate profile slug if provided (alphanumeric, dash, underscore). null or '' clears it.
    if (profileSlug !== undefined && profileSlug !== null && typeof profileSlug !== 'string') {
      return res.status(400).json({ message: 'Profile slug must be a string' });
    }
    if (profileSlug && !/^[a-zA-Z0-9_-]+$/.test(profileSlug)) {
      return res.status(400).json({
        message: 'Profile slug can only contain letters, numbers, dashes, and underscores'
      });
    }
    if (profileSlug && profileSlug.length > MAX_PROFILE_SLUG_LENGTH) {
      return res.status(400).json({ message: `Profile slug must be ${MAX_PROFILE_SLUG_LENGTH} characters or fewer` });
    }
    if (profileSlug && RESERVED_PROFILE_SLUGS.has(profileSlug.toLowerCase())) {
      return res.status(400).json({ message: 'That profile slug is reserved. Please choose a different one.' });
    }

    if (purchasesVisible !== undefined && typeof purchasesVisible !== 'boolean') {
      return res.status(400).json({ message: 'purchasesVisible must be true or false' });
    }
    if (teamsOnboardingComplete !== undefined && typeof teamsOnboardingComplete !== 'boolean') {
      return res.status(400).json({ message: 'teamsOnboardingComplete must be true or false' });
    }

    // Validate display name if provided
    if (name !== undefined && name !== null) {
      if (typeof name !== 'string') {
        return res.status(400).json({ message: 'Display name must be a string' });
      }
      if (name.trim().length === 0) {
        return res.status(400).json({ message: 'Display name cannot be empty' });
      }
      if (name.length > 100) {
        return res.status(400).json({ message: 'Display name must be 100 characters or less' });
      }
    }

    // XP-gate for profileSlug: only a FIRST-time slug costs XP. This is a pre-check for a friendly
    // message; the actual spend happens inside the SAME transaction as the slug write below, so a
    // slug that turns out to be taken (P2002) rolls the XP back and never costs the user anything.
    const SLUG_XP_COST = 1500;
    let chargeForSlug = false;
    if (profileSlug !== undefined && profileSlug) {
      const currentUser = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { profileSlug: true, guildXp: true },
      });

      if (currentUser && !currentUser.profileSlug) {
        const spendable = await getSpendableXp(req.user.id);
        if (spendable < SLUG_XP_COST) {
          const shortfall = SLUG_XP_COST - spendable;
          return res.status(400).json({
            message: `Setting a custom profile slug requires ${SLUG_XP_COST} XP. You need ${shortfall} more XP.`,
            xpNeeded: shortfall,
            spendableXp: spendable,
          });
        }
        chargeForSlug = true;
      }
      // If user already has a slug, allow free update (no XP cost)
    }

    const updateData: any = {};
    if (notificationPrefs) {
      // Shallow merge, never a wholesale replace: a stale client that only knows some keys must not
      // wipe the others. An explicit null value deletes that key. See utils/notificationPrefsMerge.ts.
      const current = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { notificationPrefs: true },
      });
      const merged = mergeNotificationPrefs(current?.notificationPrefs, notificationPrefs);
      // The cap applies to the MERGED document too: many small PATCHes must not grow it without bound.
      const mergedError = validateMergedNotificationPrefs(merged);
      if (mergedError) {
        return res.status(400).json({ message: mergedError });
      }
      updateData.notificationPrefs = merged;
    }
    if (profileSlug !== undefined) {
      updateData.profileSlug = profileSlug || null;
    }
    if (purchasesVisible !== undefined) {
      updateData.purchasesVisible = purchasesVisible;
    }
    if (name !== undefined && name !== null) {
      updateData.name = name.trim();
    }
    if (phone !== undefined) {
      updateData.phone = phone === null ? null : (phone.trim() || null);
    }
    if (teamsOnboardingComplete !== undefined) {
      if (teamsOnboardingComplete === true) {
        // Completing TEAMS onboarding is only meaningful (and only allowed) for an organizer whose
        // paid plan is TEAMS. Organizer.subscriptionTier is the truth (see utils/tierAccess.ts).
        const organizer = await prisma.organizer.findUnique({
          where: { userId: req.user.id },
          select: { id: true, businessName: true, subscriptionTier: true },
        });
        if (!organizer || !organizerHasTier(organizer.subscriptionTier, 'TEAMS')) {
          return res.status(403).json({
            message: 'TEAMS subscription required to complete TEAMS onboarding.',
            code: 'TIER_REQUIRED',
          });
        }
        updateData.teamsOnboardingComplete = true;
        // Ensure the OrganizerWorkspace exists WITH its owner member row.
        await ensureTeamsWorkspace({ id: organizer.id, businessName: organizer.businessName });
      } else {
        updateData.teamsOnboardingComplete = false;
      }
    }

    const updateArgs = {
      where: { id: req.user.id },
      data: updateData,
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        streakPoints: true,
        notificationPrefs: true,
        profileSlug: true,
        purchasesVisible: true,
        teamsOnboardingComplete: true,
        guildXp: true,
        roles: true,
      },
    };

    let updated;
    if (chargeForSlug) {
      // XP spend and slug write in ONE transaction: a P2002 (slug taken) or any other failure rolls
      // the spend back. The slug is re-read inside the transaction so two racing requests cannot both
      // be charged for the same first-time unlock.
      updated = await prisma.$transaction(async (tx) => {
        const fresh = await tx.user.findUnique({ where: { id: req.user!.id }, select: { profileSlug: true } });
        if (fresh && !fresh.profileSlug) {
          const spendSuccess = await spendXp(
            req.user!.id,
            SLUG_XP_COST,
            'PROFILE_SLUG_UNLOCK',
            { description: `Set custom profile slug: ${profileSlug}` },
            tx as any,
          );
          if (!spendSuccess) {
            throw new SlugXpError();
          }
        }
        return tx.user.update(updateArgs);
      });
    } else {
      updated = await prisma.user.update(updateArgs);
    }

    res.json({ ...updated, guildXp: shownXp(updated.guildXp) });
  } catch (error: any) {
    console.error('Error updating user preferences:', error);
    if (error instanceof SlugXpError) {
      return res.status(400).json({ message: 'Failed to spend XP. Please try again. You were not charged.' });
    }
    // Handle unique constraint violation for profileSlug
    if (error.code === 'P2002' && error.meta?.target?.includes('profileSlug')) {
      return res.status(409).json({ message: 'This profile slug is already taken' });
    }
    res.status(500).json({ message: 'Server error while updating preferences' });
  }
});

// ADR-126 (2026-09-16): saved shipping addresses -- opt-in only, see addressController.ts.
router.get('/me/addresses', authenticate, listMyAddresses);
router.post('/me/addresses', authenticate, createMyAddress);
router.patch('/me/addresses/:id', authenticate, updateMyAddress);
router.delete('/me/addresses/:id', authenticate, deleteMyAddress);
router.get('/me/checkout-address-defaults', authenticate, getCheckoutAddressDefaults);

// Phase 2a: Hunt Pass trial activation
router.post('/hunt-pass/trial', authenticate, activateHuntPassTrial);

// Brand Follow routes
router.get('/:userId/brand-follows', authenticate, getBrandFollows);
router.post('/:userId/brand-follows', authenticate, addBrandFollow);
router.delete('/:userId/brand-follows/:brandFollowId', authenticate, removeBrandFollow);

// Account deletion
router.delete('/me', authenticate, deleteAccount);

// Phase 2c: Custom Map Pin (XP sink)
router.post('/me/custom-map-pin', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const { pin } = req.body;

    if (!pin || typeof pin !== 'string') {
      return res.status(400).json({ message: 'pin is required and must be a string.' });
    }

    if (pin.length === 0 || pin.length > 4) {
      return res.status(400).json({ message: 'pin must be 1-4 characters long.' });
    }

    // Get user's current XP
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { guildXp: true },
    });

    if (!user || user.guildXp < 75) {
      const currentXp = shownXp(user?.guildXp);
      return res.status(400).json({
        message: `Custom Map Pin costs 75 XP. You have ${currentXp} XP.`,
      });
    }

    // Spend the XP
    const spendSuccess = await spendXp(req.user.id, 75, 'CUSTOM_MAP_PIN', {
      description: `Set custom map pin: ${pin}`,
    });

    if (!spendSuccess) {
      return res.status(400).json({
        message: 'Failed to spend XP. Please try again.',
      });
    }

    // Set custom map pin
    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: { customMapPin: pin },
      select: { customMapPin: true },
    });

    res.json({ customMapPin: updatedUser.customMapPin });
  } catch (error: any) {
    console.error('Error setting custom map pin:', error);
    res.status(500).json({ message: 'Server error while setting custom map pin' });
  }
});

// Phase 2c: Profile Showcase Slots — Unlock next slot
router.post('/me/showcase-slot/unlock', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { guildXp: true, showcaseSlots: true },
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    let costXp: number;
    let newSlotCount: number;

    if (user.showcaseSlots === 1) {
      costXp = 250; // Bronze slot — D-XP-005
      newSlotCount = 2;
    } else if (user.showcaseSlots === 2) {
      costXp = 350; // Silver slot — D-XP-005
      newSlotCount = 3;
    } else {
      return res.status(400).json({ message: 'All showcase slots already unlocked.' });
    }

    if (user.guildXp < costXp) {
      return res.status(400).json({
        message: `Unlocking next showcase slot costs ${costXp} XP. You have ${shownXp(user.guildXp)} XP.`,
      });
    }

    // Determine sink type based on which slot is being unlocked
    const sinkType = newSlotCount === 2 ? 'PROFILE_SHOWCASE_SLOT_2' : 'PROFILE_SHOWCASE_SLOT_3';

    // Spend the XP
    const spendSuccess = await spendXp(req.user.id, costXp, sinkType, {
      description: `Unlock showcase slot ${newSlotCount}`,
    });

    if (!spendSuccess) {
      return res.status(400).json({
        message: 'Failed to spend XP. Please try again.',
      });
    }

    // Update showcase slots count
    const updatedUser = await prisma.user.update({
      where: { id: req.user.id },
      data: { showcaseSlots: newSlotCount },
      select: { showcaseSlots: true },
    });

    res.json({ showcaseSlots: updatedUser.showcaseSlots });
  } catch (error: any) {
    console.error('Error unlocking showcase slot:', error);
    res.status(500).json({ message: 'Server error while unlocking showcase slot' });
  }
});

// Phase 2c: Profile Showcase Slots — Pin/unpin haul post to slot
router.put('/me/showcase/:slotIndex', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const { slotIndex } = req.params;
    const { ugcPhotoId } = req.body;

    const slotIdx = parseInt(slotIndex, 10);
    if (isNaN(slotIdx) || slotIdx < 0 || slotIdx > 2) {
      return res.status(400).json({ message: 'slotIndex must be 0, 1, or 2.' });
    }

    // Validate user has unlocked this slot
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { showcaseSlots: true },
    });

    if (!user || slotIdx >= user.showcaseSlots) {
      return res.status(403).json({ message: 'This showcase slot is not unlocked.' });
    }

    // If ugcPhotoId is provided, validate it belongs to this user
    if (ugcPhotoId !== null && ugcPhotoId !== undefined) {
      const ugcPhoto = await prisma.uGCPhoto.findUnique({
        where: { id: ugcPhotoId },
        select: { userId: true },
      });

      if (!ugcPhoto || ugcPhoto.userId !== req.user.id) {
        return res.status(403).json({ message: 'This haul post does not belong to you.' });
      }
    }

    // Upsert showcase record
    const showcase = await prisma.userShowcase.upsert({
      where: {
        userId_slotIndex: {
          userId: req.user.id,
          slotIndex: slotIdx,
        },
      },
      update: {
        ugcPhotoId: ugcPhotoId || null,
        updatedAt: new Date(),
      },
      create: {
        userId: req.user.id,
        slotIndex: slotIdx,
        ugcPhotoId: ugcPhotoId || null,
      },
      include: {
        ugcPhoto: {
          select: {
            id: true,
            photoUrl: true,
            caption: true,
            linkedItemIds: true,
          },
        },
      },
    });

    res.json(showcase);
  } catch (error: any) {
    console.error('Error updating showcase slot:', error);
    res.status(500).json({ message: 'Server error while updating showcase slot' });
  }
});

// Phase 2c: Profile Showcase Slots — Get shopper's showcase (public endpoint)
router.get('/:userId/showcase', async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.params;

    const showcases = await prisma.userShowcase.findMany({
      where: { userId },
      orderBy: { slotIndex: 'asc' },
      include: {
        ugcPhoto: {
          select: {
            id: true,
            photoUrl: true,
            caption: true,
            linkedItemIds: true,
          },
        },
      },
    });

    res.json(showcases);
  } catch (error: any) {
    console.error('Error fetching user showcases:', error);
    res.status(500).json({ message: 'Server error while fetching showcases' });
  }
});

// Phase 2a: Get user's rank info (rank, XP progress, unlocked perks, rank history)
router.get('/:id/rank-info', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;

    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        ...RANK_PASS_SELECT,
        rankUpHistory: true,
      },
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const rank = effectiveRank(user);
    const progressInfo = getRankProgressInfo(xpTowardRank(user), rank);
    const benefits = getRankBenefits(rank);

    // Build list of human-readable perks
    const perksUnlocked: string[] = [];
    if (benefits.holdDurationMinutes > 30) {
      perksUnlocked.push(`${benefits.holdDurationMinutes}-minute holds`);
    }
    if (benefits.maxConcurrentHolds > 1) {
      perksUnlocked.push(`${benefits.maxConcurrentHolds} concurrent holds`);
    }
    if (benefits.wishlistSlots === 'unlimited') {
      perksUnlocked.push('Unlimited wishlist slots');
    } else if (benefits.wishlistSlots > 1) {
      perksUnlocked.push(`${benefits.wishlistSlots} wishlist slots`);
    }
    if (typeof benefits.confirmationSkipsPerSale === 'number' ? benefits.confirmationSkipsPerSale > 0 : benefits.confirmationSkipsPerSale === 'all') {
      const skipsText = benefits.confirmationSkipsPerSale === 'all'
        ? 'Auto-confirm all holds'
        : `Skip ${benefits.confirmationSkipsPerSale} hold confirmation${typeof benefits.confirmationSkipsPerSale === 'number' && benefits.confirmationSkipsPerSale > 1 ? 's' : ''} per sale`;
      perksUnlocked.push(skipsText);
    }
    if (benefits.legendaryEarlyAccessHours > 0) {
      perksUnlocked.push(`${benefits.legendaryEarlyAccessHours}-hour legendary early access`);
    }
    // The member's own answer follows their pass. For anyone else it is what the rank includes: a missing line on another
    // account would show that it is flagged or suspended.
    const isSelf = req.user?.id === id;
    if (isSelf ? hasRankHuntPass(user) : rank === 'GRANDMASTER') {
      perksUnlocked.push('Hunt Pass included free: see Rare and Legendary items right away');
    }
    if (benefits.microSinksAvailable.scoutReveal) {
      perksUnlocked.push('Micro-sinks (scout reveal, haul unboxing, bump post)');
    }

    res.json({
      currentRank: rank,
      nextRankXp: progressInfo.nextRankXp,
      // A member's XP is theirs to see. The percentage goes with it, since it gives the same number away, and so does the
      // history, which holds the balance and the time of every rank up.
      ...(isSelf ? {
        guildXp: shownXp(user.guildXp),
        xpToNextRank: progressInfo.xpToNextRank,
        percentToNextRank: progressInfo.percentToNextRank,
        rankUpHistory: user.rankUpHistory || [],
      } : {}),
      perksUnlocked,
      unlockedPerks: benefits,
    });
  } catch (error) {
    console.error('Error fetching user rank info:', error);
    res.status(500).json({ message: 'Failed to fetch rank info' });
  }
});

export default router;
