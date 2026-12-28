import { Router } from 'express';
import { authenticate, optionalAuthenticate, requireAdmin } from '../middleware/auth';
import { requireTier } from '../middleware/requireTier';
import { requireBoothTokenOrTeamMember } from '../middleware/requireBoothAuth';
import { consignorTagScanLimiter } from '../middleware/rateLimiter';
import {
  listVendorBooths,
  createVendorBooth,
  getVendorBooth,
  updateVendorBooth,
  deleteVendorBooth,
  getPublicBoothSummary,
  claimVendorBooth,
  acceptBoothRevenueShare,
  listMyVendorBooths,
  startVendorBoothStripeOnboarding,
  getVendorBoothStripeStatus,
  startVendorBoothSquareOnboarding,
  getVendorBoothSquareStatus,
  getVendorBoothPayouts,
  startVendorBoothFeeBillingSetup,
  confirmVendorBoothFeeBillingSetup,
  squareSetupVendorBoothFeeBilling,
  cancelVendorBoothFeeBillingSetup,
  getVendorBoothFeeBillingStatus,
  getVendorBoothFeeCharges,
  listHubVendorBoothFeeCharges,
  markBoothFeeChargePaid,
  resendVendorBoothInvite,
  resendVendorBoothNotification,
  grantBoothRegisterAccess,
  revokeBoothRegisterAccess,
  listHubCashierDiscretionGrants,
  setHubCashierDiscretionGrant,
} from '../controllers/vendorBoothController';
import {
  getVendorBoothFinixStatus,
  startVendorBoothFinixOnboarding,
} from '../controllers/finixConnectController';
import {
  startBoothCart,
  addBoothCartItems,
  addBoothCartConsignorTag,
  removeBoothCartConsignorTag,
  removeBoothCartItem,
  setBoothCartItemDiscretion,
  getBoothCartSummary,
  getBoothCartContents,
  createBoothCartTerminalConnectionToken,
  authorizeBoothCartTerminalLeg,
  createBoothCartQrSetupIntent,
  authorizeBoothCartQrLegs,
  beginBoothCartSquareCheckout,
  postBoothCartSquareToken,
  getBoothCartSquareTokenStatus,
  authorizeBoothCartSquareLegs,
  captureBoothCart,
  captureBoothCartCash,
  cancelBoothCart,
  listBoothCartTransactions,
  searchHubCartItems,
} from '../controllers/vendorBoothCartController';
import {
  previewVendorBoothSettlement,
  createVendorBoothSettlementBatch,
  getVendorBoothSettlementBatch,
  approveVendorBoothSettlementBatch,
  retryPendingVendorBoothPayouts,
  recordManualVendorBoothPayout,
  recordHubOwnerShareManualPayout,
  listUnsettledHubOwnerShareLegs,
} from '../controllers/vendorBoothSettlementController';

const router = Router();

// ============================================================================
// Vendor Booth Payments — Flea Market Multi-Booth Checkout (2026-07-07)
// ADR-015/016/017. Mounted with no router-level prefix (app.use(vendorBoothRoutes)
// in index.ts) — same convention as hubRoutes — since every path below is a
// literal full path. Grepped packages/backend/src/routes/hubs.ts first (per
// CLAUDE.md §7 auth-touching work gate): hubs.ts registers /api/organizer/hubs,
// /api/organizer/hubs/:hubId (GET/PUT/DELETE), /:hubId/join, /:hubId/sales/:saleId,
// /:hubId/event — none of these collide with the /:hubId/vendor-booths,
// /:hubId/cart/*, /:hubId/settlement/* sub-paths registered here.
// ============================================================================

// --- Public / vendor-facing endpoints (no organizer auth) ---

