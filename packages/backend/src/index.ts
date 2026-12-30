import './instrument'; // must be first — initializes Sentry before all other imports
import { setDefaultResultOrder, setServers } from 'dns';
// Force Google public DNS — bypasses Railway's internal resolver which fails to
// resolve some external domains (e.g. api.ebay.com) in the us-east4 region.
setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);
setDefaultResultOrder('ipv4first');
import dotenv from 'dotenv';
import path from 'path';
import http from 'http'; // V1: needed to attach Socket.io alongside Express

// Try multiple paths to load .env file
const possiblePaths = [
  path.resolve(__dirname, '../.env'),
  path.resolve(__dirname, '../../.env'),
  path.resolve(__dirname, '.env'),
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), 'packages/backend/.env')
];

let envLoaded = false;
for (const envPath of possiblePaths) {
  try {
    const result = dotenv.config({ path: envPath });
    if (result.parsed) {
      console.log('✅ Loaded .env from:', envPath);
      envLoaded = true;
      break;
    }
  } catch (error) {
    // Continue to next path
  }
}

if (!envLoaded) {
  console.warn('⚠️  No .env file loaded, checking environment variables directly');
}

// C1: Fail fast if JWT_SECRET is missing — prevents silent use of fallback secret in production
if (!process.env.JWT_SECRET) {
  console.error('❌ FATAL: JWT_SECRET environment variable is not set. Server will not start.');
  process.exit(1);
}

// 2026-11-04: both are fail-closed secrets. Without OAUTH_BRIDGE_SECRET the OAuth login bridge refuses every
// sign-in (it never accepts unsigned profiles); without EBAY_PROXY_SECRET the Vercel eBay proxy refuses every
// request. Neither stops the server: log a clear warning so the missing setting is visible at boot.
import { warnIfOAuthBridgeSecretMissing } from './utils/oauthAssertion';
warnIfOAuthBridgeSecretMissing();
if (!process.env.EBAY_PROXY_SECRET) {
  console.warn('[ebay] EBAY_PROXY_SECRET is not set: the eBay proxy (/api/proxy/ebay on Vercel) refuses requests without it, so eBay calls routed through the proxy will fail until it is set on Vercel and Railway.');
}

// Stripe is retired (owner decision 2026-11-04). No STRIPE_* setting is read at boot any more; the
// retired Stripe endpoints answer 410 STRIPE_RETIRED (see the stripeUnavailableGuard block below).

