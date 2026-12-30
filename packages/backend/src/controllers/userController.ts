import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { countUserLedgerBlockers, describeUserLedgerBlockers } from '../services/ledgerDeletionGuards'; // 2026-11-05: ledger FKs are RESTRICT
import { AuthRequest } from '../middleware/auth';
import { resolveOrganizerOrTeamMember } from '../utils/posAuth';
import { isAdminViewer } from '../utils/saleStaffAccess';
import { stripSensitiveUserFields } from '../utils/authSecurity';
import { firstNameLastInitial, publicMemberLabel } from '../utils/publicDisplayName';
import { handOffCrewsBeforeUserDeletion } from '../services/crewService'; // crew founder/memberCount handoff before user.delete
import { deleteQueuedEmails } from '../services/deferredEmailQueue';
import { withSaleDateFields } from '../utils/saleTimeZone';
import { HUNT_PASS_INCLUDED_CODE, HUNT_PASS_SELECT, hasRankHuntPass, huntPassFields } from '../lib/huntPass';
import { effectiveRank, RANK_SELECT, withHeldRank } from '../lib/explorerRank';

// Helper function to convert Decimal values to numbers recursively
const convertDecimalsToNumbers = (obj: any) => {
  if (!obj) return obj;
  
  const converted: any = {};
  for (const key in obj) {
    if (obj[key] && typeof obj[key] === 'object' && 'toNumber' in obj[key]) {
      // Convert Decimal to number
      converted[key] = obj[key].toNumber();
    } else if (Array.isArray(obj[key])) {
      // Recursively process arrays
      converted[key] = obj[key].map((item: any) => 
        typeof item === 'object' ? convertDecimalsToNumbers(item) : item
      );
    } else if (obj[key] && typeof obj[key] === 'object' && !(obj[key] instanceof Date)) {
      // Recursively process nested objects (skip Date — they serialize correctly as-is)
      converted[key] = convertDecimalsToNumbers(obj[key]);
    } else {
      converted[key] = obj[key];
    }
  }
  return converted;
};

export const getPurchases = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const purchases = await prisma.purchase.findMany({
      where: {
        userId: req.user.id,
      },
      include: {
        item: {
          select: {
            id: true,
            title: true,
            photoUrls: true,
          },
        },
        sale: {
          select: {
            id: true, title: true, lat: true, lng: true,
            startDate: true, endDate: true, address: true, city: true, state: true, zip: true, sourceName: true,
            organizer: {
              select: {
                businessName: true,
                timezone: true,
                user: { select: { name: true } },
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
      take: 50,
    });

    // Convert Decimal values to numbers and serialize dates to ISO strings
    const convertedPurchases = purchases.map((purchase: any) => {
      const converted = convertDecimalsToNumbers(purchase);
      return {
        ...converted,
        sale: converted.sale && withSaleDateFields(converted.sale),
        createdAt: converted.createdAt instanceof Date ? converted.createdAt.toISOString() : converted.createdAt,
        updatedAt: converted.updatedAt instanceof Date ? converted.updatedAt.toISOString() : converted.updatedAt,
      };
    });

    res.json(convertedPurchases);
  } catch (error) {
    console.error('Error fetching purchases:', error);
    res.status(500).json({ message: 'Server error while fetching purchases' });
  }
};

export const getFavorites = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const favorites = await prisma.favorite.findMany({
      where: {
        userId: req.user.id,
      },
      include: {
        sale: {
          select: {
            id: true,
            title: true,
            startDate: true,
            endDate: true,
            city: true,
            state: true,
            photoUrls: true,
            sourceName: true,
            organizer: { select: { timezone: true } },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
      take: 50,
    });

    res.json(favorites.map((f) => ({ ...f, sale: f.sale && withSaleDateFields(f.sale) })));
  } catch (error) {
    console.error('Error fetching favorites:', error);
    res.status(500).json({ message: 'Server error while fetching favorites' });
  }
};

/** Copy of an Organizer row without the stored keys of its connected accounts. Safe to apply twice. */
function withoutConnectedAccountKeys<T extends Record<string, any>>(organizer: T) {
  const { squareAccessTokenEncrypted, squareRefreshTokenEncrypted, shopifyAccessToken, ...safe } = organizer;
  return safe;
}

export const getUserProfile = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: {
        userBadges: {
          include: {
            badge: true
          }
        },
        organizer: true
      }
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Same rule as /auth/me: never the password, account tokens or internal columns, nor connected-account keys.
    const safeUser = stripSensitiveUserFields(user);
    res.json({
      ...safeUser,
      explorerRank: effectiveRank(user),
      ...huntPassFields(user),
      organizer: user.organizer ? withoutConnectedAccountKeys(user.organizer) : null,
    });
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ message: 'Server error while fetching user profile' });
  }
};