// Authenticated User's own booths across all hubs — MUST be defined before the
// GET /:boothToken route immediately below, not just before /:vendorBoothId
// further down. Express matches route registration order, and ":boothToken" is
// a single-segment wildcard that matches the literal string "my-booths" just as
// readily as a real token — so if this route were registered after, EVERY
// GET /api/vendor-booth/my-booths request would be swallowed by getPublicBoothSummary
// and always 404 with "Booth not found". Live-QA'd S1091: this was exactly the bug
// (my-booths was registered after :boothToken, not just after :vendorBoothId) —
// confirmed via a real authenticated call returning 404 before this fix.
router.get('/api/vendor-booth/my-booths', authenticate, listMyVendorBooths);

// Public, token-gated, read-only booth summary — field-whitelisted (ADR-017)
router.get('/api/vendor-booth/:boothToken', getPublicBoothSummary);

// Authenticated User claims a booth. userId derived exclusively from req.user.id.
router.post('/api/vendor-booth/:boothToken/claim', authenticate, claimVendorBooth);

// Booth owner only (req.user.id === VendorBooth.userId, enforced in controller)
router.post('/api/vendor-booth/:vendorBoothId/revenue-share/accept', authenticate, acceptBoothRevenueShare);
router.post('/api/vendor-booth/:vendorBoothId/stripe/onboard', authenticate, startVendorBoothStripeOnboarding);
router.get('/api/vendor-booth/:vendorBoothId/stripe/status', authenticate, getVendorBoothStripeStatus);
// Square migration (2026-09-07, Wave 1 #2): same booth-owner-only auth model as the
// Stripe routes immediately above. Actual OAuth code exchange happens at the shared
// POST /api/square-connect/callback endpoint (squareConnectController.ts), not here.
router.post('/api/vendor-booth/:vendorBoothId/square/onboard', authenticate, startVendorBoothSquareOnboarding);
router.get('/api/vendor-booth/:vendorBoothId/square/status', authenticate, getVendorBoothSquareStatus);
// Finix onboarding (2026-09-19, ADR-127 SS5.3/SS5.4 step 4 -- Maple Lake Mall hub
// chargeback-liability wiring prerequisite). SANDBOX ONLY, additive to Square above --
// see finixConnectController.ts's own header comment. Not a redirect: onboard is a
// single POST carrying the vendor's business/personal/bank info directly.
router.post('/api/vendor-booth/:vendorBoothId/finix/onboard', authenticate, startVendorBoothFinixOnboarding);
router.get('/api/vendor-booth/:vendorBoothId/finix/status', authenticate, getVendorBoothFinixStatus);
router.get('/api/vendor-booth/:vendorBoothId/payouts', authenticate, getVendorBoothPayouts);

// ADR-090 Phase 4 (S-hubs-followup): vendor payment-method collection for recurring
// booth-fee (rent) billing. Square path (2026-09-14 design,
// claude_docs/feature-notes/booth-rent-autopay-square-design-2026-09-13.md) -- the old
// Stripe SetupIntent/confirm pair is GONE (410, kept registered per this codebase's
// non-destructive-gate convention), replaced by the single square-setup step below.
router.post('/api/vendor-booth/:vendorBoothId/fee-billing/setup-intent', authenticate, startVendorBoothFeeBillingSetup);
router.post('/api/vendor-booth/:vendorBoothId/fee-billing/confirm', authenticate, confirmVendorBoothFeeBillingSetup);
router.post('/api/vendor-booth/:vendorBoothId/fee-billing/square-setup', authenticate, squareSetupVendorBoothFeeBilling);
router.post('/api/vendor-booth/:vendorBoothId/fee-billing/cancel', authenticate, cancelVendorBoothFeeBillingSetup);
router.get('/api/vendor-booth/:vendorBoothId/fee-billing/status', authenticate, getVendorBoothFeeBillingStatus);
router.get('/api/vendor-booth/:vendorBoothId/fee-charges', authenticate, getVendorBoothFeeCharges);

// --- Organizer-only CRUD ---