import * as Sentry from '@sentry/node';
import express from 'express';
import { accountWatch } from './middleware/accountWatch';
import { reportProxyShape, useSignedVisitorIp } from './lib/visitorIp'; // 2026-12-27: real visitor address for requests proxied by finda.sale
import { webCors } from './middleware/webCors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createRateLimitStore, resilientLimiter, isWhitelistedIP, isTrustedServerRequest, createBurstAlerter, getVerifiedSessionUserId } from './middleware/rateLimitShared'; // rate-limit hardening (2026-08-27): Redis store/whitelist/burst-alert helpers extracted here so routes/auth.ts and middleware/rateLimiter.ts can reach them without a circular import back to this file. getVerifiedSessionUserId added 2026-09-05 -- see its definition for the globalLimiter cookie-session recognition fix.
import { csrfTokenCookie, validateCsrfToken } from './middleware/csrf';
import { isCrawlerLogAuthorized } from './utils/crawlerLogAuth';
import { redactPath } from './utils/redactPath';
import { isExtensionBearerRequest } from './middleware/extensionBearerOnly';
import authRoutes from './routes/auth';
import passkeyRoutes from './routes/passkey';
import saleRoutes from './routes/sales';
import isrLogRoutes from './routes/isrLog'; // ADR-2026-09-16: ISR regeneration logging
import companyRoutes from './routes/companies'; // #567: hire-intent company directory
import itemRoutes from './routes/items';
import extensionRoutes from './routes/extension'; // ADR-084: Marketplace Autofill browser extension
import favoriteRoutes from './routes/favorites';
import userRoutes from './routes/users';
import stripeRoutes from './routes/stripe';
import { stripeUnavailableGuard, isStripeRetiredError } from './utils/stripe'; // Stripe retired 2026-11-04: 410 STRIPE_RETIRED for every old Stripe endpoint
import squareConnectRoutes from './routes/squareConnect'; // Square migration (2026-09-07, Wave 1 #2): Connect-equivalent onboarding
import squarePaymentRoutes from './routes/squarePayment'; // Square migration Wave 1 #1 (Checkout, 2026-09-07)
import squareRoutes from './routes/square';           // Square migration Wave 1 #5: webhooks
import notificationRoutes from './routes/notifications';
import affiliateRoutes from './routes/affiliate';
import syndicationRoutes from './routes/syndication'; // #459: public per-sale syndication feed (rate limited, public data only)
import { scheduleCreatorWeeklySummaryJob } from './jobs/creatorWeeklySummaryJob'; // Creator Program: Monday in-app summaries
import { scheduleReferralCreditSweepJob } from './jobs/referralCreditSweepJob'; // Roadmap #661: organizer referral subscription credit (earn + refund/chargeback clawback)
import lineRoutes from './routes/lines';
import geocodeRoutes from './routes/geocode';
import uploadRoutes from './routes/upload';
import organizerRoutes from './routes/organizers';
import { startLabelBatchSweep, warmLabelBrowser } from './controllers/labelComposerController';
import { startViewerCleanup } from './controllers/viewerController';
import contactRoutes from './routes/contact';
import pushRoutes from './routes/push';
import feedRoutes from './routes/feed'; // Phase 28: personalized activity feed
import googleMerchantRoutes from './routes/googleMerchant'; // Feature #463: Google Merchant Center product feed
import searchRoutes from './routes/search'; // Phase 29: Discovery + search
import reviewRoutes from './routes/reviews'; // Phase 15: Review + rating system
import messageRoutes from './routes/messages'; // Phase 20: Shopper messaging
import reservationRoutes from './routes/reservations'; // Phase 21: Item reservations/holds
import referralRoutes from './routes/referrals'; // Phase 23: Referral program
import bountyRoutes from './routes/bounties';    // V3: UGC missing-listing bounties
import webhookRoutes from './routes/webhooks';   // X1: Zapier webhook system
import insightsRoutes from './routes/insights';  // CD2 Phase 3: Organizer insights dashboard
import leaderboardRoutes from './routes/leaderboard'; // CD2 Phase 3: City leaderboards & badges
import streakRoutes from './routes/streaks';     // CD2 Phase 2: Streak Challenges + Hunt Pass
import flashDealRoutes from './routes/flashDeals'; // Flash Deals & Promotions
import wishlistRoutes from './routes/wishlists'; // Wishlist / Registry feature
import tierRoutes from './routes/tiers'; // Phase 31: Organizer Tier Rewards
import plannerRoutes from './routes/planner'; // Planning assistant chatbot
import organizerDigestRoutes from './routes/organizerDigest'; // Organizer weekly digest manual trigger
import buyingPoolRoutes from './routes/buyingPools'; // Group Buying Pools
import adminRoutes from './routes/admin'; // Admin panel
import adminAffiliateRoutes from './routes/adminAffiliate'; // Admin: Creator/Affiliate management
import adminRecruitRoutes from './routes/adminRecruit'; // ADR-139: admin API for the organizer recruit channel
import recruitRoutes from './routes/recruit'; // ADR-139: public recruit interest form, confirm, unsubscribe
import { scheduleRecruitSendCron } from './jobs/recruitSendCron'; // ADR-139: recruit sender (ships disabled)
import devRoutes from './routes/dev'; // Dev utilities
import notificationInboxRoutes from './routes/notificationInbox'; // Notification inbox
import waitlistRoutes from './routes/waitlist'; // Item Waitlist / "Notify Me"
import pickupRoutes from './routes/pickup'; // Pickup Appointment Scheduling
import inviteRoutes from './routes/invites'; // Beta invite code validation
import socialPostRoutes from './routes/socialPost'; // Social media post generator
import couponsRouter from './routes/coupons';          // Sprint 3: Shopper Loyalty Coupons
import boostsRouter from './routes/boosts';            // Phase 2b: Dual-rail boost system
import routeRoutes from './routes/routes';             // D3: Map route planning
import viewersRouter from './routes/viewers';           // Feature 34: Hype Meter
import exportRouter from './routes/export';             // Sprint 2: Export features
import socialRouter from './routes/social';             // Sprint 2: Social template generator
import tagRouter from './routes/tags';                  // Sprint 3: Tag-based SEO endpoints
import pricingRoutes from './routes/pricing';           // Phase S574: Multi-source pricing engine
import pricingSignalsRoutes from './routes/pricingSignals'; // Pricing signals: sleeper patterns & brand premiums
import hubRoutes from './routes/hubs';                  // Feature #40+#44: Sale Hubs & Neighborhood Sale Day
import vendorBoothRoutes from './routes/vendorBooth';    // Vendor Booth Payments (2026-07-07, ADR-015/016/017): flea market multi-booth checkout
import voiceRoutes from './routes/voice';                // Feature #42: Voice-to-tag extraction
import reminderRoutes from './routes/reminders';        // Sale Reminders — email notifications
import billingRoutes from './routes/billing';             // #65 Sprint 2: organizer billing endpoints (Square)
import pointsRoutes from './routes/points';                    // XP tracking: sale visits
import consignorRoutes from './routes/consignors';       // Feature #309: Consignor Portal & Payouts
import consignorIntakeRoutes from './routes/consignorIntake';       // Consignor Self-Serve Intake (2026-09-25)
import intakeAppointmentRoutes from './routes/intakeAppointments';  // Consignor Self-Serve Intake (2026-09-25): appointments
import healthRoutes from './routes/health';              // Feature #20: Proactive Degradation Mode
import nudgeRoutes from './routes/nudges';                // Feature 61: Near-Miss Nudges
import socialProofRoutes from './routes/socialProof';     // Feature 67: Social Proof Notifications
import snoozeRoutes from './routes/snooze';               // Feature 23: Unsubscribe-to-Snooze
import commandCenterRoutes from './routes/commandCenter';  // #68 Sprint 1: Command Center Dashboard
import reputationRoutes from './routes/reputation';        // #71: Organizer Reputation Score
import cityHeatRoutes from './routes/cityHeat';              // Phase 5: #49 City Heat Index
import linkClickRoutes from './routes/linkClicks';           // #18: Post Performance Analytics
import collectorPassportRoutes from './routes/collectorPassport'; // Feature #45: Collector Passport
import challengeRoutes from './routes/challenges';               // Feature #55: Seasonal Discovery Challenges
import earlyAccessRoutes from './routes/early-access';           // Early Access Cache: replace Lucky Roll
import guildRoutes from './routes/guild';                    // Phase 2b: Explorer's Guild Hall of Fame
import receiptRoutes from './routes/receipts';               // #62: Digital Receipts
import returnRoutes from './routes/returns';                 // #62: Return Requests
import itemInventoryRoutes from './routes/itemInventory';     // Feature #25: Item Inventory (Consignment Rack)
import brandKitRoutes from './routes/brandKit';               // #31 Brand Kit expansion
import wishlistAlertRoutes from './routes/wishlistAlerts';     // Feature #32: Wishlist Alerts
import smartFollowRoutes from './routes/smartFollows';         // Feature #32: Smart Follow
import shopperWaitlistRoutes from './routes/shopperWaitlist';   // Feature #455: Shopper Notify Me waitlist (logged-in) + public unsubscribe link
import weekendDigestRoutes from './routes/weekendDigest';          // 2026-11-26: guest weekend sales email (email + ZIP signup)
import { scheduleWeekendDigestReminderCron } from './jobs/weekendDigestReminderJob'; // Weekend sales email: one reminder to unconfirmed signups after a day
import { scheduleNotifyMeSenderCron } from './jobs/notifyMeSenderJob'; // Feature #455: Notify Me sender (inert unless NOTIFY_ME_SENDER_ENABLED=true)
import loyaltyRoutes from './routes/loyalty';                 // Feature #29: Loyalty Passport
import flipReportRoutes from './routes/flipReport';           // Feature #41: Flip Report
import verificationRoutes from './routes/verification';       // Feature #16: Verified Organizer Badge
import lootLogRoutes from './routes/lootLog';                 // Feature #50: Loot Log
import ugcPhotoRoutes from './routes/ugcPhotos';              // Feature #47: UGC Photo Tags
import photoOpRoutes from './routes/photoOps';                // Feature #39: Photo Op Stations
import shareLinksRouter from './routes/shareLinks';           // Feature: Verified Social Share XP System
import achievementRoutes from './routes/achievements';        // Features #58-59: Achievement Badges & Streak Rewards
import fraudRoutes from './routes/fraud';                     // Feature #17: Bid Bot Detector
import trailRoutes from './routes/trails';                    // Feature #48: Treasure Trail Route Builder
import workspaceRoutes from './routes/workspace';              // Feature #13: TEAMS Multi-User Workspace
import staffRoutes from './routes/staff';                        // Team Collaboration: Member Management
import encyclopediaRoutes from './routes/encyclopedia';        // Feature #52: Estate Sale Encyclopedia
import appraisalRoutes from './routes/appraisals';            // Feature #54: Crowdsourced Appraisal API
// REMOVED S437: Typology deprecated — auto-tagging + tags replaced it
// import typologyRoutes from './routes/typology';
import syncRoutes from './routes/sync';                        // Feature #69: Local-First Offline Mode
import checklistRoutes from './routes/checklist';               // Sale Checklist
import disputeRoutes from './routes/disputes';                  // Disputes Management
import messageTemplateRoutes from './routes/messageTemplates';  // Message Templates
import priceHistoryRoutes from './routes/priceHistory';         // Price History Tracking
import savedSearchRoutes from './routes/savedSearches';         // Saved Searches with notifyOnNew
import saleWaitlistRoutes from './routes/saleWaitlist';         // Sale Waitlist (sale-level)
import treasureHuntRoutes from './routes/treasureHunt';         // Daily Treasure Hunt
import trendingRoutes from './routes/trending';                 // Trending Items & Sales
import indexMetrosRoutes from './routes/index-metros';          // Weekend Sale Index — public aggregation (backlink/PR asset)
import reportsRoutes from './routes/reports';                   // #442: Monthly trend report pages
import unsubscribeRoutes from './routes/unsubscribe';           // Unsubscribe / Preferences
import outreachRoutes from './routes/outreach';                      // Phase 1: Cold outreach email pipeline
import earningsPdfRoutes from './routes/earningsPdf';           // Payout PDF Export
import abTestRoutes from './routes/abTest';                     // A/B Testing Infrastructure
import feedbackRoutes from './routes/feedback';                 // User Feedback
import testimonialRoutes from './routes/testimonials';          // Outward Email Automation #2a: testimonial capture
import bidsRoutes from './routes/bids';                         // Shopper bids page
import xpController from './controllers/xpController';          // Phase 2a: Explorer's Guild XP system
import supportRoutes from './routes/support';                  // #128: Automated Support Stack
import posTiersRoutes from './routes/posTiers';               // POS Tier Status tracking
import vintedBundleRoutes from './routes/vintedBundle';       // Vinted bundle sale manual reconciliation (2026-10-12)
import settlementRoutes from './routes/settlement';           // Feature #228: Settlement Hub
import consignorSettlementRoutes from './routes/consignorSettlement'; // Feature #239: Multi-Consignor Estate Settlement
import posRoutes from './routes/pos';                         // POS Upgrade: Open Cart & Payment Links
import guestInvoiceRoutes from './routes/guestInvoices';       // Guest/no-account emailed invoice (PRO/TEAMS), 2026-09-16
import ebayRoutes from './routes/ebay';                       // eBay Marketplace Account Deletion
import ebayTaxonomyRoutes from './routes/ebayTaxonomy';       // Phase C: eBay Taxonomy, Catalog, AI Suggest
import reverbRoutes from './routes/reverb';                   // Universal Crosslister -- Reverb Official-API Tier
import cardCatalogRoutes from './routes/cardCatalog';         // ADR-134 B3: card catalog lookup (kill switch CARD_CATALOG_ENABLED inside the router)
import itemCardRoutes from './routes/itemCard';               // ADR-134 B2: per-item card record
import cardIntakeRoutes from './routes/cardIntake';           // ADR-134 B4: spreadsheet-first card intake
import cardScanRoutes from './routes/cardScan';               // ADR-138 B9: card scan intake (the frame route answers 503 unless CARD_SCAN_ENABLED is true; GET /status always answers)
import cardTcgplayerRoutes from './routes/cardTcgplayer';     // ADR-137 #660: TCGplayer round trip for card shops (writing routes answer 404 unless CARD_TCGPLAYER_SYNC_ENABLED and CARD_CATALOG_ENABLED are true)
import bulkLotRoutes from './routes/bulkLots';                // ADR-136 #659: bulk lots for card shops (answers 404 BULK_DISABLED unless CARD_BULK_LOTS_ENABLED is true)
import priceBookRoutes from './routes/priceBook';            // ADR-140: first-party price book for card shops (answers 404 PRICE_BOOK_DISABLED unless CARD_PRICE_BOOK_ENABLED is true; GET /status always answers)
import itemKitRoutes from './routes/itemKits';              // Kits (2026-10-16, Phase 1): bundle several existing items into one sellable kit
import bulkLotEbayRoutes from './routes/bulkLotEbay';          // ADR-136 Addendum C #659: eBay bundles of bulk lots (404 BUNDLE_DISABLED unless CARD_BULK_EBAY_ENABLED is true)
import etsyRoutes from './routes/etsy';                       // ADR-135 B1: Etsy connect, callback, connection, shop setup (kill switch per route)
import etsyListingRoutes from './routes/etsyListings';        // ADR-135 B3: Etsy item eligibility, draft, publish, end (kill switch per route)
import etsyWebhookRoutes from './routes/etsyWebhook';         // ADR-135 B4: Etsy webhook (public, raw body, signature verified in the handler)
import discogsRoutes from './routes/discogs';                 // Universal Crosslister -- Discogs Official-API Tier
import liveAuctioneersExportRoutes from './routes/liveAuctioneersExport'; // LiveAuctioneers lot-upload spreadsheet export (organizer's own account, no automation touches liveauctioneers.com)
import barcodeRoutes from './routes/barcode';                  // Barcode scan -> eBay Catalog product enrichment
import shopifyRoutes from './routes/shopify';              // Feature: Shopify Cross-Listing
import crewsRoutes from './routes/crews';                       // Phase 2a: Explorer's Guild — Crew Creation
import discountRuleRoutes from './routes/discountRules';        // Feature #310: Color-tagged Discount Rules
import commissionTierRoutes from './routes/commissionTiers';    // ADR-096 follow-up: consignor commission ladder CRUD
import markdownCycleRoutes from './routes/markdownCycles';       // Feature: Automatic Markdown Cycles (PRO Tier)
import locationRoutes from './routes/locations';                 // #311: Multi-Location Inventory View
import qrScannerRoutes from './routes/qrScanner';                // QR Scanner Phase 2: scan analytics
import imageProxyRoutes from './routes/imageProxy';              // Image proxy for eBay CDN images
import curioRoutes from './routes/curio';                        // Curio (resale-value scanner) -- curio-api-adr-2026-07-17.md
import { crawlerAnalyticsMiddleware } from './middleware/crawlerAnalytics'; // AI Crawler Analytics
import { globalLimitKey, globalLimitMax } from './middleware/globalLimitPolicy';
import { uploadErrorHandler } from './middleware/uploadErrors';
import crawlerStatsRouter from './routes/crawlerStats';           // AI Crawler Stats endpoint
import crawlerLogRouter from './routes/crawlerLog';               // AI Crawler Log — SSR bot tracking
import demandSignalsRouter from './routes/demandSignals';          // #454 Organizer Demand Dashboard
import aiScoreRouter from './routes/aiScore';                       // GEO Phase 3: Search Visibility Score
import twilioVoiceRoutes from './routes/twilioVoice';               // Inbound voice + voicemail on existing Twilio toll-free number
import { authenticate } from './middleware/auth';
import { sentryUserContext } from './middleware/sentryUserContext'; // Feature #21: User Impact Scoring
import { degradationMode } from './middleware/degradationMode'; // Feature #20: Proactive Degradation Mode
import { requestTimeout } from './middleware/requestTimeout'; // Feature #108: Global request timeout (30s)
import { startEventLoopMonitor } from './lib/eventLoopMonitor'; // 2026-11-01: logs event-loop stalls (FINDASALE-NODEJS-91 / -93)
import { correlationIdMiddleware } from './middleware/correlationId'; // #98: Request tracing
import { initSocket } from './lib/socket'; // V1: Socket.io live bidding
import { initLiveFeed } from './services/liveFeedService'; // Feature #70: Live Sale Feed
import { initBidRateLimiter } from './middleware/bidRateLimiter'; // #95: Bidding velocity rate limiter
import { initCouponRateLimiter } from './middleware/couponRateLimiter'; // #94: Coupon validation enumeration prevention
import './jobs/auctionJob';
import './jobs/notificationJob';
import './jobs/emailReminderJob';
import './jobs/saleOfTheDayJob'; // Feature #401: Sale of the Day nightly selection
import './jobs/presaleSneakPeekJob'; // Feature #409: Pre-sale sneak peek email — daily 09:00 UTC
import './jobs/reputationJob'; // Phase 22: Creator Tier Program — weekly tier recalculation
import './jobs/reservationExpiryJob'; // Phase 21: Expire stale holds every 30 min
import './jobs/invoiceExpiryJob'; // S1179 fix: reclaim abandoned HoldInvoice rows (ADR-098 INVOICE_ISSUED stuck-item gap) every 10 min
import './jobs/purchaseExpiryJob'; // S1187 fix: processor-verified (Square) reclaim of stuck PENDING Purchase rows (missed/never-fired webhook) every 10 min
// posPaymentRequestExpiryJob removed (Stripe-removal pass, 2026-09-27): the Stripe Terminal
// in-person card-payment flow it guarded (POSPaymentRequest.stripePaymentIntentId) was removed
// 2026-09-12, so its Stripe verification call could never succeed going forward -- it had been
// logging "NO-PI-SKIPPED ... NOT auto-reverting; needs manual review" every ~10 min for 3 old
// stuck rows that predate that removal. Patrick's decision: kill the auto revert. Those 3
// pre-existing PENDING/expired/no-PI POSPaymentRequest rows are no longer checked by anything
// and will sit in the DB permanently -- a separate DB cleanup decision, not done here.
// deadInvoicePaidSweepJob removed with Stripe (2026-11-04): it only asked Stripe about dead invoices' Checkout
// Sessions. Square payments on a dead invoice are resolved by holdInvoicePaymentRecorder.ts.
import './jobs/curatorEmailJob'; // Phase 30: Weekly curator email digest — Mondays 8 AM
import './jobs/reverseAuctionJob'; // CD2 Phase 4: Daily price drop processing
import './jobs/organizerWeeklyDigestJob'; // Organizer weekly performance digest — Mondays 8 AM
import './jobs/abandonedCheckoutJob'; // Abandoned Checkout Recovery — hourly email
import './jobs/saleEndingSoonJob'; // Sale Ending Soon notifications — hourly check
import { schedulePosStrandedSaleReconcileCron } from './jobs/posStrandedSaleReconcileCron'; // ADR pos-webhook-idempotency-reconciliation (2026-07-23, S1151): auto-record stranded QR/POS sales every 10 min
import './jobs/boothCartAbandonmentSweepJob'; // Refresh-during-sale bug companion (2026-08-01): release abandoned PENDING/IN_PROGRESS booth carts every 10 min
import './jobs/bulkLotHoldSweepJob'; // ADR-136 Addendum B #659: expired bulk lot holds give their cards back to the lot every 5 min (no-op unless CARD_BULK_LOTS_ENABLED)
import './jobs/deferredEmailJob'; // Mail held back by the daily email budget
import './jobs/weeklyEmailJob'; // CD2 Phase 2: Weekly personalized shopper digest — Sundays 6 PM
import './jobs/tierLapseJob'; // Feature #75: Tier lapse state logic — daily batch processing and warnings
import './jobs/fraudDetectionJob'; // Feature #73: Daily off-platform transaction detection at 2 AM
import './jobs/boostExpiryJob';   // Phase 2b: Expire stale ACTIVE BoostPurchase records hourly
import './jobs/xpExpiryCron';      // D-XP-002: XP expiry system — daily at 02:00 UTC with warning flags
import './jobs/anniversaryXpJob';  // 30-day account anniversary XP bonus — daily at 02:45 UTC (wires ANNIVERSARY_30DAY into User.createdAt tenure tracking)
import './jobs/huntPassExpiryCron'; // Hunt Pass: deactivate expired passes daily at 03:00 UTC
import './jobs/squareBillingChargeJob'; // Square Plan B: PRO/TEAMS + Hunt Pass recurring billing scheduler, daily at 01:00 UTC
import { scheduleDeliverabilityMonitorCrons } from './jobs/deliverabilityMonitorJob'; // Email deliverability monitoring — Sundays 19:00 UTC
import './jobs/accountWatchCron'; // keeps address blocks current and logs an hourly sign of life
import { scheduleOrganizerOnboardingDripCron } from './jobs/organizerOnboardingDripJob'; // Organizer onboarding drip (Email 5a/5b/5c) — daily 11:00 UTC
import { scheduleGmailHealthCrons } from './jobs/gmailHealthCron';          // Gmail OAuth health, daily send summary, suspension detect
import './jobs/signupFunnelReportCron'; // 2026-11-19: weekly organizer signup funnel logged Mondays 13:00 UTC
import { scheduleCleanupCron } from './jobs/cleanupStaleDrafts'; // Phase 2B: Cleanup stale DRAFT items daily
import { syncAchievements } from './services/achievementService'; // Features #58-59: Initialize achievements
import { scheduleSaleAutoCloseCron } from './jobs/saleAutoCloseCron'; // Auto-close expired PUBLISHED scraped sales hourly
import { schedulePhotoRetentionCron } from './jobs/photoRetentionCron'; // Feature #103: Photo retention + deletion
import { scheduleFootageRetentionCron } from './jobs/footageRetentionCron'; // ADR-080 §7: raw R2 footage retention sweep
import { scheduleWebhookEventPruneJob } from './jobs/webhookEventPruneJob'; // Webhook event pruning (30-day retention)
import { scheduleLogRetentionCron } from './jobs/logRetentionCron'; // Operational-log retention sweep (60-day retention)
import { scheduleScrapedSalePruneCron } from './jobs/pruneScrapedSales'; // Stale scraped ENDED-sale prune (volume reclaim, ADR 2026-07-05)
import { scheduleVendorBoothFeeBillingCron } from './jobs/vendorBoothFeeBillingCron'; // ADR-090 Phase 4: flat VendorBooth.boothFee periodic billing (monthly, 1st @ 06:00 UTC)
import { scheduleVendorBoothFeeRetryCron } from './jobs/vendorBoothFeeRetryCron'; // booth-rent auto-pay dunning sweep (daily, 07:00 UTC) -- 2026-09-14 Square design §6.3
import { scheduleArchivalCron, expireStaleVenueCron } from './jobs/archivalCron'; // #112: Soft-delete archival (quarterly) + daily stale venue expiry
import { scheduleMarkdownCron } from './jobs/markdownCron'; // Feature #91: Auto-markdown (smart clearance)
import { scheduleMarkdownCycleCron } from './jobs/markdownCycleCron'; // Feature: Automatic Markdown Cycles (PRO Tier)
import { scheduleExtensionHeartbeatAlertJob } from './jobs/extensionHeartbeatAlertJob'; // 2026-10-26: notify when the browser extension stops polling (signed out)
import { scheduleMarkdownRetagAlertJob } from './jobs/markdownRetagAlertJob'; // 2026-09-29: daily staff alert for items waiting on a physical re-tag
import { scheduleGoogleMerchantFeedCron } from './jobs/googleMerchantFeedCron'; // Feature #463: Google Merchant Center feed
import { scheduleQuotaResetCron, scheduleCircuitBreakerRecoveryCron } from './jobs/pricingEngineCron'; // Phase S574: Pricing engine quota + recovery
import { startEbaySoldSyncCron } from './jobs/ebaySoldSyncCron'; // Feature #244 Phase 3: eBay sold sync
import { startBulkLotEbayBundleSweepCron } from './jobs/bulkLotEbayBundleSweepCron'; // ADR-136 Addendum C #659: keeps eBay bundle listings in line with lot stock
import { startDiscogsSoldSyncCron } from './jobs/discogsSoldSyncCron'; // 2026-09-23: Discogs seller-order poll -> SOLD + fan-out
import { startReverbSoldSyncCron } from './jobs/reverbSoldSyncCron'; // 2026-09-23: Reverb seller-order poll -> SOLD + fan-out
import { scheduleCardCatalogScryfallRefresh, scheduleCardCatalogTcgcsvRefresh, scheduleCardCatalogTcgdexRefresh } from './jobs/cardCatalogRefreshCron'; // ADR-134 B3: daily card catalog refresh (inert unless CARD_CATALOG_ENABLED is true)
import { startEtsySoldSyncCron } from './jobs/etsySoldSyncCron'; // ADR-135 B4: Etsy receipt poll + stale-listing sweep (inert unless ETSY_CONNECTOR_ENABLED is true)
import { startEtsyHousekeepingCron } from './jobs/etsyHousekeepingCron'; // ADR-135 B1: Etsy token keepalive, prune, taxonomy refresh (inert unless ETSY_CONNECTOR_ENABLED is true)
import { refreshEtsyTaxonomyCache } from './services/marketplace/etsyTaxonomy'; // ADR-135 B3: handed to the Etsy housekeeping cron
import { bounceSuppressService_runReclassifyBackfillIfNeeded } from './services/bounceSuppressService'; // S1065: self-limiting boot backfill for historical bounce reclassification
import { startEbayListingQueueCron } from './jobs/ebayListingQueueCron'; // eBay Queue Mode engine
import { startEbayEndedListingsSyncCron } from './jobs/ebayEndedListingsSyncCron'; // Feature #244 Phase 3: eBay ended listings sync
import { startEbayListingSyncCron } from './jobs/ebayListingSyncCron'; // Feature #244 Phase 4: eBay bidirectional listing sync
import { startEbayStuckOfferRetryCron } from './jobs/ebayStuckOfferRetryCron'; // S1215: auto-retry offers stuck in Pending Publish (offer-aware, never recreates)
import { startEbayRenewalForecastCron } from './jobs/ebayRenewalForecastCron'; // ADR ebay-renewal-forecasting (2026-09-15): nightly GTC renewal-date forecast + approaching-cap-warning notification, zero eBay API calls
import { startEbayReconciliationCron } from './jobs/ebayReconciliationCron'; // eBay sync hardening (2026-10-01): nightly read-only eBay live-listing vs FindA reconciliation (logs + alert on real discrepancies)
import { startInventoryReconcileCron } from './jobs/inventoryReconcileCron'; // single in-stock number: every 15 min, detect and repair market stock drift + stale kit totals
import { registerEbayNotificationSubscription } from './jobs/ebayNotificationSetup'; // Feature #244 Phase 4: real-time sold webhooks
import { startTierGraceCron } from './jobs/tierGraceCronJob'; // Feature #75: Tier grace period finalization
import { startFacebookMarketplaceEmailPollCron } from './jobs/facebookMarketplaceEmailPollCron'; // ADR-131: Facebook Marketplace order-confirmation-email IMAP poll (gated by FACEBOOK_SOLD_EMAIL_POLL_ENABLED)
import { startGmailForwardingAutoConfirmCron } from './jobs/gmailForwardingAutoConfirmCron'; // Gmail forwarding-confirmation auto-confirm IMAP poll (gated by GMAIL_FORWARDING_AUTOCONFIRM_ENABLED)
import { scheduleReferralRewardAgeGateCron } from './jobs/referralRewardAgeGateJob'; // D-XP-004 Phase 4: Referral reward age gate cron
import { scheduleFoundingOrgBadgeCron } from './jobs/foundingOrgBadgeJob'; // Feature #405: Founding Organizer Badge — nightly award
import { scheduleRetailAutoRenewCron } from './jobs/retailAutoRenewJob'; // Feature: Retail Mode auto-renewal
import { scheduleConsignorExpiryNoticeCron } from './jobs/consignorExpiryNoticeJob'; // Feature #309: Consignor expiry notices
import { scheduleConsignmentUnclaimedItemsCron } from './jobs/consignmentUnclaimedItemsJob'; // ADR consignment-unclaimed-items (2026-09-25): daily per-organizer nudge on aging unsold consigned items
import { scheduleResyncShippingDriftCron } from './jobs/resyncShippingDrift'; // ADR shipping-resync Phase 3 / Part C: daily carrier-rate drift re-pin (4 AM UTC)
import { scheduleReputationScoreCron } from './jobs/reputationScoreJob'; // Feature: Referral reputation score recomputation
import { scheduleCuratorReviewCron } from './jobs/curatorReviewJob'; // ADR-069 Phase 2: Automated curator review for AUTO_GENERATED Encyclopedia entries
import { runBackfillBenchmarks } from './jobs/backfillBenchmarks'; // ADR-069 Phase 1: Backfill PriceBenchmark from Items with aiSuggestedPrice
import { initScraperCron } from './jobs/scraperCron'; // ADR-073 Phase 1: Directory scraper national cron
import { initMetroSyncCron } from './jobs/metroSyncCron'; // ADR-074: Metro Sync — eBay sold items nightly cron
import { initCategorySyncCron } from './jobs/categorySyncCron'; // ADR-074 Phase 2: Category Sync — eBay category items nightly cron
// Pipeline crons below moved to GitHub Actions (Steps 1+2 complete — Step 3 removes in-memory scheduling).
// Imports for autoSeedOutreachCron, outreachEmailsCron, emailDiscoveryJob,
// websiteEnrichmentJob, organizerWebsiteAddressCron removed — no longer scheduled in-process.
import { scheduleSaleDetailEnrichmentCron } from './jobs/saleDetailEnrichmentCron'; // ADR-075: EstateSales.NET sale detail enrichment
import { scheduleGeocodingAuditCron } from './jobs/geocodingAuditJob'; // ADR-073: Geocoding success rate audit cron
import { scheduleOutwardEmailAutomationsCron } from './jobs/outwardEmailAutomationsJob'; // Outward Email Automations: recap + review/testimonial asks (daily 10:00 UTC)
import socialPublisherRoutes from './routes/socialPublisher'; // ADR-077: In-house social publisher (admin-only)
import videoPipelineAdminRoutes from './routes/videoPipelineAdmin'; // ADR-078 Wave 3: one-time ops trigger for video pipeline dry-run (admin-only, temporary)
import videoRoutes from './routes/video'; // ADR-080 Stage 1b: event-driven footage ingest (POST /api/video/footage-ingest)
import { scheduleSocialPublisherCron } from './jobs/socialPublisherCron'; // ADR-077: Social publisher cron (every 10 min)
import marketplacePosterRoutes from './routes/marketplacePoster'; // ADR-083: Marketplace Poster (admin-only)
import { scheduleMarketplacePosterCron } from './jobs/marketplacePosterCron'; // ADR-083: Marketplace Poster cron (every 10 min)
import { scheduleEngagementMonitorCron } from './jobs/engagementMonitorCron'; // Comment/mention monitor (hourly) + approved-reply poster (every 30 min)
import { scheduleFootageBatchSealCron } from './jobs/footageBatchSealJob'; // ADR-080 Stage 1b: quiet-seal OPEN FootageBatches (every 5 min)
import { scheduleFootageStalledBatchCron, runFootageBootReconciliation } from './jobs/footageStalledBatchCron'; // S-BATCH-STUCK-2026-09-18: daily watchdog -- re-nags stale NEEDS_INPUT/AWAITING_REVIEW batches, reclaims batches orphaned mid-flight (ANALYZING/ASSEMBLING) by a redeploy; runFootageBootReconciliation does the same reclaim immediately at boot instead of waiting for the daily sweep
import { startSeasonalResetJob } from './jobs/seasonalResetJob'; // Guild seasonal reset: 00:05 UTC Jan 1-7, idempotent catch-up window
import citiesRoutes from './routes/cities'; // ADR-074: Metro Sync city pages
import categoriesRoutes from './routes/categories'; // ADR-074 Phase 2: Category trending items
import internalRoutes from './routes/internal'; // ADR-076: Internal scraper endpoint
import saleOfTheDayRoutes from './routes/saleOfTheDay'; // Feature #401: Sale of the Day
import clearanceRoutes from './routes/clearance'; // Feature #460: End-of-Sale Auto-Liquidation clearance discovery
import widgetRoutes from './routes/widget'; // Public embeddable widget inventory