export const getLeaderboard = async (req: Request, res: Response) => {
  try {
    const users = await prisma.user.findMany({
      where: {
        role: 'USER'
      },
      orderBy: {
        streakPoints: 'desc'
      },
      take: 10,
      select: {
        name: true,
        notificationPrefs: true, // read for the public-name choice only, never sent
        streakPoints: true,
        userBadges: {          // ✅ FIXED: use 'userBadges' not 'UserBadge'
          select: {
            badge: {
              select: {
                name: true,
                iconUrl: true
              }
            }
          }
        }
      }
    });

    // Public board: the shared public-name rule, and no account ids.
    res.json(
      users.map(({ name, notificationPrefs, ...entry }) => ({
        ...entry,
        name: publicMemberLabel(name, notificationPrefs),
      }))
    );
  } catch (error) {
    console.error('Error fetching leaderboard:', error);
    res.status(500).json({ message: 'Server error while fetching leaderboard' });
  }
};

export const awardBadge = async (userId: string, badgeCriteriaType: string, count: number) => {
  try {
    // Find badges that match the criteria
    const badges = await prisma.badge.findMany({
      where: {
        criteria: {
          path: ['type'],
          equals: badgeCriteriaType
        }
      },
      take: 50,
    });

    for (const badge of badges) {
      const badgeCriteria = JSON.parse(JSON.stringify(badge.criteria));
      
      // Check if user qualifies for this badge
      if (count >= badgeCriteria.count) {
        // Check if user already has this badge
        const existingUserBadge = await prisma.userBadge.findUnique({
          where: {
            userId_badgeId: {
              userId,
              badgeId: badge.id
            }
          }
        });

        if (!existingUserBadge) {
          // Award the badge
          await prisma.userBadge.create({
            data: {
              userId,
              badgeId: badge.id
            }
          });

          console.info(`Awarded badge "${badge.name}" to user ${userId}`);

          // Notify user of new badge
          await prisma.notification.create({
            data: {
              userId,
              title: 'New Badge Earned!',
              body: `Congratulations! You've earned the "${badge.name}" badge.`,
              type: 'badge'
            }
          }).catch(() => {/* non-critical — badge still awarded */});
        }
      }
    }
  } catch (error) {
    console.error('Error awarding badge:', error);
  }
};

// DELETED: handlePurchaseBadge — S268 gamification cleanup
// Old purchase-count-based badges replaced by explorer rank system (guildXp)
// Badge triggers are now rank-based: Initiate→Scout→Ranger→Sage→Grandmaster

// Call this function when a user creates a favorite
export const handleFavoriteBadge = async (userId: string) => {
  try {
    // Count user's favorites
    const favoriteCount = await prisma.favorite.count({
      where: { userId }
    });

    // Award badge based on favorite count
    await awardBadge(userId, 'sales_visited', favoriteCount);
  } catch (error) {
    console.error('Error handling favorite badge:', error);
  }
};

// Call this function when a user refers someone
export const handleReferralBadge = async (userId: string) => {
  try {
    // Count user's referrals
    const referralCount = await prisma.referral.count({
      where: { referrerId: userId }
    });

    // Award badge based on referral count
    await awardBadge(userId, 'referrals_made', referralCount);
  } catch (error) {
    console.error('Error handling referral badge:', error);
  }
};

// DELETED: handlePointsBadge — S268 gamification cleanup
// Old purchase-points-based badges removed (replaced by explorer rank system)