router.get('/api/organizer/hubs/:hubId/vendor-booths', authenticate, requireTier('TEAMS'), listVendorBooths);
router.post('/api/organizer/hubs/:hubId/vendor-booths', authenticate, requireTier('TEAMS'), createVendorBooth);
// MUST precede the GET .../vendor-booths/:boothId route immediately below --
// same route-shape collision class as the my-booths/:boothToken lesson documented
// at the top of this file (S1091): "fee-charges" is the same single-segment shape
// as ":boothId" and Express matches registration order, so a literal route here
// must come first or every request for it gets swallowed by getVendorBooth.
router.get('/api/organizer/hubs/:hubId/vendor-booths/fee-charges', authenticate, requireTier('TEAMS'), listHubVendorBoothFeeCharges);
router.post('/api/organizer/hubs/:hubId/vendor-booths/fee-charges/:chargeId/mark-paid', authenticate, requireTier('TEAMS'), markBoothFeeChargePaid);
router.get('/api/organizer/hubs/:hubId/vendor-booths/:boothId', authenticate, requireTier('TEAMS'), getVendorBooth);
router.put('/api/organizer/hubs/:hubId/vendor-booths/:boothId', authenticate, requireTier('TEAMS'), updateVendorBooth);
router.delete('/api/organizer/hubs/:hubId/vendor-booths/:boothId', authenticate, requireTier('TEAMS'), deleteVendorBooth);

// Re-send the booth claim invite email. Two segments deeper than the :boothId routes
// above ("/:boothId/invite"), so it cannot be swallowed by them the way the literal
// "fee-charges" path could -- no registration-order hazard here. Organizer ownership
// is enforced in the controller with the same chain updateVendorBooth uses.
router.post('/api/organizer/hubs/:hubId/vendor-booths/:boothId/invite', authenticate, requireTier('TEAMS'), resendVendorBoothInvite);

// Re-send ONE lifecycle notification (claim / confirm / decision / stripe) that should
// have gone out and did not. Same two-segments-deeper shape as "/:boothId/invite" above,
// so it cannot be swallowed by the :boothId routes either -- no registration-order
// hazard. Ownership is the same chain resendVendorBoothInvite uses, enforced in the
// controller, behind the same authenticate + requireTier('TEAMS') pair.
router.post('/api/organizer/hubs/:hubId/vendor-booths/:boothId/notify', authenticate, requireTier('TEAMS'), resendVendorBoothNotification);

// Register access grant/revoke (2026-07-29, Patrick's decision): a SEPARATE, organizer-only
// switch from claim/confirm -- see the comment on VendorBooth.registerAccessGrantedAt in
// schema.prisma and the block comment above grantBoothRegisterAccess in the controller.
// Same "two segments deeper than :boothId" shape as /invite and /notify above, so there is
// no registration-order hazard with the literal "fee-charges" route or the :boothId routes.
router.post('/api/organizer/hubs/:hubId/vendor-booths/:boothId/register-access', authenticate, requireTier('TEAMS'), grantBoothRegisterAccess);
router.delete('/api/organizer/hubs/:hubId/vendor-booths/:boothId/register-access', authenticate, requireTier('TEAMS'), revokeBoothRegisterAccess);

// Cashier Discretionary Discount at Point of Sale (ADR cashier-discretionary-discount,
// 2026-09-25) -- the mall-owner-only per-cashier toggle screen. Deliberately `authenticate`
// (hard-401s with no session) + requireTier('TEAMS'), NOT requireBoothTokenOrTeamMember()
// (used by the cart routes below) -- that middleware treats a TEAM_MEMBER JWT as a valid
// cashier session, which is exactly who this screen must reject. Ownership (hub-owning
// organizer only, not even a MANAGER-role team member) is enforced inside the controller
// via getOrganizerWorkspace(req.user.id) + hub.organizerId match, same as
// grantBoothRegisterAccess/revokeBoothRegisterAccess immediately above.
router.get('/api/organizer/hubs/:hubId/cashier-discretion', authenticate, requireTier('TEAMS'), listHubCashierDiscretionGrants);
router.put('/api/organizer/hubs/:hubId/cashier-discretion/:type/:id', authenticate, requireTier('TEAMS'), setHubCashierDiscretionGrant);

