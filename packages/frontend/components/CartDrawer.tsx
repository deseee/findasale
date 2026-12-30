/**
 * CartDrawer: Unified drawer showing holds + browsing cart
 * Two sections: "On Hold" (items on hold with timers) and "Saved in Cart" (browsing cart items)
 * Footer shows combined subtotals and primary CTA "Go to Checkout"
 * Animated slide-in from right with backdrop overlay. Full dark mode support.
 */

import React, { useState, useEffect } from 'react';
import ReactDOM from 'react-dom';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { postHold } from '../lib/placeHold';
import { useToast } from './ToastContext';
import { useAuth } from './AuthContext';
import { useShopperCart } from '../hooks/useShopperCart';
import HoldTimer from './HoldTimer';
import { getItemImageUrl, getThumbnailUrl } from '../lib/imageUtils';
import { SquarePaymentRequestForm } from './SquarePaymentRequestForm';
import { getAffiliateLinkIdForCheckout } from '../lib/affiliateAttribution';

interface CartDrawerProps {
  isOpen: boolean;
  onClose: () => void;
}

interface Hold {
  id: string;
  expiresAt: string;
  createdAt: string;
  status: string;
  // 2026-08-24 (Patrick: "50 cents so fix the cart? why make this difficult for people?"):
  // live-computed by getMyHoldsFull, same pattern as itemController.ts's buildHoldFieldsForViewer.
  // Null until the invoice is still PENDING and Stripe returns a session URL.
  invoiceStatus?: string | null;
  invoiceCheckoutUrl?: string | null;
  item: {
    id: string;
    title: string;
    price: number | null;
    photoUrls: string[];
    status: string;
    sale: {
      id: string;
      title: string;
    };
  };
}