// Import + re-export shared Prisma singleton — all controllers/services import from here or lib/prisma
import { prisma, startPoolMonitor } from './lib/prisma';
import { startRedisFallbackPurge } from './lib/redis';
import { setStockSyncRunner } from './services/cardIntake/stockSyncHook'; // 2026-10-13: card import re-syncs the one in-stock number (kept out of the intake import graph)
import { syncItemStock } from './services/inventoryStockSync';
export { prisma };

// S1032 guardrail (b): server start time for uptimeSec in /health freshness endpoint
const SERVER_START_TIME = Date.now();

setStockSyncRunner(syncItemStock);
const app = express();
const PORT = parseInt(process.env.PORT || '3001', 10);
// V1: Wrap Express in a bare HTTP server so Socket.io can share the same port
const httpServer = http.createServer(app);

// ─── Security ────────────────────────────────────────────────────────────────────────────────────────────────────────────

// How many proxies sit between the caller and this process. 2026-12-27: this was 1, which made req.ip the address of the
// platform's own delivery network (the last hop) instead of the caller's, so per-address limits were shared by unrelated
// people. The platform replaces any X-Forwarded-For a caller sends, so counting two hops back can't be faked by a caller.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 2);

// Requests that came through finda.sale carry the visitor's own address, signed by our frontend. Must run before any limiter.
app.use(reportProxyShape);
app.use(useSignedVisitorIp);
app.use(accountWatch); // scores suspicious use and refuses scripts from a blocked address; before the limiters, so a blocked script costs them nothing