// --- Roaming multi-booth cart (cashier: TeamMember JWT or X-Booth-Token) ---
// optionalAuthenticate() runs first — it populates req.user when a valid Bearer
// token/cookie is present, but calls next() without erroring when it is absent
// (unlike authenticate(), which hard-401s with no token). This lets
// requireBoothTokenOrTeamMember() serve BOTH cases: a TeamMember with a real JWT
// (req.user populated) AND a vendor booth cashier with ONLY an X-Booth-Token header
// and no FindA.Sale session token at all. requireBoothTokenOrTeamMember() itself
// still hard-401s if neither a valid booth token NOR an authenticated req.user is present.
router.post('/api/organizer/hubs/:hubId/cart/start', optionalAuthenticate, requireBoothTokenOrTeamMember(), startBoothCart);
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/items', optionalAuthenticate, requireBoothTokenOrTeamMember(), addBoothCartItems);
router.delete('/api/organizer/hubs/:hubId/cart/:cartTransactionId/items/:itemId', optionalAuthenticate, requireBoothTokenOrTeamMember(), removeBoothCartItem);
// Consignor price tags at the hub register: each rides on the leg of the booth that belongs to the organizer who printed the tag, nothing minted until capture.
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/consignor-tags', optionalAuthenticate, requireBoothTokenOrTeamMember(), consignorTagScanLimiter, addBoothCartConsignorTag);
router.delete('/api/organizer/hubs/:hubId/cart/:cartTransactionId/consignor-tags/:nonce', optionalAuthenticate, requireBoothTokenOrTeamMember(), removeBoothCartConsignorTag);
// Cashier Discretionary Discount at Point of Sale (ADR cashier-discretionary-discount,
// 2026-09-25): same auth model as every other cart-item route above -- booth token or
// team member, scoped to this hub. Permission to actually grant a NON-ZERO discount
// (HUB_OWNER always, TEAM_MEMBER/BOOTH only with an enabled CashierDiscretionGrant) is
// checked inside the controller (resolveCashierDiscretion), not at the route layer.
router.patch('/api/organizer/hubs/:hubId/cart/:cartTransactionId/items/:itemId/discretion', optionalAuthenticate, requireBoothTokenOrTeamMember(), setBoothCartItemDiscretion);

// Hub-wide item search (2026-07-31, replaces the booth-scoped route above's old
// handler): venue mode's "Search by title or SKU" box has no single selectedSaleId to
// search against, so it needs to search every booth's sellable items across the whole
// hub at once. Optional vendorBoothId query param still narrows to one booth (keeps
// serving the QR-fail single-booth-fallback case, Patrick 2026-07-24). Same auth model
// as the rest of the cart routes -- booth token or team member, scoped to this hub.
router.get('/api/organizer/hubs/:hubId/cart/items', optionalAuthenticate, requireBoothTokenOrTeamMember(), searchHubCartItems);

// Itemized cart contents (2026-08-01, refresh-during-sale fix companion) -- lets the
// frontend hydrate its local cart UI state from server-side RESERVED items on mount.
// MUST be registered AFTER the literal '/cart/items' route above: both routes share
// the same path shape (':cartTransactionId' vs the literal segment 'items'), and
// Express matches by registration order -- registering this one first would swallow
// every request to '/cart/items' (breaking the hub-wide item search above).
router.get('/api/organizer/hubs/:hubId/cart/:cartTransactionId', optionalAuthenticate, requireBoothTokenOrTeamMember(), getBoothCartContents);

// ADR-020 (2026-07-07): sequential per-booth Standard-account checkout — replaces
// the old single-PaymentIntent /charge + /confirm pair. Terminal rail: booth-scoped
// connection token -> authorize (one physical tap per booth) -> shared /capture.
// QR/in-app rail: one platform SetupIntent -> authorize (clones the PaymentMethod
// into every booth's account, confirms all legs server-side) -> the SAME shared
// /capture. /cancel is the whole-cart-cancel-and-restart path for either rail.
router.get('/api/organizer/hubs/:hubId/cart/:cartTransactionId/summary', optionalAuthenticate, requireBoothTokenOrTeamMember(), getBoothCartSummary);
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/terminal/connection-token', optionalAuthenticate, requireBoothTokenOrTeamMember(), createBoothCartTerminalConnectionToken);
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/terminal/authorize', optionalAuthenticate, requireBoothTokenOrTeamMember(), authorizeBoothCartTerminalLeg);
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/qr/setup-intent', optionalAuthenticate, requireBoothTokenOrTeamMember(), createBoothCartQrSetupIntent);
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/qr/authorize', optionalAuthenticate, requireBoothTokenOrTeamMember(), authorizeBoothCartQrLegs);