const CartDrawer: React.FC<CartDrawerProps> = ({ isOpen, onClose }) => {
  const { user } = useAuth();
  const router = useRouter();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const cart = useShopperCart(user?.id);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [shareStatus, setShareStatus] = useState<'idle' | 'sharing' | 'shared' | 'error'>('idle');
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrExpanded, setQrExpanded] = useState(false);
  const [shopperQRCodeDataUrl, setShopperQRCodeDataUrl] = useState<string | null>(null);
  const [referralLink, setReferralLink] = useState<string | null>(null);
  // Square-only-organizer cart checkout fix (2026-09-10, findasale-dev, P0): dedicated modal
  // state for the Square Web Payments SDK tokenize-then-charge flow, mirroring CheckoutModal.tsx's
  // isBountySquare branch (squareSubmitting/squareError/squareSuccess) for the cart case.
  const [showSquareCartCheckout, setShowSquareCartCheckout] = useState(false);
  const [squareCartSubmitting, setSquareCartSubmitting] = useState(false);
  const [squareCartError, setSquareCartError] = useState<string | null>(null);
  const [squareCartSuccess, setSquareCartSuccess] = useState(false);
  const [squareCartPurchaseIds, setSquareCartPurchaseIds] = useState<string[]>([]);
  // Set when part of the order was gone by the time it was paid for and that part was refunded.
  const [squareCartNotice, setSquareCartNotice] = useState<string | null>(null);

  const { data: holds = [], isLoading, refetch } = useQuery({
    queryKey: ['my-holds-full'],
    queryFn: async () => {
      const response = await api.get('/reservations/my-holds-full');
      return response.data as Hold[];
    },
    // Signed-in shoppers only: an anonymous visitor opening the drawer would just 401 every 30 seconds.
    enabled: isOpen && !!user,
    refetchInterval: 30000,
  });

  // Fetch shopper QR code
  useQuery({
    queryKey: ['shopper-qr'],
    queryFn: async () => {
      if (!user?.id) return null;
      const response = await api.get(`/users/qr/${user.id}`);
      if (response.data?.qrCodeDataUrl) {
        setShopperQRCodeDataUrl(response.data.qrCodeDataUrl);
      }
      return response.data;
    },
    enabled: isOpen && !!user?.id,
  });

  // Fetch referral link for QR modal share button
  useQuery({
    queryKey: ['my-referral-code'],
    queryFn: async () => {
      const response = await api.get('/referrals/my-code');
      if (response.data?.code) {
        const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
        setReferralLink(`${baseUrl}/register?ref=${response.data.code}`);
      }
      return response.data;
    },
    enabled: isOpen && !!user?.id,
  });

  // ADR-025 / legal-direct-charges-migration-2026-08-09.md deliverable #1: checkout
  // disclosure copy needs the organizer's display name. The cart (useShopperCart) only
  // stores itemIds/saleId locally -- no organizer name is already in-memory here -- so
  // this reuses the existing public GET /sales/:id endpoint (same one pages/sales/[id].tsx
  // calls) rather than adding a new backend route. Read-only, cart-checkout-only lookup.
  const { data: cartSaleData } = useQuery({
    queryKey: ['cart-sale-organizer', cart.saleId],
    queryFn: async () => {
      const response = await api.get(`/sales/${cart.saleId}`);
      return response.data;
    },
    enabled: isOpen && !!cart.saleId && cart.cartCount > 0,
    staleTime: 5 * 60 * 1000,
  });
  const cartOrganizerName: string | undefined = cartSaleData?.organizer?.businessName;
  // Square-only-organizer cart checkout fix (2026-09-10, findasale-dev, P0): CartDrawer used to
  // hardcode POST /stripe/create-cart-checkout-session with zero processor awareness -- broken
  // end-to-end for a Square-only organizer (no live Stripe Connect onboarding, e.g. Maple Lake
  // Mall, Artifact). Square-wins-when-both-present priority matches payoutController.ts's
  // resolvePayoutProcessor and CheckoutModal.tsx's isBountySquare check (read both before writing
  // this). saleController.ts's getSale now returns these fields on organizer for exactly this
  // purpose (see that file's own comment on the change).
  const cartOrganizerSquareOnboarded: boolean = cartSaleData?.organizer?.squareOnboarded === true;
  const cartOrganizerSquareMerchantId: string | null | undefined = cartSaleData?.organizer?.squareMerchantId;
  const cartOrganizerSquareLocationId: string | null | undefined = cartSaleData?.organizer?.squareLocationId;
  const isCartOrgSquareOnly = cartOrganizerSquareOnboarded && !!cartOrganizerSquareMerchantId;

  const cancelMutation = useMutation({
    mutationFn: (reservationId: string) => api.delete(`/reservations/${reservationId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['my-holds-full'] });
      showToast('Hold released', 'success');
    },
    onError: (err: any) => {
      showToast(err.response?.data?.message || 'Failed to release hold', 'error');
    },
  });

  const placeHoldMutation = useMutation({
    mutationFn: (cartItem: typeof cart.items[0]) =>
      postHold({ itemId: cartItem.id, saleId: cartItem.saleId }),
    onSuccess: (_, cartItem) => {
      cart.removeItem(cartItem.id);
      queryClient.invalidateQueries({ queryKey: ['my-holds-full'] });
      showToast('Item placed on hold', 'success');
    },
    onError: (err: any) => {
      showToast(err.response?.data?.message || 'Failed to place hold', 'error');
    },
  });

  const handleRemoveHold = (reservationId: string) => {
    cancelMutation.mutate(reservationId);
  };

  const handleHoldExpiry = (_reservationId: string) => {
    refetch(); // silently remove expired hold from list
  };

  const handlePlaceHold = (cartItem: typeof cart.items[0]) => {
    placeHoldMutation.mutate(cartItem);
  };

  const handleClearCart = () => {
    cart.clearCart();
    showToast('Cart cleared', 'info');
    setConfirmingClear(false);
  };

  // Stripe removal (2026-09-12): handleCheckout is only reached via handleGoToCheckout's
  // non-Square fallback below -- an organizer without a live Square account. There is no
  // payment processor left to route a cart checkout through, so surface the standard
  // seller-not-ready message instead of calling the now-deleted
  // /stripe/create-cart-checkout-session endpoint (removed this pass along with
  // stripeController.ts's createCartCheckoutSession).
  const handleCheckout = async () => {
    if (cart.cartCount === 0) return;
    showToast("This seller isn't set up to accept online payments yet. Please contact the organizer to arrange your purchase.", 'error');
  };

  // Square-only-organizer cart checkout fix (2026-09-10, findasale-dev, P0): parallel path to
  // handleCheckout above, used only when isCartOrgSquareOnly. Opens a tokenization modal
  // (SquarePaymentRequestForm, the same Web Payments SDK component the bounty-purchase Square
  // flow already uses) instead of redirecting to a hosted Stripe Checkout Session -- Square's
  // CreatePayment needs a client-side sourceId token before the backend can charge anything.
  const handleGoToCheckout = () => {
    if (cart.cartCount === 0) return;
    if (isCartOrgSquareOnly) {
      setSquareCartError(null);
      setSquareCartSuccess(false);
      setShowSquareCartCheckout(true);
      return;
    }
    handleCheckout();
  };

  // Called once SquarePaymentRequestForm's card.tokenize() succeeds (sourceId in hand). Square's
  // CreatePayment is synchronous on the backend (see squarePaymentController.ts's
  // createSquareCartPayment header comment) -- a 200 here means every Purchase row for the cart
  // is already created and PAID, no webhook/confirm step needed.
  const handleSquareCartTokenized = async (sourceId: string) => {
    if (cart.cartCount === 0) return;
    setSquareCartSubmitting(true);
    setSquareCartError(null);
    try {
      const itemIds = cart.items.map((item) => item.id);
      // Creator Program attribution (validated server-side against the cart's sale).
      const affiliateLinkId = getAffiliateLinkIdForCheckout(cart.saleId);
      const res = await api.post('/square-payment/create-cart-payment', {
        itemIds,
        sourceId,
        ...(affiliateLinkId ? { affiliateLinkId } : {}),
      });
      if (res.data?.purchaseIds) {
        setSquareCartPurchaseIds(res.data.purchaseIds);
        setSquareCartNotice(typeof res.data.message === 'string' ? res.data.message : null);
        setSquareCartSuccess(true);
        cart.clearCart();
        queryClient.invalidateQueries({ queryKey: ['my-holds-full'] });
      } else {
        setSquareCartError('Payment did not complete. Please try again.');
      }
    } catch (err: any) {
      const message = err?.response?.data?.error || err?.response?.data?.message || 'Payment failed. Please try again.';
      setSquareCartError(message);
    } finally {
      setSquareCartSubmitting(false);
    }
  };

  const handleShareWithCashier = async () => {
    if (!cart.saleId || cart.cartCount === 0) return;
    setShareStatus('sharing');
    try {
      await api.post('/pos/sessions', {
        saleId: cart.saleId,
        cartItems: cart.items.map(item => ({
          id: item.id,
          title: item.title,
          price: item.price ?? 0,
          photoUrl: item.photoUrl,
          saleId: item.saleId,
        })),
      });
      setShareStatus('shared');
      showToast('Cart shared with cashier', 'success');
    } catch (err) {
      setShareStatus('error');
      showToast('Failed to share cart', 'error');
      console.error('[drawer] Share cart error:', err);
    }
  };

  const handleShareQrLink = async () => {
    const link = referralLink || (typeof window !== 'undefined' ? window.location.origin : '');
    if (navigator.share) {
      try {
        await navigator.share({ title: 'FindA.Sale', url: link });
      } catch {
        // User cancelled: no toast needed
      }
    } else {
      try {
        await navigator.clipboard.writeText(link);
        showToast('Link copied to clipboard!', 'success');
      } catch {
        showToast('Could not copy link', 'error');
      }
    }
  };

  // Hold prices are stored as dollars in DB; cart items are stored as cents via useShopperCart
  const holdsTotal = holds.reduce((sum, hold) => sum + (hold.item.price || 0), 0); // dollars
  const cartTotalCents = cart.getTotal(); // cents
  const grandTotal = holdsTotal + (cartTotalCents / 100); // unified dollars
  const hasContent = holds.length > 0 || cart.cartCount > 0;

  // Login gate (2026-09-29, ported from the old ShopperCartDrawer): anonymous arrivals, e.g. from
  // Facebook/Instagram Shop via pages/checkout.tsx -> sales/[id]?fbCheckout=...&cart=open, must log in
  // before checkout. Uses the same ?redirect=<encoded path> convention pages/login.tsx honours (it only
  // accepts values starting with '/'). router.asPath (not window.location) keeps SSR and client markup
  // identical. cart=open is appended so the drawer re-opens after login on pages that support it.
  const loginHref = (() => {
    let path = (router.asPath || '/').split('#')[0];
    if (!path.startsWith('/') || path.startsWith('//')) path = '/';
    if (!/[?&]cart=open(&|$)/.test(path)) {
      path += (path.includes('?') ? '&' : '?') + 'cart=open';
    }
    return '/login?redirect=' + encodeURIComponent(path);
  })();

  // Keep the anonymous cart through login. useShopperCart scopes its localStorage key per user
  // (fas_shopper_cart_<userId>) while an anonymous browser uses the bare fas_shopper_cart key, so
  // without this step the items added before logging in would be orphaned the moment the user id
  // appears. Adopt them once into the user's own cart, then drop the anonymous key (AuthContext.logout
  // also removes it). If the user's cart already holds a different sale we leave the anonymous cart
  // untouched rather than silently discarding either side. Writing localStorage + firing fas_cart_sync
  // is the same channel useShopperCart's own instances use to stay in step.
  useEffect(() => {
    if (!user?.id || !cart.isHydrated || typeof window === 'undefined') return;
    try {
      const anonRaw = localStorage.getItem('fas_shopper_cart');
      if (!anonRaw) return;
      const anon = JSON.parse(anonRaw) as { items?: typeof cart.items; saleId?: string | null };
      const anonItems = Array.isArray(anon?.items) ? anon.items : [];
      if (anonItems.length === 0) {
        localStorage.removeItem('fas_shopper_cart');
        return;
      }
      const ownKey = `fas_shopper_cart_${user.id}`;
      const ownRaw = localStorage.getItem(ownKey);
      const own = ownRaw ? (JSON.parse(ownRaw) as { items?: typeof cart.items; saleId?: string | null }) : null;
      const ownItems = Array.isArray(own?.items) ? own!.items! : [];
      const anonSale = anon.saleId ?? anonItems[0]?.saleId ?? null;
      const ownSale = own?.saleId ?? ownItems[0]?.saleId ?? null;
      if (ownItems.length > 0 && anonSale && ownSale && anonSale !== ownSale) return;
      const known = new Set(ownItems.map((i) => i.id));
      const merged = [...ownItems, ...anonItems.filter((i) => !known.has(i.id))];
      localStorage.setItem(ownKey, JSON.stringify({ items: merged, saleId: ownSale || anonSale }));
      localStorage.removeItem('fas_shopper_cart');
      window.dispatchEvent(new Event('fas_cart_sync'));
    } catch (err) {
      console.error('[drawer] Failed to adopt anonymous cart after login:', err);
    }
  }, [user?.id, cart.isHydrated]);

  const handleBackdropClick = () => {
    onClose();
  };

  const handleDrawerClick = (e: React.MouseEvent) => {
    e.stopPropagation();
  };

  // Payment-popup-behind-cart fix (2026-08-31, confirmed live on a real "Send to Phone"
  // split-tender transaction): Layout.tsx's root wrapper has `overflow-x-hidden`
  // (needed elsewhere to stop horizontal scroll bleed), and this drawer was rendered as
  // a plain child of it. iOS Safari treats ANY `overflow` value other than `visible` on
  // an ancestor as a new containing block for `position: fixed` descendants -- this
  // drawer's fixed panel got trapped inside that ancestor instead of the true viewport,
  // so PosPaymentRequestAlert's fixed z-[9999] overlay (rendered as a true top-level
  // sibling in _app.tsx, outside Layout entirely) could end up painted BEHIND this
  // trapped drawer once it was open. Confirmed: closing the cart made the payment
  // request visible, exactly the trapped-containing-block symptom. Fix: portal this
  // drawer straight to document.body, same escape-hatch already used by
  // FeedbackMenu.tsx in this codebase, so it always shares the true top-level
  // stacking context no matter what Layout wraps it in.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const drawerContent = (
    <>
      {/* Backdrop overlay: click to close */}
      {isOpen && (
        <div
          className="fixed inset-0 bg-black bg-opacity-50 z-40 transition-opacity"
          onClick={handleBackdropClick}
          aria-hidden="true"
        />
      )}

      {/* Slide-out drawer from right */}
      <div
        className={`fixed right-0 top-0 h-full w-full max-w-sm bg-white dark:bg-gray-800 shadow-lg z-50 flex flex-col transition-transform duration-300 transform ${
          isOpen ? 'translate-x-0' : 'translate-x-full'
        }`}
        onClick={handleDrawerClick}
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-warm-200 dark:border-gray-700">
          <div className="flex flex-col">
            <h2 className="text-xl font-bold text-warm-900 dark:text-gray-50">My Cart</h2>
            {shopperQRCodeDataUrl && (
              <button
                onClick={() => setShowQrModal(true)}
                className="text-xs font-medium text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 mt-1 text-left"
              >
                Show My QR
              </button>
            )}
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-md text-warm-600 dark:text-gray-400 hover:text-warm-900 dark:hover:text-gray-200 hover:bg-warm-100 dark:hover:bg-gray-700 transition-colors"
            aria-label="Close cart drawer"
          >
            <svg className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>

        {/* Content: scrollable */}
        <div className="flex-1 overflow-y-auto">
          {isLoading && cart.cartCount === 0 ? (
            <div className="p-4 text-center text-warm-600 dark:text-gray-400">
              <p>Loading your cart…</p>
            </div>
          ) : holds.length === 0 && cart.cartCount === 0 ? (
            <div className="p-6 text-center">
              <svg
                className="h-12 w-12 mx-auto text-warm-300 dark:text-gray-600 mb-3"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z"
                />
              </svg>
              <p className="text-warm-700 dark:text-gray-300 font-medium mb-3">Your cart is empty</p>
              <button
                onClick={onClose}
                className="inline-block text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 font-medium"
              >
                Continue Shopping
              </button>
            </div>
          ) : (
            <div>
              {/* On Hold Section */}
              {holds.length > 0 && (
                <div>
                  <div className="px-4 py-3 bg-warm-50 dark:bg-gray-700 border-b border-warm-200 dark:border-gray-600">
                    <h3 className="text-sm font-semibold text-warm-900 dark:text-gray-50">On Hold ({holds.length})</h3>
                  </div>
                  <div className="divide-y divide-warm-200 dark:divide-gray-700">
                    {holds.map((hold) => (
                      <div key={hold.id} className="p-4 hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors">
                        {/* Item Thumbnail & Details */}
                        <div className="flex gap-3 mb-3">
                          <div className="flex-shrink-0 w-20">
                            <Link href={`/items/${hold.item.id}`}>
                              <img
                                src={
                                  hold.item.photoUrls?.[0]
                                    ? getItemImageUrl(getThumbnailUrl(hold.item.photoUrls[0])) ?? hold.item.photoUrls[0]
                                    : '/images/placeholder.svg'
                                }
                                alt={hold.item.title}
                                className="w-20 h-20 object-cover rounded-lg hover:opacity-90 transition-opacity"
                              />
                            </Link>
                          </div>

                          <div className="flex-1 min-w-0">
                            <Link
                              href={`/items/${hold.item.id}`}
                              className="font-semibold text-warm-900 dark:text-gray-50 hover:text-amber-600 dark:hover:text-amber-400 line-clamp-2 text-sm"
                            >
                              {hold.item.title}
                            </Link>
                            <p className="text-xs text-warm-500 dark:text-gray-400 mt-1">
                              <Link
                                href={`/sales/${hold.item.sale.id}`}
                                className="hover:text-amber-600 dark:hover:text-amber-400"
                              >
                                {hold.item.sale.title}
                              </Link>
                            </p>

                            {hold.item.price && (
                              <p className="text-sm font-bold text-amber-700 dark:text-amber-400 mt-1">
                                ${hold.item.price.toFixed(2)}
                              </p>
                            )}
                          </div>
                        </div>

                        {/* Hold Timer */}
                        <div className="mb-3 text-xs">
                          <HoldTimer
                            expiresAt={hold.expiresAt}
                            onExpiry={() => handleHoldExpiry(hold.id)}
                          />
                        </div>

                        {/* Pay Now: hold has a pending invoice with a live Stripe Checkout URL */}
                        {hold.invoiceCheckoutUrl && (
                          <button
                            onClick={() => { window.location.href = hold.invoiceCheckoutUrl as string; }}
                            className="w-full text-xs font-semibold py-2 px-3 rounded bg-amber-600 hover:bg-amber-700 dark:bg-amber-700 dark:hover:bg-amber-800 text-white transition-colors mb-2"
                          >
                            Pay Now
                          </button>
                        )}

                        {/* Remove Button */}
                        <button
                          onClick={() => handleRemoveHold(hold.id)}
                          disabled={cancelMutation.isPending}
                          className="w-full text-xs font-medium py-2 px-3 rounded border border-red-400 dark:border-red-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors disabled:opacity-50"
                        >
                          {cancelMutation.isPending ? 'Releasing…' : 'Remove Hold'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Saved in Cart Section */}
              {cart.cartCount > 0 && (
                <div>
                  {holds.length > 0 && (
                    <div className="border-t border-warm-200 dark:border-gray-700" />
                  )}
                  <div className="px-4 py-3 bg-warm-50 dark:bg-gray-700 border-b border-warm-200 dark:border-gray-600">
                    <h3 className="text-sm font-semibold text-warm-900 dark:text-gray-50">Saved in Cart ({cart.cartCount})</h3>
                  </div>
                  <div className="divide-y divide-warm-200 dark:divide-gray-700">
                    {cart.items.map((item) => (
                      <div key={item.id} className="p-4 hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors">
                        {/* Item Thumbnail & Details */}
                        <div className="flex gap-3 mb-3">
                          <div className="flex-shrink-0 w-20">
                            <Link href={`/items/${item.id}`} onClick={onClose}>
                              <div className="w-20 h-20 bg-warm-100 dark:bg-gray-700 rounded-lg overflow-hidden flex items-center justify-center">
                                {item.photoUrl ? (
                                  <img
                                    src={getItemImageUrl(getThumbnailUrl(item.photoUrl)) ?? item.photoUrl}
                                    alt={item.title}
                                    className="w-full h-full object-cover hover:opacity-90 transition-opacity"
                                  />
                                ) : (
                                  <span className="text-warm-400 dark:text-gray-600 text-xs text-center px-1">No image</span>
                                )}
                              </div>
                            </Link>
                          </div>

                          <div className="flex-1 min-w-0 flex flex-col justify-between">
                            <div>
                              <Link
                                href={`/items/${item.id}`}
                                onClick={onClose}
                                className="font-semibold text-warm-900 dark:text-gray-50 hover:text-amber-600 dark:hover:text-amber-400 line-clamp-2 text-sm"
                              >
                                {item.title}
                              </Link>
                              {item.price !== null && (
                                <p className="text-sm font-bold text-amber-700 dark:text-amber-400 mt-1">
                                  ${(item.price / 100).toFixed(2)}
                                </p>
                              )}
                              {item.price === null && (
                                <p className="text-sm text-warm-500 dark:text-gray-400 mt-1">Price: N/A</p>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Place Hold + Remove Buttons */}
                        <div className="flex gap-2">
                          <button
                            onClick={() => handlePlaceHold(item)}
                            disabled={placeHoldMutation.isPending}
                            className="flex-1 text-xs font-semibold py-2 px-3 rounded bg-amber-600 hover:bg-amber-700 dark:bg-amber-700 dark:hover:bg-amber-800 text-white transition-colors disabled:opacity-50"
                          >
                            {placeHoldMutation.isPending ? 'Placing…' : 'Place Hold'}
                          </button>
                          <button
                            onClick={() => { cart.removeItem(item.id); showToast('Item removed from cart', 'info'); }}
                            className="text-xs font-medium py-2 px-3 rounded border border-red-400 dark:border-red-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer: totals & action buttons */}
        {hasContent && (
          <div className="border-t border-warm-200 dark:border-gray-700 p-4 space-y-3">
            {/* Subtotals */}
            {holds.length > 0 && (
              <div className="flex justify-between items-center text-sm">
                <span className="text-warm-700 dark:text-gray-300">On Hold</span>
                <span className="font-semibold text-warm-900 dark:text-gray-50">
                  ${holdsTotal.toFixed(2)}
                </span>
              </div>
            )}
            {cart.cartCount > 0 && (
              <div className="flex justify-between items-center text-sm">
                <span className="text-warm-700 dark:text-gray-300">Cart Subtotal</span>
                <span className="font-semibold text-warm-900 dark:text-gray-50">
                  ${(cartTotalCents / 100).toFixed(2)}
                </span>
              </div>
            )}

            {/* Grand Total */}
            <div className="flex justify-between items-center border-t border-warm-200 dark:border-gray-700 pt-3">
              <span className="text-warm-700 dark:text-gray-300 font-medium">Total</span>
              <span className="text-xl font-bold text-amber-700 dark:text-amber-400">
                ${grandTotal.toFixed(2)}
              </span>
            </div>

            {/* Action Buttons */}
            <div className="space-y-2 pt-2">
              {/* ADR-025 checkout disclosure micro-copy. Stripe removal (2026-09-12): Stripe
                  is gone platform-wide, so only ever name Square here -- a non-Square-onboarded
                  organizer gets the seller-not-ready message from handleCheckout instead of a
                  processor name at all. */}
              {cart.cartCount > 0 && cartOrganizerName && isCartOrgSquareOnly && (
                <p className="text-xs text-warm-500 dark:text-gray-400 text-center">
                  Buying from {cartOrganizerName} &middot; Payment processed securely by Square.
                </p>
              )}

              {/* Go to Checkout: login gate for anonymous shoppers (e.g. arriving from Facebook/Instagram Shop) */}
              {user ? (
                <button
                  onClick={handleGoToCheckout}
                  disabled={checkoutLoading || cart.cartCount === 0}
                  className="w-full bg-amber-600 dark:bg-amber-700 hover:bg-amber-700 dark:hover:bg-amber-800 text-white font-semibold py-2 px-4 rounded-lg transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {checkoutLoading ? 'Processing…' : 'Go to Checkout'}
                </button>
              ) : (
                <>
                  <Link
                    href={loginHref}
                    onClick={onClose}
                    className="block w-full text-center bg-amber-600 dark:bg-amber-700 hover:bg-amber-700 dark:hover:bg-amber-800 text-white font-semibold py-2 px-4 rounded-lg transition-colors"
                  >
                    Log in or register to check out
                  </Link>
                  <p className="text-xs text-warm-500 dark:text-gray-400 text-center">
                    Your cart is saved and will be waiting for you after you log in.
                  </p>
                </>
              )}

              {/* Continue Shopping (footer; the empty state has its own) */}
              <button
                onClick={onClose}
                className="w-full bg-warm-100 dark:bg-gray-700 hover:bg-warm-200 dark:hover:bg-gray-600 text-warm-900 dark:text-gray-50 font-semibold py-2 px-4 rounded-lg transition-colors"
              >
                Continue Shopping
              </button>

              {/* Share with cashier */}
              {cart.saleId && (
                <button
                  onClick={handleShareWithCashier}
                  disabled={shareStatus === 'sharing'}
                  className="w-full py-3 rounded-xl bg-sage-700 dark:bg-sage-800 text-white font-semibold text-sm hover:bg-sage-800 dark:hover:bg-sage-900 transition disabled:opacity-50"
                >
                  {shareStatus === 'sharing' ? 'Sharing...' : shareStatus === 'shared' ? '✓ Cart shared with cashier' : '🛒 Share cart with cashier'}
                </button>
              )}
              {shareStatus === 'shared' && (
                <p className="text-xs text-center text-warm-500 dark:text-gray-400 mt-1">The organizer can now see your items at checkout</p>
              )}

              {/* Clear Cart */}
              {!confirmingClear ? (
                <button
                  onClick={() => setConfirmingClear(true)}
                  className="w-full text-xs font-medium py-2 px-3 rounded border border-warm-300 dark:border-gray-600 text-warm-700 dark:text-gray-300 hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
                >
                  Clear Cart
                </button>
              ) : (
                <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-3 space-y-2">
                  <p className="text-xs font-medium text-red-800 dark:text-red-300">Clear all saved items from cart?</p>
                  <div className="flex gap-2">
                    <button
                      onClick={handleClearCart}
                      className="flex-1 text-xs font-semibold py-2 px-3 rounded bg-red-600 dark:bg-red-700 text-white hover:bg-red-700 dark:hover:bg-red-800 transition-colors"
                    >
                      Yes, clear all
                    </button>
                    <button
                      onClick={() => setConfirmingClear(false)}
                      className="flex-1 text-xs font-semibold py-2 px-3 rounded border border-warm-300 dark:border-gray-600 text-warm-700 dark:text-gray-300 hover:bg-warm-50 dark:hover:bg-gray-700 transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* QR Modal */}
        {showQrModal && shopperQRCodeDataUrl && (
          <div
            className="fixed inset-0 bg-black bg-opacity-60 z-50 flex items-center justify-center p-4"
            onClick={() => setShowQrModal(false)}
          >
            <div
              className="bg-gray-900 dark:bg-gray-950 rounded-lg p-6 max-w-sm w-full shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex justify-between items-center mb-6">
                <h2 className="text-xl font-bold text-white">Your QR Code</h2>
                <button
                  onClick={() => setShowQrModal(false)}
                  className="p-1 rounded-md text-gray-400 hover:text-white transition-colors"
                  aria-label="Close QR modal"
                >
                  <svg className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <div className="flex justify-center mb-2">
                <button
                  onClick={() => setQrExpanded((prev) => !prev)}
                  className="focus:outline-none focus:ring-2 focus:ring-amber-500 rounded-lg"
                  aria-label={qrExpanded ? 'Shrink QR code' : 'Expand QR code'}
                  title={qrExpanded ? 'Click to shrink' : 'Click to expand'}
                >
                  <img
                    src={shopperQRCodeDataUrl}
                    alt="Your personal QR code for checkout"
                    className={`border-4 border-amber-600 rounded-lg transition-all duration-200 ${qrExpanded ? 'w-72 h-72' : 'w-56 h-56'}`}
                  />
                </button>
              </div>
              <p className="text-center text-xs text-gray-500 mb-4">Tap QR to {qrExpanded ? 'shrink' : 'expand'}</p>
              <p className="text-center text-sm text-gray-300 mb-4">
                Show this to the organizer at checkout
              </p>
              <button
                onClick={handleShareQrLink}
                className="w-full bg-amber-600 hover:bg-amber-700 text-white py-2 px-4 rounded-lg font-semibold transition-colors"
              >
                Share My Link
              </button>
            </div>
          </div>
        )}

        {/* Square Cart Checkout Modal (2026-09-10, findasale-dev, P0): shown only when
            isCartOrgSquareOnly. Mirrors CheckoutModal.tsx's isBountySquare branch -- tokenize via
            SquarePaymentRequestForm (Web Payments SDK), then POST { itemIds, sourceId } to
            /square-payment/create-cart-payment, which is synchronous (charge is done in that one
            request/response, no webhook/confirm step). */}
        {showSquareCartCheckout && (
          <div
            className="fixed inset-0 bg-black bg-opacity-60 z-50 flex items-center justify-center p-4"
            onClick={() => { if (!squareCartSubmitting) setShowSquareCartCheckout(false); }}
          >
            <div
              className="bg-white dark:bg-gray-800 rounded-lg p-6 max-w-sm w-full shadow-2xl max-h-[85vh] overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex justify-between items-center mb-4">
                <h2 className="text-lg font-bold text-warm-900 dark:text-gray-50">Complete Purchase</h2>
                {!squareCartSubmitting && (
                  <button
                    onClick={() => setShowSquareCartCheckout(false)}
                    className="text-warm-400 hover:text-warm-600 text-2xl leading-none"
                    aria-label="Close"
                  >
                    &times;
                  </button>
                )}
              </div>

              {squareCartSuccess ? (
                <div className="text-center">
                  <div className="mb-4 p-4 bg-green-50 dark:bg-green-900/20 rounded-lg border border-green-200 dark:border-green-800">
                    <p className="text-3xl mb-2">✅</p>
                    <p className="text-lg font-bold text-green-900 dark:text-green-200 mb-1">Order Confirmed!</p>
                    <p className="text-xs text-green-700 dark:text-green-400 mb-3">Your payment has been processed successfully.</p>
                  </div>
                  {squareCartNotice && (
                    <div className="mb-4 p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded text-amber-900 dark:text-amber-200 text-sm text-left" role="status">
                      {squareCartNotice}
                    </div>
                  )}
                  <button
                    onClick={() => {
                      setShowSquareCartCheckout(false);
                      setSquareCartSuccess(false);
                      onClose();
                      // Stripe dead-link precedent (2026-09-09, findasale-dev BUG MODE):
                      // /shopper/purchases is not a real route. Single-purchase carts go straight
                      // to the persistent purchase page; multi-item carts fall back to the real
                      // shopper dashboard list, same choice squarePaymentController.ts's own
                      // buyer notification link makes for this exact response shape.
                      if (typeof window !== 'undefined') {
                        window.location.href = squareCartPurchaseIds.length === 1
                          ? `/purchases/${squareCartPurchaseIds[0]}`
                          : '/shopper/dashboard';
                      }
                    }}
                    className="w-full py-2 px-4 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded"
                  >
                    Done
                  </button>
                </div>
              ) : (
                <>
                  <div className="mb-4 p-3 bg-warm-50 dark:bg-gray-700 rounded-lg">
                    <p className="text-sm text-warm-600 dark:text-warm-300">{cart.cartCount} item{cart.cartCount === 1 ? '' : 's'}</p>
                    <div className="flex justify-between font-bold text-warm-900 dark:text-warm-100 border-t border-warm-300 dark:border-gray-600 pt-2 mt-2 text-sm">
                      <span>Total Due</span>
                      <span>${(cartTotalCents / 100).toFixed(2)}</span>
                    </div>
                  </div>

                  {squareCartError && (
                    <div className="mb-4 p-3 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 rounded text-red-700 dark:text-red-300 text-sm">
                      <p className="mb-2">{squareCartError}</p>
                      <button
                        type="button"
                        onClick={() => setSquareCartError(null)}
                        className="text-xs underline text-red-600 hover:text-red-800 font-medium"
                      >
                        Try Again
                      </button>
                    </div>
                  )}

                  <SquarePaymentRequestForm
                    requestId={cart.saleId || 'cart'}
                    totalAmountCents={cartTotalCents}
                    squareLocationId={cartOrganizerSquareLocationId ?? null}
                    onSuccess={handleSquareCartTokenized}
                    onError={setSquareCartError}
                    isProcessing={squareCartSubmitting}
                  />

                  <button
                    type="button"
                    onClick={() => setShowSquareCartCheckout(false)}
                    disabled={squareCartSubmitting}
                    className="w-full mt-3 py-2 px-4 border border-warm-300 rounded text-warm-700 dark:text-warm-300 hover:bg-warm-50 dark:hover:bg-gray-700 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );

  if (!mounted) return null;
  return ReactDOM.createPortal(drawerContent, document.body);
};

export default CartDrawer;