// Helmet sets safe defaults for ~15 HTTP headers
app.use(
  helmet({
    // CSP is handled by Next.js headers config; keep it loose here for the API
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  })
);

// Restrict CORS to known origins
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000').split(',').map(o => o.trim());

// Ensure production domains are always included for finda.sale
if (!allowedOrigins.includes('https://finda.sale')) {
  allowedOrigins.push('https://finda.sale');
}
if (!allowedOrigins.includes('https://www.finda.sale')) {
  allowedOrigins.push('https://www.finda.sale');
}
if (!allowedOrigins.includes('https://api.finda.sale')) {
  // api.finda.sale is the Railway custom domain added S779 (2026-05-21).
  // Vercel serves pages from this domain; their XHR hits Railway with Origin: https://api.finda.sale.
  // 38 CORS errors in Sentry (since March 14) were historical — resolved when this line shipped in S780.
  allowedOrigins.push('https://api.finda.sale');
}

// V1: Initialize Socket.io on the shared HTTP server — mirrors the Express CORS policy
const io = initSocket(httpServer, allowedOrigins);

// Feature #70: Initialize live feed service for real-time activity streams
initLiveFeed(io);

const allowKnownWebsites = webCors(allowedOrigins);
app.use((req, res, next) => {
  // Widget inventory is a public embeddable endpoint — any origin allowed.
  // Must bypass the allowlist check below before it rejects external domains.
  if (req.path.startsWith('/api/widget')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    return next();
  }
  // ADR-084: FindA.Sale Marketplace Autofill extension. Auth is Bearer-only (no
  // cookie), so reflect the chrome-extension origin and allow the Authorization
  // header without credentials — the token grants access, not the origin.
  // ADR-088: the extension SW also calls POST /api/auth/refresh with an explicit
  // X-Refresh-Token header (SameSite=Lax blocks cookie auto-attach on the
  // extension-origin fetch). That path needs the same origin-reflection + header
  // allowance, but ONLY for the chrome-extension origin — the web app never sends a
  // chrome-extension origin, so its credentialed cookie refresh still falls through
  // to allowKnownWebsites below byte-for-byte (no downgrade of the web-app path).
  // findasale-hacker review (2026-08-03, S1128 extension write-path CSRF review):
  // /api/extension used to reflect ANY Origin header here (the code didn't actually
  // enforce the "chrome-extension origin only" claim this comment makes — it only
  // gated /api/auth/refresh that way). That let a browser page on ANY origin pass
  // CORS preflight for /api/extension/* and fire the actual POST (evil.com can't read
  // the response without Access-Control-Allow-Credentials, which is correctly never
  // set here, and the accessToken cookie is SameSite=Lax so it wouldn't ride along on
  // a cross-site fetch/form POST anyway — so this was not independently exploitable
  // today, but it silently dropped a real layer of defense-in-depth the comment above
  // assumed was still in place). Tightened to require isExtensionOrigin (or no Origin
  // header at all — curl/server-to-server callers never send one and must keep
  // working) so a browser-JS request from a non-extension origin now fails CORS
  // preflight outright instead of relying solely on cookie SameSite + missing
  // Allow-Credentials to hold the line.
  const extReqOrigin = req.headers.origin;
  const isExtensionOrigin = !!extReqOrigin && extReqOrigin.startsWith('chrome-extension://');
  if ((req.path.startsWith('/api/extension') && (isExtensionOrigin || !extReqOrigin)) || (req.path === '/api/auth/refresh' && isExtensionOrigin)) {
    if (extReqOrigin) res.setHeader('Access-Control-Allow-Origin', extReqOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Refresh-Token');
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    return next();
  }
  allowKnownWebsites(req, res, next);
});

// QA bypass — set QA_RATE_LIMIT_BYPASS_SECRET in Railway env vars.
// Chrome QA sessions send this secret in the X-QA-Bypass header to skip all rate limiting.
// Secure: requires knowledge of the secret; does not weaken prod security (secret is never public).
const isQABypassRequest = (req: express.Request): boolean => {
  const secret = process.env.QA_RATE_LIMIT_BYPASS_SECRET;
  if (!secret) return false;
  return req.headers['x-qa-bypass'] === secret;
};

// Global rate limit — anonymous: 500 req / 15 min per IP, authenticated: 3000 req / 15 min per
// VERIFIED SESSION (cookie OR Bearer), keyed by user id -- not IP -- so one authenticated user
// never shares a budget with anyone else on the same IP (a venue with several staff/vendor
// devices on one WiFi/NAT IP, for example), and one compromised/scripted session can't consume a
// shared-IP budget meant for a whole venue either.
// FIXED 2026-09-05 (live-reproduced Chrome QA finding): this used to check ONLY
// `Authorization: Bearer <token>` presence (and never even verified it) for the elevated tier.
// packages/frontend/lib/api.ts -- the web app's only real HTTP client -- never sends that header;
// it authenticates purely via the httpOnly `accessToken` cookie (`withCredentials: true`). Every
// real logged-in browser session was therefore silently capped at the anonymous 500/15min tier,
// which surfaced as a 429 masquerading as "Access Denied — you must be an organizer" for a real
// organizer under normal-but-repeated traffic. getVerifiedSessionUserId() (rateLimitShared.ts)
// now recognizes and verifies both the cookie and the Bearer path (the Marketplace Autofill
// extension, ADR-084, still authenticates via Bearer only and is unaffected).
const globalLimiterBurstAlert = createBurstAlerter('globalLimiter'); // rate-limit hardening Item 3: sustained-429-burst Sentry alerting
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  keyGenerator: globalLimitKey,
  // Verified session: 3000/15min (200/min), enough for dashboard + POS polling, keyed by that user's id, not IP.
  // Search-engine and AI crawlers reading pages (GET): 3000/15min per address, on their own counter.
  // Anonymous requests stay at 500/15min (33/min) per IP — protects against scrapers/brute force.
  max: globalLimitMax,
  validate: false, // custom keyGenerator (user id, not req.ip) -- same as middleware/rateLimiter.ts's getKeyGenerator and ebayShippingPresetController.ts's keyByUserOrIp, both already used elsewhere in this codebase
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
  // 2026-07-28: log rejections — this backend has no access logger (no morgan/winston/pino),
  // so a 429 was previously invisible in Railway logs. `handler` replaces express-rate-limit's
  // default response entirely, so it must still send the same 429 JSON body itself.
  handler: (req, res) => {
    const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip;
    console.warn(`[rateLimit] 429 ${req.method} ${redactPath(req.path)} ip=${ip} ua="${req.headers['user-agent'] || ''}"`);
    globalLimiterBurstAlert(req); // rate-limit hardening Item 3
    res.status(429).json({ error: 'Too many requests, please try again later.' });
  },
  // 2026-07-28: GSC Live Test showed /map's client-side sales query failing for Googlebot's renderer
  // (Soft 404 investigation): a crawl burst from a shared IP can trip the anonymous 500/15min budget.
  // 2026-12-27: crawlers therefore get a higher allowance (globalLimitMax, middleware/globalLimitPolicy.ts)
  // instead of no limit at all.
  //
  // 2026-08-28 (seo-geo-monitor S dispatch): the crawler allowance never covers
  // /api/crawler-log itself — that's a server-to-server POST from Vercel edge middleware
  // (middleware.ts), whose HTTP User-Agent is Vercel's own fetch client, not the crawler's
  // (the real bot UA only travels inside the JSON body). As real crawl volume grew, this
  // POST started tripping the same 500/15min anonymous budget from Vercel's shared egress
  // IPs, and 429s were silently swallowed by middleware.ts's `.catch(() => {})` — ClaudeBot
  // logging collapsed from ~450-1200 rows/day to near-zero starting 8/11, GoogleBot the same
  // starting 8/19. Exempt this path by the same check crawlerLog.ts uses for auth
  // (utils/crawlerLogAuth.ts) — this loosens rate limiting only, not the 403 auth check
  // in crawlerLog.ts, which still stands.
  skip: (req) =>
    req.path.startsWith('/api/viewers') ||
    req.path === '/api/health/latency' ||
    isWhitelistedIP(req) ||
    // 2026-09-24: our own frontend's server-side page generation (see isTrustedServerRequest).
    isTrustedServerRequest(req) ||
    (req.path === '/api/crawler-log' && isCrawlerLogAuthorized(req)) ||
    // 2026-09-17: same shape as the crawler-log exemption directly above -- this is a
    // server-to-server POST from our own frontend's Vercel-hosted getStaticProps code
    // (ADR-2026-09-16-isr-regeneration-logging), not end-user traffic, and it was tripping
    // the anonymous 500/15min budget from Vercel's shared serverless egress IPs (heavy 429s
    // observed 2026-09-16/17). Already secret-gated by internalIsrLogController.ts itself
    // (REVALIDATE_SECRET query param, same trust boundary as /api/revalidate) -- this only
    // loosens rate limiting for an already-authenticated caller, not the 401 check itself.
    (req.path === '/api/internal/isr-log' &&
      !!process.env.REVALIDATE_SECRET &&
      req.query.secret === process.env.REVALIDATE_SECRET),
  store: createRateLimitStore('rl:global:'),
});
app.use(resilientLimiter(globalLimiter));

// Viewer ping limiter — higher limit, short window, exempt from global limiter
const viewerLimiter = rateLimit({
  windowMs: 60 * 1000,           // 1 minute window
  max: 120,                       // 120 req/min per IP (covers ~4 active sale tabs with 30s ping + 15s poll each)
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isWhitelistedIP(req),
  message: { error: 'Too many viewer requests.' },
});

// Stricter limit on auth routes — 100 failed req / 15 min per IP (successful logins don't count)
// Test accounts (@example.com) bypass rate limiting for automated QA testing, except in production
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts, please try again later.' },
  skip: (req) => {
    // Bypass rate limit for whitelisted IPs
    if (isWhitelistedIP(req)) return true;

    // Bypass rate limit for QA sessions using the shared bypass secret
    if (isQABypassRequest(req)) return true;

    // Bypass rate limit for test accounts (@example.com). Never in production (2026-12-27); QA against
    // production sends the QA secret instead.
    const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase() : '';
    if (process.env.NODE_ENV !== 'production' && email.endsWith('@example.com')) return true;

    // Bypass rate limit for session check — auth/me fires on every SSR page navigation
    // and should never be subject to login-attempt throttling.
    // Also skip auth/refresh — token refresh failures are not auth attacks; counting them
    // burns the IP's budget and causes authenticated users to see 429 on page transitions.
    if (req.path === '/me' || req.path === '/refresh' || req.path === '/logout') return true;

    return false;
  },
  store: createRateLimitStore('rl:auth:'),
});