// Call this function when a user checks in early
export const handleEarlyBirdBadge = async (userId: string, checkInTime: Date) => {
  try {
    // Check if check-in time is before 9 AM
    const hour = checkInTime.getHours();
    if (hour < 9) {
      // Count early check-ins
      const earlyCheckIns = await prisma.lineEntry.count({
        where: {
          userId,
          enteredAt: {
            not: null,
            lte: new Date(checkInTime.setHours(9, 0, 0, 0)) // Before 9 AM
          }
        }
      });
      
      // Award badge based on early check-in count
      await awardBadge(userId, 'early_check_ins', earlyCheckIns);
    }
  } catch (error) {
    console.error('Error handling early bird badge:', error);
  }
};

// Call this function when a user visits sales in different cities
export const handleExplorerBadge = async (userId: string) => {
  try {
    // Get distinct cities user has visited
    const visitedCities = await prisma.sale.findMany({
      where: {
        lineEntries: {
          some: {
            userId,
            status: 'ENTERED'
          }
        }
      },
      select: {
        city: true
      },
      distinct: ['city'],
      take: 50,
    });

    // Award badge based on number of cities visited
    await awardBadge(userId, 'cities_visited', visitedCities.length);
  } catch (error) {
    console.error('Error handling explorer badge:', error);
  }
};

// CD2 Phase 3: First Sale badge — awarded when a shopper completes their first purchase
export const handleFirstSaleBadge = async (userId: string) => {
  try {
    // Count user's purchases
    const purchaseCount = await prisma.purchase.count({
      where: { userId }
    });

    // Award badge only on first purchase
    if (purchaseCount === 1) {
      await awardBadge(userId, 'first_purchase', 1);
    }
  } catch (error) {
    console.error('Error handling first sale badge:', error);
  }
};

// CD2 Phase 3: Explorer badge — awarded when a shopper views 10 distinct sales (via favorites or line entries)
export const handleSalesViewedBadge = async (userId: string) => {
  try {
    // Count distinct sales the user has interacted with (favorited or entered line)
    const [favoriteCount, lineEntryCount] = await Promise.all([
      prisma.favorite.findMany({
        where: { userId, saleId: { not: null } },
        select: { saleId: true },
        distinct: ['saleId']
      }),
      prisma.lineEntry.findMany({
        where: { userId },
        select: { saleId: true },
        distinct: ['saleId']
      })
    ]);

    // Combine and deduplicate
    const uniqueSales = new Set([
      ...favoriteCount.map(f => f.saleId).filter(Boolean),
      ...lineEntryCount.map(l => l.saleId)
    ]);

    // Award badge when user has viewed 10+ distinct sales
    if (uniqueSales.size >= 10) {
      await awardBadge(userId, 'sales_viewed', uniqueSales.size);
    }
  } catch (error) {
    console.error('Error handling sales viewed badge:', error);
  }
};

// CD2 Phase 3: Local Legend — awarded when user reaches 500 streak points
export const handleLegendBadge = async (userId: string) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { streakPoints: true }
    });

    if (user && user.streakPoints >= 500) {
      await awardBadge(userId, 'grand_rapids_legend', user.streakPoints);
    }
  } catch (error) {
    console.error('Error handling legend badge:', error);
  }
};