// Square QR/in-app rail (vendor-booth-cart-checkout dispatch, 2026-09-07). /square/token is
// deliberately NOT gated by requireBoothTokenOrTeamMember() -- it is called by the SHOPPER's
// own phone page, which has no cashier/booth session at all (see postBoothCartSquareToken's
// own doc comment for the trust-model rationale). The other two ARE register/cashier calls.
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/square/begin', optionalAuthenticate, requireBoothTokenOrTeamMember(), beginBoothCartSquareCheckout);
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/square/token', optionalAuthenticate, postBoothCartSquareToken);
router.get('/api/organizer/hubs/:hubId/cart/:cartTransactionId/square/token-status', optionalAuthenticate, requireBoothTokenOrTeamMember(), getBoothCartSquareTokenStatus);
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/square/authorize', optionalAuthenticate, requireBoothTokenOrTeamMember(), authorizeBoothCartSquareLegs);

router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/capture', optionalAuthenticate, requireBoothTokenOrTeamMember(), captureBoothCart);
// Cash rail (2026-07-31, Patrick-approved): no authorize step, no PaymentIntent -- goes
// straight from "cashier has the cash in hand" to CAPTURED. Same auth model as every
// other cart route above.
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/cash/capture', optionalAuthenticate, requireBoothTokenOrTeamMember(), captureBoothCartCash);
router.post('/api/organizer/hubs/:hubId/cart/:cartTransactionId/cancel', optionalAuthenticate, requireBoothTokenOrTeamMember(), cancelBoothCart);

// Organizer-only audit view
router.get('/api/organizer/hubs/:hubId/cart-transactions', authenticate, requireTier('TEAMS'), listBoothCartTransactions);

// --- Settlement batches (organizer-only) ---

router.get('/api/organizer/hubs/:hubId/settlement/preview', authenticate, requireTier('TEAMS'), previewVendorBoothSettlement);
router.post('/api/organizer/hubs/:hubId/settlement/batches', authenticate, requireTier('TEAMS'), createVendorBoothSettlementBatch);
router.get('/api/organizer/hubs/:hubId/settlement/batches/:batchId', authenticate, requireTier('TEAMS'), getVendorBoothSettlementBatch);
router.post('/api/organizer/hubs/:hubId/settlement/batches/:batchId/approve', authenticate, requireTier('TEAMS'), approveVendorBoothSettlementBatch);
router.post('/api/organizer/hubs/:hubId/settlement/batches/:batchId/retry-pending', authenticate, requireTier('TEAMS'), retryPendingVendorBoothPayouts);
router.patch('/api/organizer/hubs/:hubId/settlement/payouts/:payoutId', authenticate, requireTier('TEAMS'), recordManualVendorBoothPayout);

// --- Hub-owner-share Square manual-payout fallback (ADR-123, 2026-09-07) ---
// ADMIN-ONLY (safe default per ADR-123 §8 -- Patrick has not yet confirmed whether this
// should be hub-owner self-service instead; see recordHubOwnerShareManualPayout's own
// doc-comment). Deliberately NOT gated by requireTier -- an admin acts regardless of the
// hub owner's own subscription tier.
router.get('/api/organizer/hubs/:hubId/hub-owner-share/unsettled', authenticate, requireAdmin, listUnsettledHubOwnerShareLegs);
router.post('/api/organizer/hubs/:hubId/hub-owner-share/manual-payout', authenticate, requireAdmin, recordHubOwnerShareManualPayout);

export default router;