// Contact form limiter — 5 submissions / 15 min per IP (M3: prevents spam campaigns)
const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isWhitelistedIP(req),
  message: { error: 'Too many messages sent. Please wait before trying again.' },
});

// eBay routes: express.raw() consumes the stream before global express.json() can attempt it,
// preventing the "stream is not readable" Sentry error when eBay closes the connection early.
// handleEbayAccountDeletion and handleEbayNotification ignore req.body, so raw buffer is fine.
//
// Stripe is retired (owner decision 2026-11-04: "Nobody should be using Stripe anymore for anything,
// period."). Every old Stripe endpoint below answers 410 STRIPE_RETIRED so old clients and Stripe's own
// webhook retries get a clean answer. Their handlers were deleted; nothing behind these lines calls Stripe.
// The non-Stripe routes that still live under /api/stripe (cash register, payouts view, earnings,
// refunds, shipping labels) stay open.
app.use('/api/stripe/webhook', stripeUnavailableGuard);
app.use('/api/billing/webhook', stripeUnavailableGuard);
app.use('/api/billing/portal', stripeUnavailableGuard);
app.use('/api/stripe/pending-payment', stripeUnavailableGuard);
app.use('/api/stripe/recover-payment-intent', stripeUnavailableGuard);
app.use('/api/stripe-connect', stripeUnavailableGuard);
app.use('/api/organizers/me/stripe/start-standard-migration', stripeUnavailableGuard);
app.use('/api/organizers/me/hub-owner/stripe/onboard', stripeUnavailableGuard);
app.use('/api/organizers/me/hub-owner/stripe/status', stripeUnavailableGuard);
app.use('/api/square/webhook', express.raw({ type: 'application/json' })); // Square migration Wave 1 #5: HMAC signature check needs the exact raw body
app.use('/api/ebay/account-deletion', express.raw({ type: '*/*' }));
app.use('/api/ebay/notifications', express.raw({ type: '*/*' }));
// ADR-135 D6.2: Etsy webhook signature = HMAC over the exact raw bytes, so the handler needs the raw Buffer
// before express.json below consumes the stream (same reason as the Square and eBay lines above).
app.use('/api/etsy/webhook', express.raw({ type: '*/*' }));
// Resend webhook: svix signature verification needs the raw body, so capture it
// before the global json parser consumes the stream (same pattern as Stripe above).
app.use('/api/outreach/resend-webhook', express.raw({ type: 'application/json' }));
// MailerLite snooze webhook: the HMAC Signature header is computed over the exact bytes sent, so the
// handler (controllers/snoozeController.ts) needs the raw Buffer before express.json re-serializes it.
app.use('/api/snooze/webhook', express.raw({ type: 'application/json' }));

// ADR-140: the price book CSV import may arrive as JSON up to 2 MB, so this one path gets its own limit; it must stay BEFORE the global parser below (the global one skips a body that is already parsed).
app.use('/api/price-book/references/import', express.json({ limit: '2mb' }));

// JSON parser with 1 MB body size limit to prevent payload attacks
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// P0 Security Fix: Parse httpOnly cookies for JWT authentication
app.use(cookieParser());

// #104: CSRF protection — set token on all requests, validate on state-mutating routes
app.use(csrfTokenCookie);
app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
  // Validate CSRF token on POST, PUT, PATCH, DELETE requests
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    // ADR-084 fix (2026-07-16): the Marketplace Autofill browser extension authenticates with a
    // Bearer token (Authorization header), NOT the session cookie. Bearer-token requests are
    // inherently CSRF-safe -- a forged cross-site request cannot attach the Authorization header the
    // way the browser auto-attaches cookies. The global CSRF check (a cookie-session defense) was
    // therefore blocking EVERY extension write (POST /api/extension/items/:id/listed and /removed),
    // so the extension could read inventory but never record a listing as listed or removed. Skip
    // CSRF only for Bearer-authenticated requests to /api/extension; a cookie-only request to the
    // same path still gets validated.
    // 2026-09-30: routes/extension.ts runs extensionBearerOnly first, which drops the session cookie on such a request
    // so authenticate() can only use the Bearer token (it used to prefer the cookie, which made this skip bypassable).
    if (isExtensionBearerRequest(req)) {
      return next();
    }
    // Booth-token cart sessions (ADR-015 Contract Defined -- vendor covers register via
    // X-Booth-Token, no login, no CSRF cookie by design) are inherently CSRF-safe for the
    // same reason Bearer tokens are above: a cross-site attacker cannot read/attach a
    // secret X-Booth-Token header the victim never had, and an attacker who already
    // possesses a valid booth token doesn't need CSRF to abuse it. Confirmed live
    // 2026-07-23 (findasale-hacker VendorBooth adversarial pass): the global CSRF check
    // was unconditionally 403'ing every booth-token cart mutation (start/add-items/
    // terminal/qr/capture/cancel) before requireBoothTokenOrTeamMember ever ran -- the
    // entire no-login vendor-cashier flow was non-functional in production. Scoped
    // narrowly to the hub cart routes where X-Booth-Token is a recognized credential
    // (requireBoothTokenOrTeamMember, requireBoothAuth.ts) -- a forged header on an
    // unrelated route grants nothing, since no other middleware reads it.
    const hasBoothToken = typeof req.headers['x-booth-token'] === 'string' && req.headers['x-booth-token'].length > 0;
    if (/^\/api\/organizer\/hubs\/[^/]+\/cart(\/|$)/.test(req.path) && hasBoothToken) {
      return next();
    }
    // RFC 8058 one-click unsubscribe (List-Unsubscribe-Post: List-Unsubscribe=One-Click)
    // requires mail clients to fire an unauthenticated POST with no session/cookie at
    // all -- that's the entire point of the standard. The global CSRF check would 403
    // every one of those POSTs (no CSRF cookie exists on a mail client's HTTP request),
    // making the one-click handler unreachable in the one scenario it exists for. Same
    // reasoning as the Bearer/booth-token carve-outs above: the single-use, per-user
    // UnsubscribeToken query param IS this route's authentication, deleted on first use
    // (controllers/unsubscribeController.ts handleUnsubscribe), and the only action a
    // forged cross-site POST could trigger is opting the token's own owner out of some
    // emails -- no data exposure, no value transfer, no privilege change.
    if (req.path === '/api/unsubscribe') {
      return next();
    }
    return validateCsrfToken(req, res, next);
  }
  next();
});

// #98: Request correlation ID for end-to-end tracing
app.use(correlationIdMiddleware);

// Feature #21: Global Sentry user context enrichment
// Runs on all requests; silently no-op if not authenticated
// Enriches error reports with user tier, points, hunt pass status for prioritization
app.use(sentryUserContext);

// Feature #20: Proactive Degradation Mode
// Monitors latency and adds degradation headers when threshold exceeded
app.use(degradationMode);

// Feature #108: Global request timeout guard (30 seconds)
// Prevents handlers from blocking indefinitely; returns 503 on timeout
app.use(requestTimeout(30000));
startEventLoopMonitor();

// Health check endpoint
app.get('/', (req, res) => {
  res.json({ message: 'FindA.Sale API is running!' });
});

// Bare /health — uptime monitors that don't use /api prefix (no auth required)
// S1032 guardrail (b): enhanced freshness assertion — detects the stranded-deploy class (S1031).
// deployedSha: Railway auto-injects RAILWAY_GIT_COMMIT_SHA on each deploy; mismatch vs HEAD = stranded.
// lastJobRunAt: most recent ScrapedSalesJob.createdAt — confirms cron pipeline is alive.
// uptimeSec: elapsed seconds since process start — abnormally low = recent crash-loop restart.
app.get('/health', async (req, res) => {
  try {
    const [lastJob] = await prisma.scrapedSalesJob.findMany({
      orderBy: { createdAt: 'desc' },
      take: 1,
      select: { createdAt: true, source: true, status: true },
    });
    res.json({
      status: 'ok',
      deployedSha: process.env.RAILWAY_GIT_COMMIT_SHA ?? 'unknown',
      lastJobRunAt: lastJob?.createdAt ?? null,
      lastJobSource: lastJob?.source ?? null,
      lastJobStatus: lastJob?.status ?? null,
      uptimeSec: Math.floor((Date.now() - SERVER_START_TIME) / 1000),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    // DB unavailable — still return liveness with degraded flag so uptime monitors don't false-positive
    res.json({
      status: 'ok',
      deployedSha: process.env.RAILWAY_GIT_COMMIT_SHA ?? 'unknown',
      lastJobRunAt: null,
      lastJobSource: null,
      lastJobStatus: null,
      uptimeSec: Math.floor((Date.now() - SERVER_START_TIME) / 1000),
      timestamp: new Date().toISOString(),
      dbError: true,
    });
  }
});

// Readiness probe — verifies the DB is reachable before declaring the instance ready to serve.
// Liveness (/health above) only confirms the process is up; readiness confirms dependencies.
app.get('/health/ready', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({ status: 'ready' });
  } catch (err) {
    console.error('[health/ready] Readiness check failed — DB unreachable:', err);
    res.status(503).json({ status: 'not-ready' });
  }
});