// Public: get shopper's public profile
export const getPublicShopperProfile = async (req: Request, res: Response) => {
  try {
    const userId = req.params.id;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        notificationPrefs: true, // read for the public-name choice only, never sent
        createdAt: true,
        role: true,
        streakPoints: true,
        profileSlug: true,
        purchasesVisible: true,
        userBadges: {
          include: {
            badge: {
              select: {
                id: true,
                name: true,
                description: true,
                iconUrl: true,
              }
            }
          }
        },
        _count: {
          select: {
            purchases: true,
            favorites: true,
            wishlists: true,
            reviews: true,
          }
        }
      }
    });

    if (!user) {
      return res.status(404).json({ message: 'Shopper not found' });
    }

    // Calculate streak days from visitStreak (using UserStreak model if needed)
    const visitStreak = await prisma.userStreak.findFirst({
      where: { userId, type: 'visit' },
      select: { currentStreak: true }
    });

    // Fetch recent purchases if purchasesVisible is true
    let purchases: any[] | null = null;
    if (user.purchasesVisible) {
      const purchaseData = await prisma.purchase.findMany({
        where: { userId },
        select: {
          id: true,
          createdAt: true,
          item: {
            select: {
              id: true,
              title: true,
              photoUrls: true,
              price: true,
            }
          },
          sale: {
            select: {
              id: true,
              title: true,
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        take: 12,
      });
      purchases = purchaseData.map((p: any) => ({
        id: p.id,
        createdAt: p.createdAt,
        item: {
          id: p.item.id,
          title: p.item.title,
          photoUrls: p.item.photoUrls,
          estimatedValue: p.item.estimatedValue ? convertDecimalsToNumbers({ value: p.item.estimatedValue }).value : null,
        },
        sale: p.sale,
      }));
    }

    const responseBody: any = {
      id: user.id,
      name: publicMemberLabel(user.name, user.notificationPrefs, 'FindA.Sale shopper'),
      createdAt: user.createdAt,
      role: user.role,
      streakPoints: user.streakPoints,
      profileSlug: user.profileSlug,
      purchasesVisible: user.purchasesVisible,
      totalPurchases: user._count.purchases,
      totalFavorites: user._count.favorites,
      totalWishlists: user._count.wishlists,
      totalReviews: user._count.reviews,
      streakDays: visitStreak?.currentStreak ?? 0,
      badges: user.userBadges?.map((ub: any) => ({
        id: ub.badge.id,
        name: ub.badge.name,
        description: ub.badge.description,
        iconUrl: ub.badge.iconUrl,
      })) || [],
    };

    if (purchases !== null) {
      responseBody.purchases = purchases;
    }

    res.json(responseBody);
  } catch (error) {
    console.error('Error fetching public shopper profile:', error);
    res.status(500).json({ message: 'Server error while fetching profile' });
  }
};

export const getBadges = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const userBadges = await prisma.userBadge.findMany({
      where: {
        userId: req.user.id,
      },
      include: {
        badge: {
          select: {
            id: true,
            name: true,
            description: true,
            iconUrl: true,
          },
        },
      },
      orderBy: {
        awardedAt: 'desc',
      },
    });

    res.json({
      badges: userBadges.map((ub) => ({
        id: ub.id,
        badgeId: ub.badgeId,
        awardedAt: ub.awardedAt,
        badge: ub.badge,
      })),
    });
  } catch (error) {
    console.error('Error fetching user badges:', error);
    res.status(500).json({ message: 'Server error while fetching badges' });
  }
};

/**
 * Phase 2a: Activate 7-day Hunt Pass free trial (first-time only)
 * POST /api/hunt-pass/trial
 */
export const activateHuntPassTrial = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const userId = req.user.id;

    // Check if user has ever had Hunt Pass (huntPassExpiry is null if never had it)
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: HUNT_PASS_SELECT,
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (hasRankHuntPass(user)) {
      return res.status(409).json({
        code: HUNT_PASS_INCLUDED_CODE,
        message: 'Hunt Pass is already included free with your Grandmaster rank. No trial is needed.',
      });
    }

    // If huntPassExpiry is set (not null), user has already used trial or had active pass
    if (user.huntPassExpiry !== null) {
      return res.status(409).json({
        message: 'Hunt Pass trial already used or subscription already active',
      });
    }

    // Grant 7-day free trial
    const trialExpiryDate = new Date();
    trialExpiryDate.setDate(trialExpiryDate.getDate() + 7);

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        huntPassActive: true,
        huntPassExpiry: trialExpiryDate,
      },
      select: HUNT_PASS_SELECT,
    });

    res.json({
      message: 'Hunt Pass trial activated! Enjoy 7 days of 1.5x XP and early access.',
      huntPassActive: updatedUser.huntPassActive,
      huntPassExpiry: updatedUser.huntPassExpiry,
      ...huntPassFields(updatedUser),
    });
  } catch (error) {
    console.error('Error activating Hunt Pass trial:', error);
    res.status(500).json({ message: 'Server error while activating trial' });
  }
};

/** Has this shopper ever held, bought or shared a cart at one of this organizer's sales? */
async function shopperHasDealtWithOrganizer(shopperId: string, organizerId: string): Promise<boolean> {
  const [hold, purchase, sharedCart] = await Promise.all([
    prisma.itemReservation.findFirst({ where: { userId: shopperId, item: { sale: { organizerId } } }, select: { id: true } }),
    prisma.purchase.findFirst({ where: { userId: shopperId, sale: { organizerId } }, select: { id: true } }),
    prisma.pOSSession.findFirst({ where: { shopperId, organizerId }, select: { id: true } }),
  ]);
  return Boolean(hold || purchase || sharedCart);
}