// Routes
app.use('/api/auth', resilientLimiter(authLimiter), authRoutes); // stricter rate limit on auth
app.use('/api/auth/passkey', passkeyRoutes); // Feature #19: Passkey/WebAuthn routes (authLimiter already applied via /api/auth mount above)
app.use('/api/sales', saleRoutes);
app.use('/api/internal', isrLogRoutes); // ADR-2026-09-16: ISR regeneration logging (secret-gated, adds only /isr-log alongside the existing ADR-076 internal router)
app.use('/api/extension', extensionRoutes); // ADR-084: Marketplace Autofill browser extension
// Sentry FINDASALE-NODEJS-4H: re-analyze pipeline needs more than the global 30s
// budget (image download + Vision/Haiku + eBay category resolve + catalog
// enrichment). Excluded from the global timeout in requestTimeout.ts; given its
// own longer timeout here, same pattern as /api/upload/batch-analyze below.
app.post('/api/items/:id/reanalyze', requestTimeout(90000));
// ADR-134 B4: card intake preview (file parse + catalog resolve) and confirm (NDJSON progress, one item per row)
// routinely run past the global 30s budget. Excluded from the global timeout in requestTimeout.ts; given a
// longer route-level timeout here, same pattern as the reanalyze line above.
app.post('/api/card-intake/:saleId/preview', requestTimeout(180000));
app.post('/api/card-intake/:saleId/confirm', requestTimeout(180000));
app.post('/api/card-scan/sessions/:id/commit', requestTimeout(180000)); // ADR-138 B9: scan commit can run past 30s on a big session
// ADR-137 #660: a TCGplayer export reconcile (parse, read the sale's cards, one write per changed card) can run past 30s on a big file.
app.post('/api/card-tcgplayer/:saleId/reconcile/preview', requestTimeout(180000));
app.post('/api/card-tcgplayer/:saleId/reconcile/apply', requestTimeout(180000));
app.use('/api/items', itemRoutes);
app.use('/api/items', pricingSignalsRoutes);            // Pricing signals: sleeper patterns & brand premiums
app.use('/api/pricing', pricingRoutes);                 // Phase S574: Multi-source pricing engine
app.use('/api/favorites', favoriteRoutes);
app.use('/api/users', userRoutes);
app.use('/api/stripe', stripeRoutes);
app.use('/api/square-connect', squareConnectRoutes);
app.use('/api/square-payment', squarePaymentRoutes); // Square migration Wave 1 #1 (Checkout, 2026-09-07) -- separate mount point, never shares a prefix with /api/stripe
app.use('/api/square', squareRoutes);                   // Square migration Wave 1 #5: webhooks
app.use('/api/notifications', notificationRoutes);
app.use('/api/affiliate', affiliateRoutes);
app.use('/api/syndication', syndicationRoutes); // #459: GET /api/syndication/sale/:saleId (public, cached, noindex)
app.use('/api/lines', lineRoutes);
app.use('/api/geocode', geocodeRoutes);
app.post('/api/upload/batch-analyze', requestTimeout(120000)); // AI batch analysis needs up to 2 min
app.use('/api/upload', uploadRoutes);
app.use('/api/organizers', organizerRoutes);
app.use('/api/companies', companyRoutes); // #567: hire-intent company directory (SEO)
app.use('/api/contact', contactLimiter, contactRoutes); // M3: dedicated contact spam limiter
app.use('/api/twilio', twilioVoiceRoutes); // Inbound voice + voicemail on existing Twilio toll-free number (public, Twilio-signature-verified)
app.use('/api/push', pushRoutes);
app.use('/api/feed', feedRoutes); // Phase 28: personalized activity feed
app.use('/api/google-merchant', googleMerchantRoutes); // Feature #463: Google Merchant Center product feed (TSV)
app.use('/api/search', searchRoutes); // Phase 29: Discovery + search
app.use('/api/reviews', reviewRoutes); // Phase 15: Review + rating system
app.use('/api/messages', messageRoutes); // Phase 20: Shopper messaging
app.use('/api/reservations', reservationRoutes); // Phase 21: Item reservations/holds
app.use('/api/referrals', referralRoutes);  // Phase 23: Referral program
app.use('/api/bounties', bountyRoutes);    // V3: UGC missing-listing bounties
app.use('/api/webhooks', webhookRoutes);   // X1: Zapier webhook system
app.use('/api/insights', insightsRoutes);  // CD2 Phase 3: Organizer insights dashboard
app.use('/api/leaderboard', leaderboardRoutes); // CD2 Phase 3: City leaderboards & badges
app.use('/api/streaks', streakRoutes);     // CD2 Phase 2: Streak Challenges + Hunt Pass
app.use('/api/flash-deals', flashDealRoutes); // Flash Deals & Promotions
app.use('/api/wishlists', wishlistRoutes); // Wishlist / Registry feature
app.use('/api/tiers', tierRoutes); // Phase 31: Organizer Tier Rewards
app.use('/api/organizer/pos-tiers', posTiersRoutes); // POS Tier Status tracking
app.use('/api/organizer/vinted-bundle', vintedBundleRoutes); // Vinted bundle sale manual reconciliation (2026-10-12)
app.use('/api/pos', posRoutes);                       // POS Upgrade: Open Cart & Payment Links
app.use('/api/guest-invoices', guestInvoiceRoutes);   // Guest/no-account emailed invoice (PRO/TEAMS), 2026-09-16
app.use('/api/planner', plannerRoutes); // Planning assistant chatbot
app.use('/api/buying-pools', buyingPoolRoutes); // Group Buying Pools
app.use('/api/organizer-digest', organizerDigestRoutes); // Organizer weekly digest manual trigger
app.use('/api/admin', adminRoutes); // Admin panel
app.use('/api/admin/affiliate', adminAffiliateRoutes); // Admin: Creator/Affiliate management
app.use('/api/admin/recruit', adminRecruitRoutes); // ADR-139: organizer recruit channel admin (authenticate + requireAdmin inside)
if (process.env.NODE_ENV !== 'production') {
  app.use('/api/dev', devRoutes); // Dev utilities — NOT in production (privilege escalation risk)
}
app.use('/api/notifications/inbox', notificationInboxRoutes); // Notification inbox
app.use('/api/waitlist', waitlistRoutes); // Item Waitlist / "Notify Me"
app.use('/api/pickup', pickupRoutes); // Pickup Appointment Scheduling
app.use('/api/early-access-cache', earlyAccessRoutes); // Early Access Cache: replace Lucky Roll
app.use('/api/guild', guildRoutes); // Phase 2b: Explorer's Guild Hall of Fame
app.use('/api/invites', inviteRoutes); // Beta invite code validation (public)
app.use('/api/social-post', socialPostRoutes); // Social media post generator
app.use('/api/coupons', couponsRouter);         // Sprint 3: Shopper Loyalty Coupons
app.use('/api/boosts', boostsRouter);           // Phase 2b: Dual-rail boost system
app.use('/api/routes', routeRoutes);            // D3: Map route planning
app.use('/api/viewers', viewerLimiter, viewersRouter);         // Feature 34: Hype Meter viewer counts
app.use('/api/export', exportRouter);                            // Sprint 2: Export features
app.use('/api/social', socialRouter);                            // Sprint 2: Social template generator
app.use('/api/social-publisher', socialPublisherRoutes);       // ADR-077: In-house social publisher (admin-only)
app.use('/api/marketplace-poster', marketplacePosterRoutes);   // ADR-083: Marketplace Poster (admin-only)
app.use('/api/tags', tagRouter);                                 // Sprint 3: Tag-based SEO endpoints
app.use(hubRoutes);                                              // Feature #40+#44: Sale Hubs & Neighborhood Sale Day
app.use(vendorBoothRoutes);                                      // Vendor Booth Payments (2026-07-07): flea market multi-booth checkout
app.use('/api/voice', voiceRoutes);                              // Feature #42: Voice-to-tag extraction
app.use('/api/billing', billingRoutes);                          // #65 Sprint 2: organizer billing endpoints (Square)
app.use('/api/points', pointsRoutes);                       // XP tracking: sale visits
app.use('/api/consignors', consignorRoutes);                     // Feature #309: Consignor Portal & Payouts
app.use('/api/consignor-intake', consignorIntakeRoutes);         // Consignor Self-Serve Intake (2026-09-25): link mgmt, public submit, review queue
app.use('/api/intake-appointments', intakeAppointmentRoutes);    // Consignor Self-Serve Intake (2026-09-25): appointments
app.use('/api/reminders', reminderRoutes);                       // Sale Reminders — email notifications
app.use('/api/nudges', nudgeRoutes);                             // Feature 61: Near-Miss Nudges
app.use('/api/social-proof', socialProofRoutes);                 // Feature 67: Social Proof Notifications
app.use('/api/snooze', snoozeRoutes);                            // Feature 23: Unsubscribe-to-Snooze
app.use('/api/organizer/command-center', commandCenterRoutes);    // #68 Sprint 1: Command Center Dashboard
app.use('/api/organizers', reputationRoutes);                      // #71: Organizer Reputation Score
app.use('/api/city-heat', cityHeatRoutes);                         // Phase 5: #49 City Heat Index
app.use('/api/link-clicks', linkClickRoutes);                      // #18: Post Performance Analytics
app.use('/api/receipts', receiptRoutes);                             // #62: Digital Receipts
app.use('/api/returns', returnRoutes);                               // #62: Return Requests
app.use('/api/item-inventory', itemInventoryRoutes);                // Feature #25: Item Inventory
app.use('/api/brand-kit', brandKitRoutes);                           // #31 Brand Kit expansion
app.use('/api/wishlist-alerts', wishlistAlertRoutes);                // Feature #32: Wishlist Alerts
app.use('/api/smart-follows', smartFollowRoutes);                    // Feature #32: Smart Follow
app.use('/api/shopper/waitlist', shopperWaitlistRoutes);             // Feature #455: Shopper Notify Me waitlist
app.use('/api/digest', weekendDigestRoutes);                         // 2026-11-26: guest weekend sales email signup
app.use('/api/loyalty', loyaltyRoutes);                              // Feature #29: Loyalty Passport
app.use('/api/collector-passport', collectorPassportRoutes);        // Feature #45: Collector Passport
app.use('/api/challenges', challengeRoutes);                         // Feature #55: Seasonal Discovery Challenges
app.use('/api/flip-report', flipReportRoutes);                       // Feature #41: Flip Report
app.use('/api/verification', verificationRoutes);                    // Feature #16: Verified Organizer Badge
app.use('/api/loot-log', lootLogRoutes);                             // Feature #50: Loot Log
app.use('/api/ugc-photos', ugcPhotoRoutes);                          // Feature #47: UGC Photo Tags
app.use('/api', shareLinksRouter);                                   // Feature: Verified Social Share XP System
app.use('/api/health', healthRoutes);                                // Feature #20: Proactive Degradation Mode
app.use('/api/achievements', achievementRoutes);                     // Features #58-59: Achievement Badges & Streak Rewards
app.use('/api/fraud', fraudRoutes);                                  // Feature #17: Bid Bot Detector
app.use('/api/trails', trailRoutes);                                 // Feature #48: Treasure Trail Route Builder
app.use('/api/workspace', workspaceRoutes);                          // Feature #13: TEAMS Multi-User Workspace
app.use('/api/workspaces', staffRoutes);                               // Team Collaboration: Staff Management
app.use('/api/encyclopedia', encyclopediaRoutes);                     // Feature #52: Estate Sale Encyclopedia
app.use('/api/appraisals', appraisalRoutes);                          // Feature #54: Crowdsourced Appraisal API
// REMOVED S437: Typology deprecated
// app.use('/api', typologyRoutes);
app.use('/api/sync', syncRoutes);                                    // Feature #69: Local-First Offline Mode
app.use('/api/checklist', checklistRoutes);                            // Sale Checklist
app.use('/api/disputes', disputeRoutes);                               // Disputes Management
app.use('/api/message-templates', messageTemplateRoutes);              // Message Templates
app.use('/api/items', priceHistoryRoutes);                             // Price History (sub-routes under /api/items/:id/price-history)
app.use('/api/saved-searches', savedSearchRoutes);                     // Saved Searches with notifyOnNew
app.use('/api/sale-waitlist', saleWaitlistRoutes);                     // Sale Waitlist (sale-level)
app.use('/api/treasure-hunt', treasureHuntRoutes);                     // Daily Treasure Hunt
app.use('/api/trending', trendingRoutes);                              // Trending Items & Sales
app.use('/api/index', indexMetrosRoutes);                              // Weekend Sale Index — public aggregation for backlink/PR asset
app.use('/api/reports', reportsRoutes);                                // #442: Monthly trend report pages
app.use('/api/cities', citiesRoutes);                                  // ADR-074: Metro Sync city pages
app.use('/api/categories', categoriesRoutes);                          // ADR-074 Phase 2: Category trending items
app.use('/api/internal', internalRoutes);                              // ADR-076: Internal scraper endpoint
app.use('/api/public', saleOfTheDayRoutes);                            // Feature #401: Sale of the Day (public, no auth)
app.use('/api/clearance', clearanceRoutes);                              // Feature #460: End-of-Sale clearance discovery (public, no auth)
// Widget inventory: public, unauthenticated, wildcard CORS (per-route only — global CORS unchanged)
app.use('/api/widget', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  next();
}, widgetRoutes);                                                          // Public embeddable widget (embed feature)
app.use('/api/outreach', outreachRoutes);                             // Phase 1: Cold outreach email pipeline
app.use('/api/recruit', recruitRoutes);                               // ADR-139: organizer recruit channel public endpoints
app.use('/api/unsubscribe', unsubscribeRoutes);                        // Unsubscribe / Preferences
app.use('/api/earnings', earningsPdfRoutes);                           // Payout PDF Export (/api/earnings/pdf)
app.use('/api/ab', abTestRoutes);                                      // A/B Testing Infrastructure
app.use('/api/feedback', feedbackRoutes);                              // User Feedback
app.use('/api/testimonials', testimonialRoutes);                       // Outward Email Automation #2a: testimonial capture
app.use('/api/bids', bidsRoutes);                                      // Shopper bids page
app.use('/api/xp', xpController);                                      // Phase 2a: Explorer's Guild XP system
app.use('/api/support', supportRoutes);                                 // #128: Automated Support Stack
app.use('/api/sales', settlementRoutes);                                   // Feature #228: Settlement Hub
app.use('/api/consignor-settlements', consignorSettlementRoutes);          // Feature #239: Multi-Consignor Estate Settlement
app.use('/api/curio', curioRoutes);                                         // Curio (resale-value scanner), Phases 1-4
app.use('/api/ebay', ebayRoutes);                                          // eBay Marketplace Account Deletion
app.use('/api/ebay', ebayTaxonomyRoutes);                                  // Phase C: eBay Taxonomy + Catalog + AI Suggest
app.use('/api/reverb', reverbRoutes);                                       // Universal Crosslister -- Reverb Official-API Tier
app.use('/api/discogs', discogsRoutes);                                     // Universal Crosslister -- Discogs Official-API Tier
// ADR-134 (cards): every router answers its own disabled state; no router.use kill switches, so nothing here shadows other routes.
app.use('/api/cards', cardCatalogRoutes);                                   // ADR-134 B3: card catalog (GET /status answers 200 catalogReady:false while the catalog is off)
app.use('/api/item-cards', itemCardRoutes);                                 // ADR-134 B2: per-item card record
app.use('/api/card-intake', cardIntakeRoutes);                              // ADR-134 B4: spreadsheet-first card intake
app.use('/api/card-scan', cardScanRoutes);                                  // ADR-138 B9: card scan intake (flag CARD_SCAN_ENABLED, default off)
app.use('/api/card-tcgplayer', cardTcgplayerRoutes);                        // ADR-137 #660: TCGplayer round trip (flag CARD_TCGPLAYER_SYNC_ENABLED, default off)
app.use('/api/bulk-lots/ebay', bulkLotEbayRoutes);                      // ADR-136 Addendum C #659: eBay bundles (flag CARD_BULK_EBAY_ENABLED, default off); before /api/bulk-lots so its paths are never shadowed
app.use('/api/bulk-lots', bulkLotRoutes);                                // ADR-136 #659: bulk lots (flag CARD_BULK_LOTS_ENABLED, default off)
app.use('/api/price-book', priceBookRoutes);                             // ADR-140: first-party price book (flag CARD_PRICE_BOOK_ENABLED, default off)
app.use('/api/kits', itemKitRoutes);                                 // Kits (2026-10-16, Phase 1): organizer-only create/edit of kits
// ADR-135 (Etsy): the webhook router mounts FIRST (no auth, no kill switch: the handler answers 200 and ignores
// when the connector is off), then the two organizer routers, each with the kill switch applied per route.
app.use('/api/etsy/webhook', etsyWebhookRoutes);                            // ADR-135 B4: public, raw body, signature verified in the handler
app.use('/api/etsy', etsyRoutes);                                           // ADR-135 B1: connect, callback, connection, shop-setup
app.use('/api/etsy', etsyListingRoutes);                                    // ADR-135 B3: /items/:id/... and /taxonomy/...
app.use('/api/liveauctioneers', liveAuctioneersExportRoutes);                // LiveAuctioneers lot-upload spreadsheet export
app.use('/api/barcode', barcodeRoutes);                                    // Barcode scan -> eBay Catalog product enrichment
app.use('/api/shopify', shopifyRoutes);                              // Feature: Shopify Cross-Listing
app.use('/api/crews', crewsRoutes);                                        // Phase 2a: Explorer's Guild — Crew Creation
app.use('/api/discount-rules', discountRuleRoutes);                         // Feature #310: Color-tagged Discount Rules
app.use('/api/commission-tiers', commissionTierRoutes);                     // ADR-096 follow-up: consignor commission ladder CRUD
app.use('/api/markdown-cycles', markdownCycleRoutes);                       // Feature: Automatic Markdown Cycles (PRO Tier)
app.use('/api/locations', locationRoutes);                                   // #311: Multi-Location Inventory View
app.use('/api/qr-scanner', qrScannerRoutes);                                 // QR Scanner Phase 2: scan analytics
app.use('/api', imageProxyRoutes);                                              // Image proxy for eBay CDN images
app.use(crawlerAnalyticsMiddleware);                                             // AI Crawler Analytics — fire-and-forget, never blocks
app.use('/api/crawler-stats', crawlerStatsRouter);                              // AI Crawler Stats
app.use('/api/crawler-log', crawlerLogRouter);                                  // AI Crawler Log — SSR bot tracking
app.use('/api/organizer/demand-signals', demandSignalsRouter);                  // #454 Organizer Demand Dashboard
app.use('/api', aiScoreRouter);                                           // GEO Phase 3: Search Visibility Score
app.use('/api/admin/video-pipeline', videoPipelineAdminRoutes);           // ADR-078 Wave 3: admin-only video pipeline dry-run trigger (temporary ops endpoint)
app.use('/api/video', videoRoutes);                                       // ADR-080 Stage 1b: event-driven footage ingest (shared-secret auth)