// Feature: Shopper Account QR Code — POS Integration
// GET /api/users/qr/:userId (authenticate)
// Returns shopper name + active holds for POS scanning.
// 2026-10-13 (security): this used to be fully public and returned ANY user's email plus every active
// hold to an anonymous caller. Now: the shopper themself (own QR card: CartDrawer, shopper dashboard),
// an admin, or an organizer / register team member scanning at the POS (resolveOrganizerOrTeamMember).
// A scanning organizer only sees holds on their OWN sales, and the QR image is generated for the
// shopper themself only. The shopper's full name and email are part of the answer only once the shopper has dealt
// with that organizer (a hold, a purchase or a shared cart); until then the register shows "Sam D." and no email.
export const getUserQRData = async (req: AuthRequest, res: Response) => {
  try {
    const { userId } = req.params;
    const viewer = req.user;
    if (!viewer?.id) {
      return res.status(401).json({ message: 'Authentication required' });
    }
    const isSelf = viewer.id === userId;
    let scopeOrganizerId: string | null = null;
    if (!isSelf && !isAdminViewer(viewer)) {
      const actor = await resolveOrganizerOrTeamMember(req, res, { requireStripe: false });
      if (!actor) return; // 403/404 already sent
      scopeOrganizerId = actor.id;
    }

    // Fetch user and active holds (PENDING or CONFIRMED status only)
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
      },
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Fetch active holds (PENDING or CONFIRMED) with item details
    const holds = await prisma.itemReservation.findMany({
      where: {
        userId,
        status: {
          in: ['PENDING', 'CONFIRMED'],
        },
        ...(scopeOrganizerId ? { item: { sale: { organizerId: scopeOrganizerId } } } : {}),
      },
      include: {
        item: {
          select: {
            id: true,
            title: true,
            price: true,
            saleId: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    // Format holds response
    // 2026-08-26 fix: added expiresAt -- the frontend's HoldItem type requires it
    // (needed once the QR-scan auto-load-hold feature started constructing a real
    // HoldItem from this response instead of only displaying the hold count).
    const formattedHolds = holds.map((hold) => ({
      id: hold.id,
      itemId: hold.item.id,
      itemTitle: hold.item.title,
      price: hold.item.price,
      saleId: hold.item.saleId ?? '',
      status: hold.status,
      expiresAt: hold.expiresAt.toISOString(),
    }));

    // Contact details: always for the shopper themself and an admin; for a register, only for a shopper of theirs.
    const showContact =
      !scopeOrganizerId || holds.length > 0 || (await shopperHasDealtWithOrganizer(user.id, scopeOrganizerId));

    // Generate QR code data URL for the shopper's own profile card (the POS never renders it)
    let qrCodeDataUrl: string | undefined;
    if (isSelf) {
      const qrcode = require('qrcode');
      const qrPayload = `findasale://user/${userId}`;
      try {
        qrCodeDataUrl = await qrcode.toDataURL(qrPayload);
      } catch (qrErr) {
        console.warn('[getUserQRData] QR code generation failed:', qrErr);
        // Graceful degradation — QR is optional
      }
    }

    res.json({
      id: user.id,
      name: showContact ? user.name : firstNameLastInitial(user.name) ?? 'Shopper',
      ...(showContact ? { email: user.email } : {}),
      holds: formattedHolds,
      qrCodeDataUrl,
    });
  } catch (error) {
    console.error('Error fetching user QR data:', error);
    res.status(500).json({ message: 'Server error while fetching user QR data' });
  }
};

export const exportMyData = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    // Check rate limit: 24h between exports
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { lastExportAt: true },
    });

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user.lastExportAt) {
      const hoursSinceLastExport = (Date.now() - user.lastExportAt.getTime()) / (1000 * 60 * 60);
      if (hoursSinceLastExport < 24) {
        return res.status(429).json({
          error: 'Data export only available once every 24 hours',
          nextAvailableAt: new Date(user.lastExportAt.getTime() + 24 * 60 * 60 * 1000),
        });
      }
    }

    // Fetch all user data
    const userData = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        roles: true,
        createdAt: true,
        updatedAt: true,
        referralCode: true,
        categoryInterests: true,
        organizerCredits: true,
        ...RANK_SELECT,
        streakPoints: true,
        visitStreak: true,
        profileSlug: true,
        purchasesVisible: true,
      },
    });

    const [sales, items, bids, purchases, favorites, notifications] = await Promise.all([
      prisma.sale.findMany({
        where: { organizerId: req.user.id },
        select: {
          id: true,
          title: true,
          description: true,
          startDate: true,
          endDate: true,
          address: true,
          city: true,
          state: true,
          zip: true,
          createdAt: true,
        },
        take: 1000,
      }),
      prisma.item.findMany({
        where: { sale: { organizerId: req.user.id } },
        select: {
          id: true,
          title: true,
          description: true,
          category: true,
          price: true,
          condition: true,
          createdAt: true,
        },
        take: 1000,
      }),
      prisma.bid.findMany({
        where: { userId: req.user.id },
        select: {
          id: true,
          amount: true,
          itemId: true,
          status: true,
          createdAt: true,
        },
        take: 1000,
      }),
      prisma.purchase.findMany({
        where: { userId: req.user.id },
        select: {
          id: true,
          itemId: true,
          saleId: true,
          amount: true,
          status: true,
          createdAt: true,
        },
        take: 1000,
      }),
      prisma.favorite.findMany({
        where: { userId: req.user.id },
        select: {
          id: true,
          saleId: true,
          createdAt: true,
        },
        take: 1000,
      }),
      prisma.notification.findMany({
        where: { userId: req.user.id },
        select: {
          id: true,
          title: true,
          body: true,
          type: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    ]);

    const exportData = {
      exportedAt: new Date().toISOString(),
      userProfile: userData && { ...withHeldRank(userData), guildXp: userData.guildXp },
      organizedSales: sales,
      itemsListed: items,
      bids: bids,
      purchases: purchases,
      favorites: favorites,
      notifications: notifications,
    };

    // Update lastExportAt
    await prisma.user.update({
      where: { id: req.user.id },
      data: { lastExportAt: new Date() },
    });

    // Return as downloadable JSON file
    res.setHeader('Content-Disposition', `attachment; filename="findasale-data-export-${req.user.id}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(exportData, null, 2));
  } catch (error) {
    console.error('Error exporting user data:', error);
    res.status(500).json({ message: 'Server error while exporting data' });
  }
};

export const deleteAccount = async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const { password } = req.body;

    // If user has a password (email/password auth), require password verification
    if (req.user.password) {
      if (!password) {
        return res.status(400).json({ message: 'Password is required to delete account' });
      }

      const bcrypt = require('bcryptjs');
      const isPasswordValid = await bcrypt.compare(password, req.user.password);
      if (!isPasswordValid) {
        return res.status(401).json({ message: 'Incorrect password' });
      }
    }
    // If user logged in via OAuth (no password), skip password verification

    // No processor subscription to cancel here: organizer plans bill through Square from FindA.Sale's own
    // scheduler (deleting the organizer row stops it), and Stripe is retired (2026-11-04).

    // Guard: several models point at User/Organizer with onDelete: Restrict by
    // deliberate design (see schema.prisma migration 20260604200000_schema_fk_cascade_restrict —
    // "RESTRICT = safe default" so real transactional data is never silently deleted).
    // A bare prisma.user.delete() below would otherwise throw a raw Postgres FK
    // violation on any of these and surface as an unhelpful 500. Check first and
    // fail gracefully with a clear, actionable message instead.
    const [
      saleCount,
      saleHubCount,
      treasureTrailCount,
      affiliateLinkCount,
      disputeCount,
      appraisalAIRequestCount,
      affiliateReferralCount,
      referralRewardCount,
      creatorConversionCount,
    ] = await Promise.all([
      req.user.organizer
        ? prisma.sale.count({ where: { organizerId: req.user.organizer.id } })
        : Promise.resolve(0),
      req.user.organizer
        ? prisma.saleHub.count({ where: { organizerId: req.user.organizer.id } })
        : Promise.resolve(0),
      req.user.organizer
        ? prisma.treasureTrail.count({ where: { organizerId: req.user.organizer.id } })
        : Promise.resolve(0),
      prisma.affiliateLink.count({ where: { userId: req.user.id } }),
      prisma.dispute.count({ where: { OR: [{ buyerId: req.user.id }, { sellerId: req.user.id }] } }),
      prisma.appraisalAIRequest.count({ where: { userId: req.user.id } }),
      // ADR-107/108: AffiliateReferral and ReferralReward are ON DELETE RESTRICT in Postgres
      // with NOT NULL referrerId/referredUserId, so SetNull is not even available. Without
      // these two pre-checks, deleting a user with any referral history throws a raw FK
      // violation that surfaces as an unhelpful 500. Restrict is correct here — the
      // referral/affiliate financial trail must be preserved, not cascaded away.
      prisma.affiliateReferral.count({
        where: { OR: [{ referrerId: req.user.id }, { referredUserId: req.user.id }] },
      }),
      prisma.referralReward.count({
        where: { OR: [{ referrerId: req.user.id }, { referredUserId: req.user.id }] },
      }),
      // Creator program: AffiliateConversion.creatorUserId is ON DELETE RESTRICT so the
      // commission ledger (a financial record) is never cascaded away with the account.
      prisma.affiliateConversion.count({ where: { creatorUserId: req.user.id } }),
    ]);

    const blockers: string[] = [];
    if (saleCount > 0) blockers.push(`${saleCount} sale${saleCount === 1 ? '' : 's'}`);
    if (saleHubCount > 0) blockers.push(`${saleHubCount} sale hub${saleHubCount === 1 ? '' : 's'}`);
    if (treasureTrailCount > 0) blockers.push(`${treasureTrailCount} treasure trail${treasureTrailCount === 1 ? '' : 's'}`);
    if (affiliateLinkCount > 0) blockers.push(`${affiliateLinkCount} affiliate link${affiliateLinkCount === 1 ? '' : 's'}`);
    if (disputeCount > 0) blockers.push(`${disputeCount} dispute${disputeCount === 1 ? '' : 's'}`);
    if (appraisalAIRequestCount > 0) blockers.push(`${appraisalAIRequestCount} appraisal request${appraisalAIRequestCount === 1 ? '' : 's'}`);
    if (affiliateReferralCount > 0) blockers.push(`${affiliateReferralCount} affiliate referral${affiliateReferralCount === 1 ? '' : 's'}`);
    if (referralRewardCount > 0) blockers.push(`${referralRewardCount} referral reward${referralRewardCount === 1 ? '' : 's'}`);
    if (creatorConversionCount > 0) blockers.push(`${creatorConversionCount} creator commission record${creatorConversionCount === 1 ? '' : 's'}`);
    // 2026-11-05 (schema review #3/#4): HoldInvoice.organizerUserId and the consignor ledger (reached through
    // Organizer -> OrganizerWorkspace -> Consignor) are ON DELETE RESTRICT now, so they block a hard delete too.
    blockers.push(...describeUserLedgerBlockers(await countUserLedgerBlockers(req.user.id, req.user.organizer?.id)));

    if (blockers.length > 0) {
      const blockerList =
        blockers.length === 1
          ? blockers[0]
          : blockers.length === 2
          ? blockers.join(' and ')
          : `${blockers.slice(0, -1).join(', ')}, and ${blockers[blockers.length - 1]}`;
      return res.status(400).json({
        message: `We can't delete your account just yet. You still have ${blockerList} tied to it. Please contact support@finda.sale so we can help transfer or close these out safely, then we'll take care of the rest.`,
      });
    }

    // Delete user — Prisma cascade rules will handle related records. Crew.founderUserId and
    // CrewMember.userId cascade, so hand off founded crews and fix memberCount in the SAME
    // transaction immediately before the delete (all-or-nothing).
    const deletingUserId = req.user.id;
    const deletingEmail: string = req.user.email;
    await prisma.$transaction(async (tx) => {
      await handOffCrewsBeforeUserDeletion(deletingUserId, tx);
      await deleteQueuedEmails(deletingEmail, tx);
      await tx.user.delete({
        where: { id: deletingUserId }
      });
    });

    console.info(`[Account Deletion] Successfully deleted account for user ${req.user.id} (${req.user.email})`);

    res.status(200).json({ message: 'Account deleted successfully' });
  } catch (error: any) {
    console.error('Error deleting account:', error);
    res.status(500).json({ message: 'Server error while deleting account' });
  }
};