// Protected route example
app.get('/api/protected', authenticate, (req, res) => {
  res.json({ message: 'This is a protected route', user: (req as any).user });
});

// JSON 404 — catch-all for genuinely unmatched routes. Placed AFTER every route
// registration and BEFORE the eBay webhook error guard / Sentry / global error handler.
// This is a normal (non-error) middleware, so only requests that matched no route reach
// it; thrown errors skip it and go straight to the 4-arg error handlers below. Returns the
// app's JSON error shape instead of Express's default HTML 404.
app.use((req, res) => {
  res.locals.noRoute = true; // read by middleware/accountWatch
  res.status(404).json({ message: 'Not found' });
});

// eBay webhook stream guard — must run BEFORE Sentry's error handler so it never records this noise.
// express.json() (global body parser) throws `stream is not readable` (raw-body type: stream.not.readable)
// when eBay's delivery infrastructure closes the HTTP connection before body-parse finishes reading.
// This occurs on rapid retries and keep-alive connection reuse. Since handleEbayAccountDeletion and
// handleEbayNotification both ignore req.body entirely, we ack 200 immediately to halt eBay's retry loop.
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  const isEbayWebhookPath =
    req.path === '/api/ebay/account-deletion' || req.path === '/api/ebay/notifications';
  // FINDASALE-NODEJS-8Z (2026-10-11): ripple events (view/share/save/bid beacons) are
  // fire-and-forget and frequently aborted mid-request by the client navigating away —
  // same "stream is not readable" class as the eBay case above, just triggered by our
  // own frontend instead of eBay's webhook retries. The request can't be processed
  // either way (body never arrived), so ack 200 rather than surface it as a 500.
  const isRipplePostPath =
    req.method === 'POST' && /^\/api\/sales\/[^/]+\/ripples$/.test(req.path);
  const isStreamError =
    err?.type === 'stream.not.readable' || err?.message === 'stream is not readable';
  if ((isEbayWebhookPath || isRipplePostPath) && isStreamError) {
    if (!res.headersSent) {
      res.status(200).json({});
    }
    return;
  }
  next(err);
});

// An unreadable file upload answers 400 here, before Sentry records it as a server error.
app.use(uploadErrorHandler);

// Sentry error handler — must be registered after all routes and before the custom error handler
// Captures exceptions and attaches Sentry event IDs to req.sentry
Sentry.setupExpressErrorHandler(app);

// ─── Process-level safety net ────────────────────────────────────────────────────────────────────
// Reliability hardening: capture errors that escape Express/async handlers so they reach Sentry
// instead of vanishing (or, for uncaughtException, silently taking the process down).
// Sentry was initialized at the top of this file via `import './instrument'`.

// unhandledRejection: a Promise rejected with no .catch(). Log + capture, but DO NOT exit —
// a stray rejected promise should not take the whole API down.
process.on('unhandledRejection', (reason: unknown, promise: Promise<unknown>) => {
  console.error('[unhandledRejection] Unhandled promise rejection:', reason);
  try {
    Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)), {
      tags: { type: 'unhandledRejection' },
      extra: { promise: String(promise) },
      level: 'error',
    });
  } catch (_sentryErr) {
    // Sentry capture failed — never let the handler itself throw.
  }
});

// uncaughtException: a truly fatal, unrecovered synchronous error. Log + capture to Sentry,
// then let the existing graceful-shutdown path run and the process exit. We deliberately do
// NOT swallow this — continuing after an uncaught exception leaves the process in an undefined
// state. flush() best-effort ensures the Sentry event is sent before exit.
process.on('uncaughtException', (err: Error) => {
  console.error('[uncaughtException] Fatal uncaught exception:', err?.message, err?.stack);
  try {
    Sentry.captureException(err, {
      tags: { type: 'uncaughtException' },
      level: 'fatal',
    });
    // Best-effort flush, then exit non-zero so Railway restarts the service cleanly.
    Sentry.flush(2000).finally(() => process.exit(1));
  } catch (_sentryErr) {
    process.exit(1);
  }
});

// H8: Global error handler — catches uncaught async errors forwarded via next(err)
// Must be defined AFTER all routes and BEFORE app.listen
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled error:', err.message, err.stack);
  // Guard: if a handler already sent a response (e.g. scraper/ingest, ebay/account-deletion)
  // attempting to send again causes "Cannot set headers after they are sent". Log and bail.
  if (res.headersSent) {
    console.error('Global error handler: response already sent, suppressing duplicate response');
    return;
  }
  // Stripe retired (2026-11-04): a code path that used to call Stripe refuses with a clear 410.
  if (isStripeRetiredError(err)) {
    res.status(410).json({ code: err.code, message: err.message });
    return;
  }
  const status = (err as any).status || (err as any).statusCode || 500;
  // Don't leak internal error details to clients on 5xx. Full detail is already logged above
  // and captured by Sentry's error handler; return a generic message for server errors.
  // 4xx messages are client-actionable and are preserved as-is.
  if (status >= 500) {
    res.status(status).json({ message: 'Internal server error' });
  } else {
    res.status(status).json({ message: err.message || 'Request error' });
  }
});

// Graceful shutdown handler — shared between SIGINT and SIGTERM
const gracefulShutdown = async (signal: string) => {
  console.log(`[${signal}] Graceful shutdown initiated`);

  // Close HTTP server first — stops accepting new requests
  httpServer.close(async () => {
    console.log('[shutdown] HTTP server closed');

    // Disconnect Prisma — ensures all DB connections are cleanly closed
    try {
      await prisma.$disconnect();
      console.log('[shutdown] Prisma disconnected');
    } catch (err) {
      console.error('[shutdown] Error disconnecting Prisma:', err);
    }

    process.exit(0);
  });

  // Force exit if graceful shutdown takes too long (30 seconds)
  const forceExitTimeout = setTimeout(() => {
    console.error('[shutdown] Forced exit after timeout (30s)');
    process.exit(1);
  }, 30000);

  // Clear timeout if graceful shutdown completes in time
  httpServer.once('close', () => clearTimeout(forceExitTimeout));
};

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// V1: Listen on the HTTP server (not app.listen) so Socket.io shares the same port
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`FindA.Sale backend running on port ${PORT} (HTTP + Socket.io)`);
  console.log('[boot] Card + Etsy mounts: /api/cards, /api/item-cards, /api/card-intake, /api/etsy/webhook, /api/etsy (connect + listings); both stay inert until CARD_CATALOG_ENABLED / ETSY_CONNECTOR_ENABLED are true');

  // Label printing keeps one browser warm; start it with the server so the first print is quick
  void warmLabelBrowser();

  // Housekeeping timers of modules that routes and tests import too
  startPoolMonitor();
  startRedisFallbackPurge();
  startViewerCleanup();
  startLabelBatchSweep();
  // Jobs whose files a controller imports too
  schedulePosStrandedSaleReconcileCron();
  scheduleDeliverabilityMonitorCrons();
  scheduleOrganizerOnboardingDripCron();
  scheduleGmailHealthCrons();
  scheduleCuratorReviewCron();

  // S1065: one-time (self-limiting) reclassify-bounces backfill check -- no-op once caught up
  bounceSuppressService_runReclassifyBackfillIfNeeded();

  // Phase 2B: Register cleanup cron for stale DRAFT items
  scheduleCleanupCron();

  // Auto-close expired PUBLISHED scraped sales hourly
  scheduleSaleAutoCloseCron();

  // Feature #103: Register photo retention cron
  schedulePhotoRetentionCron();
  scheduleFootageRetentionCron(); // ADR-080 §7: raw R2 footage retention sweep

  // Webhook event pruning (30-day retention)
  scheduleWebhookEventPruneJob();

  // Operational-log retention sweep (60-day retention) — prunes ScrapedSalesJob,
  // OutreachAuditLog, DirectoryCrawlLog. Operational logs only; no user/sale/item data.
  scheduleLogRetentionCron();

  // #112: Register quarterly archival cron
  scheduleArchivalCron();

  // #112 daily: Expire stale scraped venue records (RETAIL/FLEA_MARKET) whose date window lapsed
  expireStaleVenueCron();
  scheduleScrapedSalePruneCron(); // gated by PRUNE_ENABLED env

  // ADR-090 Phase 4: Register monthly VendorBooth flat boothFee billing cron (1st of
  // the month, 06:00 UTC) — charges each CONFIRMED booth's saved payment method and
  // Transfers proceeds to the hub owner. Safe to run with no vendor payment methods
  // on file yet (pre-wire state) — see vendorBoothFeeBillingCron.ts header.
  scheduleVendorBoothFeeBillingCron();
  // Daily dunning sweep companion to the monthly cron above -- re-attempts FAILED_RETRYING
  // booth-rent charges per the resolved retry cadence (+3/+7 days, then FAILED_FINAL).
  scheduleVendorBoothFeeRetryCron();

  // Feature #91: Register auto-markdown cron
  scheduleMarkdownCron();
  scheduleMarkdownCycleCron();
  scheduleMarkdownRetagAlertJob();
  scheduleExtensionHeartbeatAlertJob();

  // Creator Program: weekly in-app summary for creators who opted in (Mondays 15:07 UTC)
  scheduleCreatorWeeklySummaryJob();
  scheduleReferralCreditSweepJob();

  // Guild seasonal reset (Jan 1-7 00:05 UTC catch-up window, idempotent per year)
  startSeasonalResetJob();

  // Feature #463: Register Google Merchant Center feed cron (3:30 AM UTC daily)
  scheduleGoogleMerchantFeedCron();

  // Feature: Register retail auto-renewal cron (daily at 1 AM UTC)
  scheduleRetailAutoRenewCron();

  // Feature: Register referral reputation score recomputation cron (daily at 2 AM UTC)
  scheduleReputationScoreCron();

  // Feature #309: Register consignor expiry notice cron (daily at 2 AM UTC)
  scheduleConsignorExpiryNoticeCron();

  // ADR consignment-unclaimed-items (2026-09-25): Register daily unclaimed-consigned-items sweep (2:20 AM UTC) -- batched per-organizer nudge to act on Consignor.unsoldItemDisposition once an item has sat AVAILABLE past that consignor's returnPeriodDays
  scheduleConsignmentUnclaimedItemsCron();

  scheduleOutwardEmailAutomationsCron();

  // Feature #455: Shopper Notify Me sender (every 2h). No-op unless NOTIFY_ME_SENDER_ENABLED=true; per-run fuse + dry-run flag.
  scheduleNotifyMeSenderCron();

  // Weekend sales email: one reminder to signups still unconfirmed a day later (hourly at :41).
  scheduleWeekendDigestReminderCron();

  // ADR shipping-resync Phase 3 / Part C: Register daily carrier-rate drift re-pin sweep (4 AM UTC)
  scheduleResyncShippingDriftCron();

  // ADR-075: Register EstateSales.NET sale detail enrichment cron (every 4 hours at :00 UTC)
  scheduleSaleDetailEnrichmentCron();

  // Feature #244 Phase 3: Register eBay sold sync cron (every 15 minutes — polling fallback)
  startEbaySoldSyncCron();

  // ADR-136 Addendum C (#659): every 10 minutes, revise, end or relist eBay bundle listings of bulk lots (no-op unless CARD_BULK_EBAY_ENABLED)
  startBulkLotEbayBundleSweepCron();

  // 2026-09-23: Discogs sold sync (every 15 minutes, seller orders -> SOLD + fan-out)
  startDiscogsSoldSyncCron();

  // 2026-09-23: Reverb sold sync (every 15 minutes, seller orders -> SOLD + fan-out)
  startReverbSoldSyncCron();

  // ADR-135: Etsy receipt poll (every 15 minutes at :13/:28/:43/:58) + stale-listing sweep. Exits early unless ETSY_CONNECTOR_ENABLED is true.
  startEtsySoldSyncCron();

  // ADR-135: Etsy daily housekeeping (04:23 UTC): token keepalive, prune, taxonomy refresh when stale. Exits early unless ETSY_CONNECTOR_ENABLED is true.
  startEtsyHousekeepingCron({ refreshTaxonomy: () => refreshEtsyTaxonomyCache() });

  // ADR-134: daily card catalog refresh (Scryfall 06:23 UTC, TCGCSV 21:10 UTC). Both exit immediately unless CARD_CATALOG_ENABLED is true.
  scheduleCardCatalogScryfallRefresh();
  scheduleCardCatalogTcgcsvRefresh();
  scheduleCardCatalogTcgdexRefresh(); // inert unless CARD_CATALOG_ENABLED and CARD_CATALOG_TCGDEX_ENABLED are both true

  // eBay Queue Mode engine — auto-manage listing slots (every 30 minutes)
  startEbayListingQueueCron();

  // Feature #244 Phase 3: Register eBay ended listings sync cron (every 4 hours — passive reconciliation)
  startEbayEndedListingsSyncCron();

  // Feature #244 Phase 4: Register eBay bidirectional listing sync cron (every 4 hours — pull eBay changes back)
  startEbayListingSyncCron();

  // S1215: Register eBay stuck-offer retry cron (every 2 hours — auto-recovers items
  // with ebayOfferId set but ebayListingId null, offer-aware, never re-creates the offer)
  startEbayStuckOfferRetryCron();

  // ADR ebay-renewal-forecasting (2026-09-15): register nightly eBay GTC renewal
  // forecast cron (3:15 AM UTC — staggered after huntPassExpiryCron/markdownCycleCron
  // and the eBay listing-state crons above). Pure local arithmetic, zero eBay API calls.
  startEbayRenewalForecastCron();

  // eBay sync hardening (2026-10-01): nightly READ-ONLY reconciliation of eBay's live listings vs FindA items (3:45 AM UTC)
  startEbayReconciliationCron();

  // Single in-stock number (2026-10-13): reconcile sweep, every 15 minutes (+ one run ~2 min after boot); pushes the platform number out, never writes stock counts
  startInventoryReconcileCron();

  // Feature #244 Phase 4: Register eBay Commerce Notification subscription (real-time sold sync)
  registerEbayNotificationSubscription().catch(err =>
    console.warn('[eBay Notify Setup] Non-fatal startup error:', err.message)
  );

  // Phase S574: Register pricing engine crons (quota reset at 3 AM, recovery at 4 AM UTC)
  scheduleQuotaResetCron();
  scheduleCircuitBreakerRecoveryCron();

  // ADR-073: Geocoding success rate audit cron (daily at 6 AM UTC)
  scheduleGeocodingAuditCron();

  // ADR-073: Geocode backlog — defensive require() so a missing/corrupt compiled file
  // can't crash-loop the entire server at startup (Sentry FINDASALE-NODEJS-1A pattern).
  try {
    const { scheduleGeocodeBacklogCron } = require('./jobs/geocodeBacklogJob');
    scheduleGeocodeBacklogCron();
  } catch (err: any) {
    console.error('[Geocode Backlog] Non-fatal startup error — cron not scheduled:', err?.message);
  }

  // 2026-07-28: City-coordinate backfill — warms CityCoordinate for every servable
  // city slug so /sales/by-city runs its 35mi radius query instead of silently
  // degrading to exact city-string matching on a cold cache (1,088 of 2,710 slugs
  // with active inventory had no centroid row). Same defensive require() pattern as
  // the geocode backlog above: a missing/corrupt compiled file must not crash-loop
  // the server at startup.
  try {
    const { scheduleCityCoordinateBackfillCron } = require('./jobs/cityCoordinateBackfillJob');
    scheduleCityCoordinateBackfillCron();
  } catch (err: any) {
    console.error('[cityCoordinateBackfill] Non-fatal startup error — cron not scheduled:', err?.message);
  }

  // 2026-12-30: puts imported sales whose town isn't one ("Suite 101 Carlsbad", "Fort Myers, TX", "Perth, WA") in the right place.
  try {
    const { scheduleImportedPlaceRepairCron } = require('./jobs/importedPlaceRepairJob');
    scheduleImportedPlaceRepairCron();
  } catch (err: any) {
    console.error('[importedPlaceRepair] Non-fatal startup error — cron not scheduled:', err?.message);
  }

  // Feature #75: Tier grace period finalization cron
  startTierGraceCron();

  // D-XP-004 Phase 4: Register referral reward age gate cron (daily at 2 AM UTC)
  scheduleReferralRewardAgeGateCron();

  // Feature #405: Founding Organizer Badge — award first 500 real organizers (nightly 2 AM UTC)
  scheduleFoundingOrgBadgeCron();

  // ADR-077: Register in-house social publisher cron (every 10 minutes)
  scheduleSocialPublisherCron();

  // ADR-083: Register Marketplace Poster cron (every 10 minutes)
  // DISABLED 2026-07-16: ADR-083 server-side Marketplace poster is deprecated (ADR-084 -- no
  // MarketplacePosterAccounts exist, FB has no removal API). This cron only ever marked QUEUED
  // MarketplaceListingJob rows SKIPPED every 10 min, and it grabbed extension-owned REMOVE jobs
  // before they were visible as "pending removal". Removal is now 100% extension-driven
  // (checkPendingRemovals -> /extension/pending-removals). Leaving the schedule call off.
  // scheduleMarketplacePosterCron();

  // Comment/mention engagement monitor (hourly YouTube/X polling) + approved-reply poster (every 30 min)
  scheduleEngagementMonitorCron();

  // ADR-080 Stage 1b: register footage-batch quiet-seal cron (every 5 min)
  scheduleFootageBatchSealCron();

  // S-BATCH-STUCK-2026-09-18: register footage stalled-batch watchdog cron (daily)
  scheduleFootageStalledBatchCron();

  // ADR-139: organizer recruit channel sender. Ships disabled (RECRUIT_TRANSPORT=none, RECRUIT_SEND_ENABLED unset, flag off).
  scheduleRecruitSendCron();

  // S-BATCH-STUCK-2026-09-18 follow-up: also reconcile immediately at boot (single-replica
  // service -- see runFootageBootReconciliation's doc comment) instead of waiting up to ~24h
  // for the daily sweep to catch a batch orphaned by this exact redeploy.
  try {
    runFootageBootReconciliation();
  } catch (err: any) {
    console.error('[footage-stall] Non-fatal startup error — boot reconciliation not run:', err?.message);
  }

  // Features #58-59: Initialize achievements from code
  syncAchievements();

  // #95: Initialize bid rate limiter (Redis)
  initBidRateLimiter();

  // #94: Initialize coupon validation rate limiter (Redis)
  initCouponRateLimiter();

  // ADR-073 Phase 1: Initialize directory scraper cron (gated by SCRAPER_ENABLED env var)
  // Defensive try/catch: a corrupt/missing compiled source module or an undefined
  // SOURCE_REGISTRY entry must NOT crash-loop the entire server at startup.
  // (Sentry FINDASALE-NODEJS-3G / 1D pattern — same precedent as geocodeBacklog above.)
  try {
    initScraperCron();
  } catch (err: any) {
    console.error('[scraperCron] Non-fatal startup error — scraper cron not scheduled:', err?.message);
    try {
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)), {
        tags: { type: 'scraperCronInitFailure' },
      });
    } catch (_sentryErr) {
      // swallow — Sentry must never turn a logged warning into a crash
    }
  }

  // ADR-074: Initialize metro sync cron (gated by METRO_SYNC_ENABLED env var)
  initMetroSyncCron();

  // ADR-074 Phase 2: Initialize category sync cron (gated by CATEGORY_SYNC_ENABLED env var)
  initCategorySyncCron();

  // ADR-131: Register Facebook Marketplace order-confirmation-email IMAP poll cron (every
  // 20 min, gated by FACEBOOK_SOLD_EMAIL_POLL_ENABLED -- ships disabled by default, same
  // opt-in idiom as SCRAPER_ENABLED/METRO_SYNC_ENABLED above). Defensive try/catch so a
  // missing/corrupt compiled module can't crash-loop the whole server at startup (same
  // precedent as scraperCron/geocodeBacklog above).
  try {
    startFacebookMarketplaceEmailPollCron();
  } catch (err: any) {
    console.error('[facebookMarketplaceEmailPollCron] Non-fatal startup error -- cron not scheduled:', err?.message);
  }

  // Gmail forwarding-confirmation auto-confirm IMAP poll (every 15 min, gated by
  // GMAIL_FORWARDING_AUTOCONFIRM_ENABLED -- ships disabled by default, same opt-in idiom
  // as the FB poll cron above). Defensive try/catch for the same reason.
  try {
    startGmailForwardingAutoConfirmCron();
  } catch (err: any) {
    console.error('[gmailForwardingAutoConfirmCron] Non-fatal startup error -- cron not scheduled:', err?.message);
  }

});
