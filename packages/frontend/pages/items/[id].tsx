import React, { useState, useEffect, useRef } from 'react';
import { jsonLdSafe } from '@/lib/jsonLdSafe';
import { logIsrWrite } from '@/lib/isrWriteLogger'; // ADR-2026-09-16: ISR regeneration logging
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { GetStaticPropsContext, GetStaticPathsResult } from 'next';
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import type { Socket } from 'socket.io-client'; // type-only. Prevents SSR module crash
import api from '../../lib/api';
import { formatCategoryLabel } from '../../lib/itemConstants';
import { shopperConditionText } from '../../lib/shopperCondition';
import { useAuth } from '../../components/AuthContext';
import { useFeedbackSurvey } from '../../hooks/useFeedbackSurvey';
import CheckoutModal from '../../components/CheckoutModal';
import PhotoLightbox from '../../components/PhotoLightbox';
import PhotoOrPlaceholder from '../../components/PhotoOrPlaceholder';
import CountdownTimer from '../../components/CountdownTimer'; // CD2: Live Drop
import ReverseAuctionBadge from '../../components/ReverseAuctionBadge'; // CD2 Phase 4
import BuyingPoolCard from '../../components/BuyingPoolCard';
import { useToast } from '../../components/ToastContext';
import ItemShareButton from '../../components/ItemShareButton';
import SocialProofMessage from '../../components/SocialProofMessage'; // Feature #54
import RarityBadge from '../../components/RarityBadge'; // Feature #57
import { shownRarity } from '../../lib/rarityFilter';
import { getItemImageUrl, getThumbnailUrl, getOptimizedUrl } from '../../lib/imageUtils';
import { formatDistanceToNow, parseISO } from 'date-fns';
import { useHeartAnimation } from '../../hooks/useHeartAnimation';
import Skeleton from '../../components/Skeleton';
import ItemOGMeta from '../../components/ItemOGMeta';
import QrCodeModal from '../../components/QrCodeModal'; // Feature #85: Treasure Hunt QR
import ItemQrScanPrompt from '../../components/ItemQrScanPrompt'; // #85/#317/#408: QR-visit scan client (location only on tap)
import TreasureHuntClaim from '../../components/TreasureHuntClaim'; // Daily Treasure Hunt: Claim your XP
import HoldButton from '../../components/HoldButton'; // Feature #121: Hold Button
import HoldTimer from '../../components/HoldTimer'; // Feature #121: Hold Timer
import HoldToPayModal from '../../components/HoldToPayModal'; // Hold-to-Pay: Organizer invoice modal
import HoldInvoiceStatusCard from '../../components/HoldInvoiceStatusCard'; // Hold-to-Pay: Shopper payment status
import { useShopperCart } from '../../hooks/useShopperCart'; // Phase 1: Smart Cart
import ShopperCartFAB from '../../components/ShopperCartFAB'; // Phase 1: Smart Cart
import { useCart } from '../../context/CartContext';
import BidModal from '../../components/BidModal';
import { AUCTION_BUYER_PREMIUM_PCT, AUCTION_BUYER_PREMIUM_LABEL, buyerTotalWithPremium, buyerPremiumOn } from '../../lib/platformFees'; // one source of truth for the premium a shopper is shown
import BidHistory from '../../components/BidHistory'; // ADR-013 Phase 2: Bid history with anonymization
import SoldItemBanner from '../../components/SoldItemBanner';
import SimilarItemsGrid from '../../components/SimilarItemsGrid';
import EbayCompTiles from '../../components/EbayCompTiles';
import MessageComposeModal from '../../components/MessageComposeModal'; // ADR-097: item-scoped messaging entry point
import BulkLotCard from '../../components/BulkLotCard'; // ADR-136 (#659): bulk lot price per 1,000 in place of the buy buttons
import BulkPackCheckoutModal from '../../components/BulkPackCheckoutModal'; // ADR-136 Addendum E: buy whole packs of a lot online
import { BulkLot, readBulkStatus } from '../../lib/bulkLot';
import { KitContents, contentsPreviewText, contentsSchemaText, kitContentsView, lotPieceText } from '../../lib/itemContents';
import { serverFetch } from '@/lib/serverFetch';
import { cacheSecondsUntil } from '@/lib/seo/pageCacheTime';

interface Item {
  id: string;
  title: string;
  description: string;
  price: number;
  organizerId?: string; // ADR-097: type gap fix. Backend already returns this top-level field
  auctionStartPrice: number;
  auctionReservePrice?: number;
  currentBid: number;
  auctionClosed?: boolean;
  bidIncrement: number;
  auctionEndTime: string;
  auctionStatus?: 'INACTIVE' | 'ACTIVE' | 'ENDING_SOON' | 'ENDED'; // ADR-013 Phase 2
  status: string;
  photoUrls: string[];
  lotNumber?: string | null;
  isLiveDrop: boolean; // CD2
  liveDropAt: string | null; // CD2
  reverseAuction: boolean; // CD2 Phase 4 (deprecated. Use listingType)
  listingType?: string; // P2 #6: canonical field (FIXED | AUCTION | REVERSE_AUCTION | FLASH_DEAL)
  reverseDailyDrop?: number; // CD2 Phase 4
  reverseFloorPrice?: number; // CD2 Phase 4
  reverseStartDate?: string; // CD2 Phase 4
  isAiTagged?: boolean; // B2: AI tagging disclosure
  rarity?: string; // Feature #57: Item rarity badge (COMMON | UNCOMMON | RARE | LEGENDARY)
  isLegendary?: boolean; // the organizer's switch: Legendary whatever the rarity says
  shippingAvailable?: boolean; // ADR-110 Track 1: gates the "ship this to me" checkout toggle
  shippingPrice?: number | null; // ADR-110 Track 1: listing-time price; server recomputes the real charge from the buyer's ZIP at checkout
  sale: {
    id: string;
    title: string;
    description: string;
    startDate: string;
    endDate: string;
    zipCode: string;
    city?: string | null;
    // #402: organizer absorbs the premium — the bidder pays their bid and nothing more.
    coversFee?: boolean | null;
    organizer?: {
      name?: string;
      businessName?: string;
      rating?: number;
      userId?: string;
      subscriptionTier?: string; // Feature #65: Subscription Tiers for watermark policy
      removeWatermarkEnabled?: boolean; // Feature: OG watermark removal toggle
      // Square migration single-item-checkout fix (2026-09-11, findasale-dev BUG MODE):
      // threaded into CheckoutModal below so Square-only organizers route to Square
      // instead of unconditionally hitting Stripe (which they have no live account on).
      squareOnboarded?: boolean;
      squareMerchantId?: string | null;
      squareLocationId?: string | null;
    } | null;
    location?: string;
  };
  category: string;
  tags: string[];
  condition: string;
  conditionGrade?: string | null; // used goods only; shown to shoppers as plain words (Excellent, Very good, Good, Acceptable)
  soldAt: string | null;
  views: number;
  sharedBy: Array<{
    id: string;
    name: string;
  }>;
  likedBy: Array<{
    id: string;
    name: string;
  }>;
  cartCount: number;
  auctionType?: string;
  buyingPool?: {
    id: string;
    name: string;
    currentMembers: number;
    maxMembers: number;
  };
  itemPosition?: number; // V3: Physical position in multi-item layout
  isReserved?: boolean;
  // Hold-to-Pay (#221). The backend returns these ONLY to the organizer who owns the
  // sale (or an admin); the holding shopper gets reservedBy + invoiceExpiresAt for their
  // own hold, and everyone else gets nothing. Treat every one of them as absent.
  reservationId?: string;      // ItemReservation.id — what /reservations/:id/mark-sold keys on
  reservationStatus?: string;
  reservedBy?: string;
  reservedByName?: string;
  reservedByEmail?: string;
  invoiceCheckoutUrl?: string;
  invoiceExpiresAt?: string;
  invoiceItemCount?: number;
  invoiceTotalAmount?: number | null;
  variantSku?: string; // V4: Multi-variant support
  priceBeforeMarkdown?: number; // Feature #91: Auto-Markdown
  markdownApplied?: boolean; // Feature #91: Auto-Markdown
  organizerDiscountAmount?: number | string | null; // D-XP-003: Prisma Decimal, serialized as a string by getItemById
  organizerDiscountXp?: number; // D-XP-003: XP cost of discount
  stockTotal?: number | null; // ADR-087 P2: multi-unit stock pool total (null/1 = single-unit)
  stockSold?: number; // ADR-087 P2: units sold so far across all channels (server-owned)
  lotPieceCount?: number | null; // pieces sold together as one lot (never stock)
  kitContents?: KitContents | null; // kit items only: titles and per-kit counts
}

interface BidHistory {
  id: string;
  bidAmount: number;
  bidderLabel?: string;
  status?: string;
  timestamp: string;
  bidder?: {
    id: string;
    name: string;
  };
}

// SSR-fetched data for OG tags: avoids CSR hydration race with Facebook bot
interface OGItemData {
  id: string;
  title: string;
  description: string;
  price: number | null;
  condition: string | null;
  photoUrl: string | null;
  saleId: string;
  saleName: string;
  contentsText?: string | null; // "Kit of 3 pieces" / "Lot of 8 pieces" for link previews
  organizer?: {
    subscriptionTier?: string;
    removeWatermarkEnabled?: boolean;
  };
}

// Full item data for JSON-LD structured data
interface InitialItemData {
  id: string;
  title: string;
  description: string;
  price: number | null;
  priceBeforeMarkdown?: number | null;
  photoUrls: string[];
  status: string;
}

interface ItemDetailProps {
  ogData?: OGItemData | null;
  initialData?: InitialItemData | null;
}

/**
 * Map FindA.Sale condition values to Schema.org condition URIs
 * Schema.org ProductCondition: NewCondition, RefurbishedCondition, UsedCondition
 */
function mapConditionToSchema(condition: string): string {
  const conditionMap: Record<string, string> = {
    'NEW': 'NewCondition',
    'LIKE_NEW': 'NewCondition',
    'GOOD': 'UsedCondition',
    'FAIR': 'UsedCondition',
    'POOR': 'UsedCondition',
    'REFURBISHED': 'RefurbishedCondition',
  };
  return conditionMap[condition] || 'UsedCondition';
}

const ItemDetail: React.FC<ItemDetailProps> = ({ ogData, initialData }) => {
  const router = useRouter();
  const { id } = router.query;
  const { user, isLoading: sessionLoading } = useAuth();
  const { showToast } = useToast();
  const { showSurvey } = useFeedbackSurvey();
  const queryClient = useQueryClient();
  const shopperCart = useShopperCart(user?.id); // Phase 1: Smart Cart. Scoped to user

  // State
  const [selectedPhotoIndex, setSelectedPhotoIndex] = useState(0);
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [showBulkPackModal, setShowBulkPackModal] = useState(false); // ADR-136 Addendum E
  const [showPhotosModal, setShowPhotosModal] = useState(false);
  const [bidAmount, setBidAmount] = useState<number | null>(null);
  const [bidError, setBidError] = useState('');
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);
  const [currentLightboxIndex, setCurrentLightboxIndex] = useState(0);
  const [socket, setSocket] = useState<Socket | null>(null);
  const [isSubmittingBid, setIsSubmittingBid] = useState(false);
  const [bidHistory, setBidHistory] = useState<BidHistory[]>([]);
  const [showBidHistory, setShowBidHistory] = useState(false);
  const [estimatedTax, setEstimatedTax] = useState(0);
  const [buyersPremium, setBuyersPremium] = useState(0);
  const { openCart } = useCart();
  const [showQrModal, setShowQrModal] = useState(false); // Feature #85: Treasure Hunt QR
  const [showHoldToPayModal, setShowHoldToPayModal] = useState(false); // Hold-to-Pay: organizer invoice
  const [showSwitchSaleModal, setShowSwitchSaleModal] = useState(false); // Phase 1: Smart Cart. Cross-sale confirmation
  const [pendingCartItem, setPendingCartItem] = useState<any>(null); // Phase 1: Smart Cart
  const [bidModalOpen, setBidModalOpen] = useState(false);
  const [itemMessageModalOpen, setItemMessageModalOpen] = useState(false); // ADR-097
  const [scoutRevealModalOpen, setScoutRevealModalOpen] = useState(false);
  const [scoutRevealResults, setScoutRevealResults] = useState<Array<{ displayName: string; avatarUrl: string | null; savedAt: string }> | null>(null);
  const socketRef = useRef<Socket | null>(null);

  // Queries
  const {
    data: item,
    isPending: isItemLoading,
    error: itemError,
    refetch: refetchItem,
  } = useQuery<Item>({
    queryKey: ['item', id],
    queryFn: async () => {
      const response = await api.get(`/items/${id}`);
      return response.data;
    },
    enabled: !!id,
    staleTime: 30000,
  });

  const { data: bids = [], refetch: refetchBids } = useQuery<BidHistory[]>({
    queryKey: ['bids', id],
    queryFn: async () => {
      const response = await api.get(`/items/${id}/bids`);
      return response.data;
    },
    enabled: !!id,
  });

  // Favorite status query
  const { data: favoriteStatus, refetch: refetchFavoriteStatus } = useQuery({
    queryKey: ['favorite', id],
    enabled: !!id && !!user,
    queryFn: async () => {
      const response = await api.get(`/favorites/item/${id}`);
      return response.data;
    },
  });

  // Purchase status query: check if user has purchased this item
  const { data: purchaseStatus } = useQuery({
    queryKey: ['purchase-status', id, user?.id],
    enabled: !!id && !!user?.id,
    queryFn: async () => {
      try {
        const response = await api.get(`/users/purchases/${id}`);
        return response.data;
      } catch (err) {
        return null;
      }
    },
  });

  // Bulk lot (ADR-136, #659): when bulk lots are on and this item is one, its price per 1,000 and price list replace the
  // buy buttons (a lot is paid for at the register, never as one unit). Both requests are skipped while the feature is off.
  const { data: bulkStatus } = useQuery({
    queryKey: ['bulk-lots-status'],
    queryFn: async () => readBulkStatus((await api.get('/bulk-lots/status')).data),
    staleTime: 60 * 1000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const { data: bulkLotInfo = null } = useQuery<BulkLot | null>({
    queryKey: ['bulk-lot-public', id],
    queryFn: async () => {
      try {
        const res = await api.get(`/bulk-lots/item/${id}/public`);
        return (res.data?.data ?? null) as BulkLot | null;
      } catch {
        return null; // not a lot, or not public: show the normal item page
      }
    },
    enabled: !!id && bulkStatus?.enabled === true,
    staleTime: 30 * 1000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Mutations
  const placeBidMutation = useMutation({
    mutationFn: async (amount: number) => {
      const response = await api.post(`/items/${id}/bids`, { maxBidAmount: amount });
      return response.data;
    },
    onSuccess: (data) => {
      showToast('Bid placed successfully!', 'success');
      showSurvey('SH-3');
      refetchItem();
      refetchBids();
      setBidAmount(null);
      setBidError('');
      setIsSubmittingBid(false);
    },
    onError: (error: any) => {
      const message =
        error.response?.data?.message || 'Failed to place bid. Please try again.';
      setBidError(message);
      setIsSubmittingBid(false);
    },
  });

  const updateFavoriteMutation = useMutation({
    mutationFn: async () => {
      const response = await api.post(`/favorites/item/${id}`, {});
      return response.data;
    },
    onSuccess: () => {
      showSurvey('SH-2');
      refetchFavoriteStatus();
      queryClient.invalidateQueries({ queryKey: ['favorites'] });
      queryClient.invalidateQueries({ queryKey: ['items'] });
      // GA4 #465 Tier 2: shopper_item_favorited
      if (typeof window !== 'undefined' && window.gtag) {
        window.gtag('event', 'shopper_item_favorited', { event_category: 'engagement', item_id: String(id) });
      }
    },
  });

  // D-XP-006: Scout Reveal mutation
  const { updateUser } = useAuth();
  const scoutRevealMutation = useMutation({
    mutationFn: async () => {
      const response = await api.post(`/xp/spend/scout-reveal/${id}`);
      return response.data;
    },
    onSuccess: (data) => {
      // Sync rank updates to AuthContext
      if (data?.remainingXp !== undefined) {
        updateUser({
          guildXp: data.remainingXp,
        });
      }
      showToast('Scout reveal unlocked! (5 XP spent)', 'success');
      setScoutRevealResults(data.interestedUsers || []);
      setScoutRevealModalOpen(false);
      refetchItem();
    },
    onError: (error: any) => {
      const message = error.response?.data?.error || 'Failed to reveal scout info';
      showToast(message, 'error');
    },
  });


  // Animation hook
  const { triggerAnimation: triggerHeartAnimation } = useHeartAnimation();

  // SSR guard: prevents browser-only code from executing during server-side render.
  // React Query v5 isLoading = isPending && isFetching; during SSR isFetching=false so
  // isLoading=false, which bypasses the skeleton guard and crashes on undefined `item`.
  // The mounted flag ensures we only render the full component tree client-side.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);

  // GA4 #470: item_viewed conversion event: fires once per page load when item data arrives
  useEffect(() => {
    if (!item?.id) return;
    if (typeof window !== 'undefined' && window.gtag) {
      window.gtag('event', 'item_viewed', {
        item_id: item.id,
        item_name: item.title,
      });
    }
  }, [item?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Setup socket for live bidding
  // Dynamic import prevents socket.io-client from loading during SSR (fixes #33 500 error)
  useEffect(() => {
    if (!id) return;

    let newSocket: Socket | null = null;

    import('socket.io-client').then(({ io }) => {
      // S708: accessToken is in an httpOnly cookie: withCredentials carries it on handshake
      newSocket = io(process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001', {
        withCredentials: true,
        reconnection: true,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        reconnectionAttempts: 5,
      });

      newSocket.on('connect', () => {
        newSocket!.emit('join:item', id);
      });

      newSocket.on('bid-placed', (_data: unknown) => {
        refetchItem();
        refetchBids();
      });

      // ADR-013 Phase 2: Listen for auction extension
      newSocket.on('auctionExtended', (data: { itemId: string; newEndTime: string; message: string }) => {
        if (data.itemId === id) {
          refetchItem(); // Refresh to get new auctionEndTime
          showToast(data.message, 'info');
        }
      });

      newSocket.on('item-sold', (_data: unknown) => {
        refetchItem();
        queryClient.invalidateQueries({ queryKey: ['similar-items', id as string] });
      });

      socketRef.current = newSocket;
      setSocket(newSocket);
    });

    return () => {
      if (newSocket) newSocket.disconnect();
      else if (socketRef.current) { socketRef.current.disconnect(); socketRef.current = null; }
    };
  }, [id, refetchItem, refetchBids]);

  const handlePlaceBid = async () => {
    if (!user) {
      showToast('Please sign in to place a bid', 'warning');
      router.push(`/login?redirect=${encodeURIComponent(router.asPath)}`);
      return;
    }

    if (!bidAmount || bidAmount <= 0) {
      setBidError('Please enter a valid bid amount.');
      return;
    }

    if (!item) {
      setBidError('Item data not loaded.');
      return;
    }

    if (bidAmount <= item.currentBid) {
      setBidError(`Bid must be higher than ${item.currentBid}.`);
      return;
    }

    setIsSubmittingBid(true);
    placeBidMutation.mutate(bidAmount);
  };

  const handleBuyNow = async () => {
    // Guest checkout (single-item Buy It Now, 2026-07-18): no login gate: guests complete
    // checkout via Stripe without a FindA.Sale account. CheckoutModal collects guest
    // email/name when there is no logged-in user. Multi-item cart Add-to-Cart flow is
    // UNCHANGED and still requires login: cart guest checkout is out of scope this pass.
    // GA4 #465 Tier 2: checkout_initiated
    if (typeof window !== 'undefined' && window.gtag) {
      window.gtag('event', 'checkout_initiated', { event_category: 'engagement', item_id: String(id) });
    }
    // Open checkout directly (no cart endpoint needed)
    setShowCheckoutModal(true);
  };

  // Phase 1: Smart Cart: add to browsing cart
  const handleAddToSmartCart = (item: Item) => {
    if (!user) {
      showToast('Please log in to add items to cart', 'warning');
      router.push(`/login?redirect=${encodeURIComponent(router.asPath)}`);
      return;
    }

    const newCartItem = {
      id: item.id,
      title: item.title,
      price: item.price ? Math.round(item.price * 100) : null, // Convert to cents
      photoUrl: item.photoUrls?.[0],
      saleId: item.sale.id,
    };

    // Check if switching sales
    if (!shopperCart.canAddFromDifferentSale(item.sale.id)) {
      setPendingCartItem(newCartItem);
      setShowSwitchSaleModal(true);
      return;
    }

    shopperCart.addItem(newCartItem);
    showToast('Added to cart', 'success');
  };

  // Phase 1: Smart Cart: confirm sale switch
  const handleConfirmSwitchSale = () => {
    if (pendingCartItem) {
      shopperCart.switchSale(pendingCartItem.saleId);
      shopperCart.addItem(pendingCartItem);
      showToast('Cart cleared and item added', 'success');
    }
    setShowSwitchSaleModal(false);
    setPendingCartItem(null);
  };

  const handleLike = () => {
    if (!user) {
      showToast('Please log in to save items', 'warning');
      router.push(`/login?redirect=${encodeURIComponent(router.asPath)}`);
      return;
    }

    triggerHeartAnimation();
    updateFavoriteMutation.mutate();
  };

  const handleShare = () => {
    if (navigator.share) {
      navigator.share({
        title: item?.title,
        text: `Check out this item: ${item?.title}`,
        url: window.location.href,
      });
    }
  };

  // Build SSR OG head once: rendered in all return paths so FB bot sees it immediately
  const ogHead = ogData ? (
    <ItemOGMeta
      item={{
        id: ogData.id,
        title: ogData.title,
        description: ogData.description,
        price: ogData.price ?? undefined,
        condition: ogData.condition ?? undefined,
        photos: ogData.photoUrl ? [{ url: ogData.photoUrl }] : [],
      }}
      saleName={ogData.saleName}
      saleId={ogData.saleId}
      canonicalUrl={`https://finda.sale/items/${ogData.id}`}
      organizer={ogData.organizer}
      contentsText={ogData.contentsText}
    />
  ) : null;

  // Server-side and pre-mount: render only OG meta + skeleton so FB/Twitter bots
  // get the correct OG tags without any browser-specific code running server-side.
  // An item that opens early for a member is "not found" to a visitor. While a lapsed sign-in is being renewed that is no
  // answer yet: the page asks again once the member is back (lookAgainAsMember).
  if (!mounted || isItemLoading || (sessionLoading && !item)) {
    return (
      <>
        {ogHead}
      {/* S1071: /items/[id] is unconditionally noindex: 44 of 226 GSC crawled-rejected
          URLs were item leaf pages; board approved removing the class from the index.
          Sitemap already excludes items. Pages stay fully functional for users. */}
      <Head>
        <meta name="robots" content="noindex" />
      </Head>
        <div className="p-6">
          <Skeleton className="h-96 mb-6" />
          <Skeleton className="h-12 mb-4" />
          <Skeleton className="h-8 w-1/3" />
        </div>
      </>
    );
  }

  if (itemError || !item) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-warm-50 dark:bg-gray-900">
        <div className="text-center px-4 max-w-md">
          <div className="text-5xl mb-4">🔍</div>
          <h1 className="text-2xl font-bold text-warm-900 dark:text-gray-100 mb-2">Item not found</h1>
          <p className="text-warm-500 dark:text-gray-400 mb-6">This item may have sold or the link may have changed.</p>
          <Link href="/" className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-6 rounded-lg transition-colors">Find More Treasures</Link>
        </div>
      </div>
    );
  }

  const isAuction = !!item.auctionStartPrice || item.listingType === 'AUCTION';
  const isReverseAuction = item.reverseAuction === true;
  const isSold = item.status === 'SOLD';
  const canEnlarge = !isSold && item.photoUrls.length > 0;

  // ADR-087 P2 (D5): Multi-unit stock: units remaining for the public storefront.
  // Single-unit items (stockTotal null/1) show nothing new: the 99% case, no regression.
  const stockTotalUnits = item.stockTotal ?? 1;
  const unitsRemaining = stockTotalUnits - (item.stockSold ?? 0);
  // A bulk lot's stock is a count of cards, which the bulk lot card words itself.
  const showUnitsAvailable = stockTotalUnits > 1 && !bulkLotInfo && !isAuction && !isReverseAuction && !isSold && unitsRemaining > 0;
  const lotText = lotPieceText(item.lotPieceCount, { sold: isSold, stockTotal: item.stockTotal });
  const kitView = kitContentsView(item.kitContents, { sold: isSold });

  // A reverse auction's daily drops are already in item.price (reverseAuctionJob lowers it each day), and that is what
  // checkout charges. The drop and the floor come from the API in cents.
  const currentPrice = isAuction
    ? item.currentBid ?? 0
    : (item.price ?? 0);

  // The buyer premium percentage every disclosure on this page renders (price panel, inline
  // bid form, BidModal). It is the PLATFORM rate from lib/platformFees — the same constant the
  // backend charge path uses, so the page cannot quote a number the card is not run for. Zero
  // when the organizer covers the premium (#402): the bidder then pays their bid and no more.
  const itemPremiumPct = item.sale?.coversFee === true ? 0 : AUCTION_BUYER_PREMIUM_PCT;

  const isUserLiked = user && favoriteStatus?.isFavorited === true;

  return (
    <>
      {ogHead ? (
        // SSR version: full OG image with watermark policy applied
        <ItemOGMeta
          item={{ ...item, photos: item.photoUrls.map(url => ({ url })) }}
          saleName={item.sale?.title || 'FindA.Sale'}
          saleId={item.sale?.id || ''}
          organizer={ogData?.organizer}
          canonicalUrl={`https://finda.sale/items/${item.id}`}
          contentsText={contentsPreviewText(item.lotPieceCount, item.kitContents)}
        />
      ) : (
        // CSR fallback: used only when getStaticProps didn't return ogData
        <ItemOGMeta
          item={{ ...item, photos: item.photoUrls.map(url => ({ url })) }}
          saleName={item.sale?.title || 'FindA.Sale'}
          saleId={item.sale?.id || ''}
          canonicalUrl={`https://finda.sale/items/${item.id}`}
          contentsText={contentsPreviewText(item.lotPieceCount, item.kitContents)}
        />
      )}

      {/* S1071: /items/[id] is unconditionally noindex: 44 of 226 GSC crawled-rejected
          URLs were item leaf pages; board approved removing the class from the index.
          Sitemap already excludes items. Pages stay fully functional for users. */}
      <Head>
        <meta name="robots" content="noindex" />
      </Head>

      {/* Product schema.org + Offer JSON-LD */}
      {item && (
        <Head>
          <script type="application/ld+json" dangerouslySetInnerHTML={{
            __html: jsonLdSafe((() => {
              const schema: any = {
                '@context': 'https://schema.org',
                '@type': 'Product',
                'name': item.title,
              };

              // Add optional fields only if data exists
              const contentsText = contentsSchemaText(item.lotPieceCount, item.kitContents, item.stockTotal);
              const fullDescription = [item.description, contentsText].filter(Boolean).join('\n\n');
              if (fullDescription) schema.description = fullDescription;

              // Image(s): include all available photos for rich snippets
              if (item.photoUrls && item.photoUrls.length > 0) {
                schema.image = item.photoUrls.length === 1
                  ? item.photoUrls[0]
                  : item.photoUrls;
              }

              // Build offers object
              const offer: any = {
                '@type': 'Offer',
                'priceCurrency': 'USD',
                'availability': item.status === 'AVAILABLE'
                  ? 'https://schema.org/InStock'
                  : item.status === 'SOLD'
                  ? 'https://schema.org/SoldOut'
                  : 'https://schema.org/OutOfStock',
                'url': `https://finda.sale/items/${item.id}`,
              };

              // Include price if available (auctions show current bid, fixed-price shows price)
              if (item.price !== null && item.price !== undefined && item.price > 0) {
                offer.price = item.price.toString();
              } else if (item.currentBid !== null && item.currentBid !== undefined && item.currentBid > 0) {
                offer.price = item.currentBid.toString();
              }

              // Add seller if organizer info exists
              if (item.sale?.organizer?.businessName || item.sale?.organizer?.name) {
                offer.seller = {
                  '@type': 'Organization',
                  'name': item.sale.organizer.businessName || item.sale.organizer.name,
                };
              }

              schema.offers = offer;

              // Add condition if available (NEW, LIKE_NEW, GOOD, FAIR, POOR)
              if (item.condition) {
                schema.condition = `https://schema.org/${mapConditionToSchema(item.condition)}`;
              }

              return schema;
            })())
          }} />
        </Head>
      )}

      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 pb-20">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          <Link href={`/sales/${item.sale.id}`} className="text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300 mb-4 inline-block">
            ← Back to {item.sale.title}
          </Link>

          {/* Renders only for visits that arrived via a QR code (utm_source starting with "qr") */}
          <ItemQrScanPrompt itemId={item.id} />

          {/* Daily Treasure Hunt claim: renders only when this item is today's treasure (server-validated) */}
          <TreasureHuntClaim itemId={item.id} />

          <div className="grid grid-cols-1 md:grid-cols-2 gap-8 bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6">
            {/* Photo Section */}
            <div className="flex flex-col gap-4 min-w-0">
              {/* Main Photo */}
              <div
                onClick={canEnlarge ? () => setIsLightboxOpen(true) : undefined}
                className={`relative w-full bg-gray-200 dark:bg-gray-700 rounded-lg overflow-hidden transition ${canEnlarge ? 'cursor-pointer group' : 'cursor-default'}`}
              >
                <PhotoOrPlaceholder
                  src={getItemImageUrl(getOptimizedUrl(item.photoUrls[selectedPhotoIndex]))}
                  alt={item.title}
                  className="w-full h-96 object-contain group-hover:opacity-90 transition"
                  placeholderClassName="w-full h-64 md:h-96"
                />
                {isSold && (
                  <div className="absolute inset-0 bg-black bg-opacity-50 flex items-center justify-center">
                    <span className="text-white text-2xl font-bold">SOLD</span>
                  </div>
                )}
                {item.isLiveDrop && item.liveDropAt && <CountdownTimer targetDate={item.liveDropAt} />}
              </div>

              {/* Photo Thumbnails */}
              <div className="flex gap-2 overflow-x-auto">
                {item.photoUrls.map((url, index) => (
                  <img
                    key={index}
                    src={getItemImageUrl(getThumbnailUrl(url)) ?? undefined}
                    alt={`Photo ${index + 1}`}
                    onClick={isSold ? undefined : () => setSelectedPhotoIndex(index)}
                    className={`w-16 h-16 object-cover rounded border-2 transition ${isSold ? 'cursor-default' : 'cursor-pointer'} ${
                      selectedPhotoIndex === index ? 'border-blue-600' : 'border-gray-300 dark:border-gray-600'
                    }`}
                  />
                ))}
              </div>
            </div>

            {/* Item Details */}
            <div className="flex flex-col gap-6 min-w-0">
              {/* Header */}
              <div>
                <div className="flex items-center gap-3 mb-2">
                  {/* Check reverseAuction boolean field (canonical field from API) */}
                  {isReverseAuction && <ReverseAuctionBadge item={item} />}
                  <div className="flex items-center gap-3">
                    <h1 className="text-3xl font-bold text-gray-900 dark:text-gray-100">{item.title}</h1>
                    {/* Feature #363: Auction Lot Number */}
                    {item.lotNumber && (
                      <span className="text-lg font-semibold text-amber-600 dark:text-amber-400">
                        Lot #{item.lotNumber}
                      </span>
                    )}
                  </div>
                </div>
                <div className="text-sm text-gray-500 dark:text-gray-400 mb-2">
                  <span>{item.cartCount} in cart</span> • <span>{item.views} views</span> •
                  Sale by {item.sale.organizer?.businessName ?? item.sale.organizer?.name ?? 'Organizer'}
                </div>
              </div>

              {/* B2: AI Tagging Disclosure */}
              {item.isAiTagged && (
                <p className="text-xs text-warm-500 mt-1">
                  ✨ Some of this item&apos;s details were auto-suggested. Check with the seller if you have questions.
                </p>
              )}

              {/* Price Section */}
              <div className="border-t border-b border-gray-200 dark:border-gray-700 py-4">
                <div className="text-sm text-gray-500 dark:text-gray-400 mb-1">
                  {isAuction ? 'Current Bid' : isReverseAuction ? 'Current Price' : 'Price'}
                </div>
                <div className="flex items-center gap-2 mb-2">
                  {/* 2026-10-29: only a live markdown shows was/now (a manual price or a "Keep out of automatic markdowns" save clears it) */}
                  {item.markdownApplied !== false && item.priceBeforeMarkdown && item.priceBeforeMarkdown > currentPrice ? (
                    <>
                      <span className="text-2xl line-through text-gray-400 dark:text-gray-400">
                        ${item.priceBeforeMarkdown.toFixed(2)}
                      </span>
                      <span className="text-4xl font-bold text-green-600 dark:text-green-400">
                        ${currentPrice.toFixed(2)}
                      </span>
                      <span className="text-xs font-semibold text-green-600 dark:text-green-400">Sale</span>
                    </>
                  ) : (
                    <div className="text-4xl font-bold text-gray-900 dark:text-gray-100">
                      ${currentPrice.toFixed(2)}
                    </div>
                  )}
                </div>
                {/* ADR-087 P2 (D5): Units-available indicator for genuine multi-unit stock. */}
                {showUnitsAvailable && (
                  <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-green-700 dark:text-green-400 mb-2">
                    <span className="w-2 h-2 rounded-full bg-green-500 dark:bg-green-400" />
                    {unitsRemaining === 1 ? 'Only 1 left' : `${unitsRemaining} available`}
                  </div>
                )}
                {/* Hidden entirely when the premium is zero (Sale.coversFee) — quoting
                    "+ $0.00 buyer premium" is noise. */}
                {isAuction && itemPremiumPct > 0 && (
                  <div className="text-xs text-gray-500 dark:text-gray-400 mb-2">
                    <div>
                      + ${buyerPremiumOn(currentPrice).toFixed(2)} buyer premium (
                      {AUCTION_BUYER_PREMIUM_LABEL})
                    </div>
                    <div className="text-sm font-semibold text-gray-900 dark:text-gray-100 mt-1">
                      ${buyerTotalWithPremium(currentPrice).toFixed(2)} total
                    </div>
                  </div>
                )}
                {isAuction && item.auctionStartPrice && (
                  <div className="text-sm text-gray-600 dark:text-gray-400">
                    Starting Price: ${item.auctionStartPrice.toFixed(2)}
                  </div>
                )}
                {/* Reserve status display (Phase 1 P0 fix: ADR-013) */}
                {isAuction && item.auctionReservePrice && item.auctionReservePrice > 0 && (
                  <div className={`text-sm font-medium ${
                    (item.currentBid ?? 0) >= item.auctionReservePrice
                      ? 'text-green-600 dark:text-green-400'
                      : 'text-amber-600 dark:text-amber-400'
                  }`}>
                    {(item.currentBid ?? 0) >= item.auctionReservePrice
                      ? '✓ Reserve met'
                      : `Reserve: $${item.auctionReservePrice.toFixed(2)} (not met)`
                    }
                  </div>
                )}
                {/* ADR-013 Phase 2: Auction status badge */}
                {isAuction && item.auctionStatus && (
                  <div className="flex gap-2">
                    {item.auctionStatus === 'ACTIVE' && (
                      <span className="px-2 py-0.5 bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400 text-xs font-bold rounded">
                        Active
                      </span>
                    )}
                    {item.auctionStatus === 'ENDING_SOON' && (
                      <span className="px-2 py-0.5 bg-orange-100 dark:bg-orange-900/30 text-orange-700 dark:text-orange-400 text-xs font-bold rounded animate-pulse">
                        Ending Soon
                      </span>
                    )}
                    {item.auctionStatus === 'ENDED' && (
                      <span className="px-2 py-0.5 bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-400 text-xs font-bold rounded">
                        Ended
                      </span>
                    )}
                  </div>
                )}
                {/* P2 #6: Reverse auction: floor and daily drop display */}
                {isReverseAuction && (item.reverseFloorPrice ?? 0) > 0 && (
                  <div className="text-sm text-gray-600 dark:text-gray-400 space-y-0.5">
                    <div>Floor Price: ${((item.reverseFloorPrice ?? 0) / 100).toFixed(2)}</div>
                    {(item.reverseDailyDrop ?? 0) > 0 && (
                      <div>Drops ${((item.reverseDailyDrop ?? 0) / 100).toFixed(2)}/day</div>
                    )}
                  </div>
                )}
                {/* D-XP-003: Organizer discount badge */}
                {Number(item.organizerDiscountAmount) > 0 && (
                  <div className="mt-3 pt-3 border-t border-gray-200 dark:border-gray-700">
                    <div className="inline-block px-3 py-1.5 bg-teal-100 dark:bg-teal-900/30 text-teal-700 dark:text-teal-400 text-sm font-semibold rounded-full">
                      Organizer Special: ${Number(item.organizerDiscountAmount).toFixed(2)} off. Spend {item.organizerDiscountXp} XP
                    </div>
                    {user && user.guildXp && user.guildXp >= (item.organizerDiscountXp ?? 0) && (
                      <div className="mt-2 text-xs font-semibold text-green-600 dark:text-green-400">
                        ✓ You have enough XP!
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Feature #54: Social Proof Messaging */}
              <SocialProofMessage itemId={item.id} className="mb-2" />

              {/* Condition & Category */}
              <div className="grid grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="text-gray-500 dark:text-gray-400">Condition: </span>
                  <span className="font-semibold text-gray-900 dark:text-gray-100">{shopperConditionText(item.condition, item.conditionGrade) || item.condition}</span>
                </div>
                <div>
                  <span className="text-gray-500 dark:text-gray-400">Category: </span>
                  <span className="font-semibold text-gray-900 dark:text-gray-100">{formatCategoryLabel(item.category) || 'N/A'}</span>
                </div>
              </div>

              {/* Feature #57: Rarity Badge */}
              {shownRarity(item) && (
                <div>
                  <RarityBadge rarity={shownRarity(item)} size="md" />
                </div>
              )}

              {/* Description: whitespace-pre-wrap so the "— Item details —" sentinel
                  from server-side voice+auto merge renders as a section break (2026-05-12). */}
              <div className="text-gray-700 dark:text-gray-300 text-sm leading-relaxed">
                <p className="whitespace-pre-wrap">{item.description}</p>
              </div>

              {lotText && (
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100" data-testid="lot-piece-count">
                  {lotText}
                </p>
              )}

              {kitView && (
                <section
                  className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40 p-4"
                  data-testid="kit-contents"
                >
                  <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">{kitView.heading}</h2>
                  <p className="text-xs text-gray-600 dark:text-gray-400 mb-2">{kitView.summary}</p>
                  <ul className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
                    {kitView.lines.map((line, index) => (
                      <li key={index} className="break-words">
                        {line}
                      </li>
                    ))}
                    {kitView.otherLine && <li className="text-gray-600 dark:text-gray-400">{kitView.otherLine}</li>}
                  </ul>
                </section>
              )}

              {/* Tags */}
              {item.tags && item.tags.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {item.tags.map((tag, index) => (
                    <span
                      key={index}
                      className="bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 px-3 py-1 rounded-full text-xs"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex gap-3">
                {!isSold && (
                <button
                  onClick={handleLike}
                  disabled={updateFavoriteMutation.isPending}
                  title={!user ? 'Sign in to save items' : ''}
                  className={`flex-1 py-2 px-4 rounded-lg font-semibold transition ${
                    isUserLiked
                      ? 'bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/30 dark:text-red-300'
                      : user
                      ? 'bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-300 dark:hover:bg-gray-600'
                      : 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 cursor-not-allowed'
                  } disabled:opacity-50`}
                >
                  {isUserLiked ? '❤️ Saved' : user ? '🧡 Save' : '🧡 Sign in to save'}
                </button>
                )}
                <ItemShareButton
                  itemId={item.id}
                  itemTitle={item.title}
                  itemPrice={currentPrice}
                  userId={user?.id}
                />
                {user?.roles?.includes('ORGANIZER') && (
                  <button
                    onClick={() => setShowQrModal(true)}
                    title="Generate QR code for this item"
                    className="flex items-center justify-center px-4 py-2 bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 rounded-lg hover:bg-blue-200 dark:hover:bg-blue-900/50 transition"
                  >
                    📱 QR
                  </button>
                )}
                {/* Hold-to-Pay: Organizer "Mark Sold" button: only for the sale owner, not any organizer */}
                {user?.roles?.includes('ORGANIZER') && user?.id === item.sale.organizer?.userId && item.status === 'RESERVED' && item.reservationId && (
                  <button
                    onClick={() => setShowHoldToPayModal(true)}
                    title="Mark as sold and send payment request to shopper"
                    className="flex items-center justify-center px-4 py-2 bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300 rounded-lg hover:bg-green-200 dark:hover:bg-green-900/50 transition font-semibold"
                  >
                    ✓ Mark Sold
                  </button>
                )}
                {user && (
                  <button
                    onClick={() => setScoutRevealModalOpen(true)}
                    disabled={scoutRevealMutation.isPending}
                    title="Spend 5 XP to reveal who was interested first"
                    className="flex items-center justify-center px-4 py-2 bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 rounded-lg hover:bg-purple-200 dark:hover:bg-purple-900/50 transition font-semibold disabled:opacity-50"
                  >
                    🔍 Scout (5 XP)
                  </button>
                )}
              </div>

              {/* Hold-to-Pay: Show payment status card if item is INVOICE_ISSUED */}
              {item.status === 'INVOICE_ISSUED' && user?.id === item.reservedBy && (
                <HoldInvoiceStatusCard
                  itemId={item.id}
                  itemPrice={item.price}
                  bundledTotal={item.invoiceTotalAmount ?? null}
                  bundledItemCount={item.invoiceItemCount ?? 1}
                  checkoutUrl={item.invoiceCheckoutUrl || ''}
                  expiresAt={item.invoiceExpiresAt || ''}
                  organizerName={item.sale.organizer?.businessName ?? item.sale.organizer?.name ?? 'Organizer'}
                />
              )}

              {/* Sold State Banner */}
              {isSold && (
                <SoldItemBanner
                  saleId={item.sale.id}
                  saleTitle={item.sale.title}
                  saleEndDate={item.sale.endDate ?? null}
                  soldAt={item.soldAt ?? null}
                  saleCity={item.sale.city ?? null}
                />
              )}

              {/* Bid/Cart Section */}
              {!isSold && !purchaseStatus?.hasPurchased && (
                <div className="border-t border-gray-200 dark:border-gray-700 pt-4">
                  {isAuction ? (
                    (() => {
                      const auctionEnded = item.auctionClosed ||
                        item.auctionStatus === 'ENDED' ||
                        (!!item.auctionEndTime && mounted && new Date(item.auctionEndTime) <= new Date());
                      return auctionEnded ? (
                        <div className="space-y-3">
                          <div className="flex items-center gap-2 px-4 py-3 bg-gray-100 dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-lg">
                            <span className="px-2 py-0.5 bg-gray-200 dark:bg-gray-600 text-gray-600 dark:text-gray-400 text-xs font-bold rounded">
                              Auction Closed
                            </span>
                            <span className="text-sm text-gray-600 dark:text-gray-400">
                              This auction has ended. No further bids are accepted.
                            </span>
                          </div>
                          <button
                            onClick={() => setShowBidHistory(!showBidHistory)}
                            className="w-full text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 py-2 px-4 text-sm font-semibold"
                          >
                            {showBidHistory ? 'Hide' : 'View'} Bid History
                          </button>
                        </div>
                      ) : (
                        <div className="space-y-3">
                          {!user && (
                            <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-3 text-blue-700 dark:text-blue-300 text-sm">
                              Sign in to place a bid on this item.
                            </div>
                          )}
                          <input
                            type="number"
                            placeholder="Enter bid amount"
                            value={bidAmount || ''}
                            onChange={(e) => {
                              setBidAmount(e.target.value ? parseFloat(e.target.value) : null);
                              setBidError('');
                            }}
                            disabled={!user}
                            className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600 dark:bg-gray-700 dark:text-gray-100 disabled:bg-gray-100 dark:disabled:bg-gray-800 disabled:text-gray-500 dark:disabled:text-gray-500"
                          />
                          {bidError && <p className="text-red-600 text-sm">{bidError}</p>}
                          {/* Buyer's premium disclosed in the bid flow itself, before the bid is
                              placed. The rate is the platform constant from lib/platformFees —
                              the same one the backend charge path uses — or 0 when the organizer
                              covers it. */}
                          <p className="text-xs text-gray-600 dark:text-gray-400">
                            {itemPremiumPct === 0 ? (
                              <>
                                No buyer&apos;s premium on this sale.
                                {bidAmount && bidAmount > 0
                                  ? ` Win at $${bidAmount.toFixed(2)} and that is exactly what you pay.`
                                  : ' You pay exactly what you bid.'}
                              </>
                            ) : (
                              <>
                                Winning bids carry a {AUCTION_BUYER_PREMIUM_LABEL} buyer&apos;s premium.
                                {bidAmount && bidAmount > 0
                                  ? ` Win at $${bidAmount.toFixed(2)} and you'll pay $${buyerPremiumOn(bidAmount).toFixed(2)} premium, $${buyerTotalWithPremium(bidAmount).toFixed(2)} total.`
                                  : ' It is added to your bid at checkout.'}
                              </>
                            )}
                          </p>
                          <button
                            onClick={handlePlaceBid}
                            disabled={isSubmittingBid || placeBidMutation.isPending}
                            title={!user ? 'Sign in to place a bid' : ''}
                            className={`w-full py-2 px-4 rounded-lg font-semibold transition ${
                              user
                                ? 'bg-blue-600 text-white hover:bg-blue-700'
                                : 'bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 border border-blue-300 dark:border-blue-700 cursor-not-allowed'
                            } disabled:opacity-50 disabled:cursor-not-allowed`}
                          >
                            {user ? (
                              isSubmittingBid || placeBidMutation.isPending ? 'Placing Bid...' : 'Place Bid'
                            ) : (
                              'Sign in to bid'
                            )}
                          </button>
                          <button
                            onClick={() => setShowBidHistory(!showBidHistory)}
                            className="w-full text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 py-2 px-4 text-sm font-semibold"
                          >
                            {showBidHistory ? 'Hide' : 'View'} Bid History
                          </button>
                        </div>
                      );
                    })()
                  ) : item.status === 'RESERVED' ? (
                    // reservationId is returned ONLY to the sale's owner (or an admin), so it
                    // is the reliable signal that the person reading this is the organizer and
                    // not the shopper. The hold belongs to the shopper either way -- organizers
                    // were being shown "Your hold expires in..." about someone else's hold.
                    (() => {
                      const viewingAsOrganizer = !!item.reservationId;
                      const holderName = item.reservedByName || null;
                      return (
                        <div className="p-3 bg-amber-50 dark:bg-gray-800 border border-amber-200 dark:border-amber-700 rounded-lg text-center">
                          <p className="text-amber-800 dark:text-amber-300 font-semibold text-sm">
                            {viewingAsOrganizer
                              ? holderName
                                ? `🔒 On hold for ${holderName}`
                                : '🔒 On hold for a shopper'
                              : '🔒 This item is currently on hold'}
                          </p>
                          <div className="mt-2 flex justify-center">
                            <HoldTimer
                              itemId={item.id}
                              audience={viewingAsOrganizer ? 'organizer' : 'shopper'}
                              holderName={viewingAsOrganizer ? holderName : undefined}
                            />
                          </div>
                        </div>
                      );
                    })()
                  ) : bulkLotInfo ? (
                    <BulkLotCard lot={bulkLotInfo} priceListSaleId={item.sale?.id ?? null} headingLevel="h3" onBuyPack={() => setShowBulkPackModal(true)} />
                  ) : (
                    <div className="space-y-2">
                      <button
                        onClick={handleBuyNow}
                        className="w-full py-2 px-4 rounded-lg font-semibold transition bg-green-700 text-white hover:bg-green-800 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        Buy It Now
                      </button>

                      {/* Phase 1: Smart Cart: Add to cart button */}
                      {item.status === 'AVAILABLE' && (
                        <button
                          onClick={() => handleAddToSmartCart(item)}
                          title={!user ? 'Sign in to add to cart' : ''}
                          className={`w-full py-2 px-4 rounded-lg font-semibold transition ${
                            shopperCart.items.some((i) => i.id === item.id)
                              ? 'bg-amber-200 text-amber-900 hover:bg-amber-300 dark:bg-amber-900 dark:text-amber-200 dark:hover:bg-amber-800'
                              : user
                                ? 'bg-amber-600 text-white hover:bg-amber-700'
                                : 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400 border border-amber-300 dark:border-amber-700 cursor-not-allowed'
                          } disabled:opacity-50 disabled:cursor-not-allowed`}
                        >
                          {shopperCart.items.some((i) => i.id === item.id) ? '✓ In Cart' : '+ Cart'}
                        </button>
                      )}

                      {/* Auction Item: Place Bid Button */}
                      {isAuction && item.status === 'AVAILABLE' && item.auctionEndTime && mounted && new Date(item.auctionEndTime) > new Date() && !item.auctionClosed && (
                        <button
                          onClick={() => {
                            if (!user) {
                              router.push(`/login?redirect=${encodeURIComponent(router.asPath)}`);
                              return;
                            }
                            setBidModalOpen(true);
                          }}
                          title={!user ? 'Sign in to place a bid' : ''}
                          className={`w-full py-2 px-4 rounded-lg font-semibold transition ${
                            user
                              ? 'bg-blue-600 text-white hover:bg-blue-700'
                              : 'bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 border border-blue-300 dark:border-blue-700 cursor-not-allowed'
                          } disabled:opacity-50 disabled:cursor-not-allowed`}
                        >
                          {user ? '🏷️ Place a Bid' : 'Sign in to bid'}
                        </button>
                      )}

                      {/* Feature #121: Hold Button: AVAILABLE items only */}
                      {item.status === 'AVAILABLE' && (
                        <HoldButton
                          item={{ id: item.id, title: item.title, sale: item.sale ? { id: item.sale.id, title: item.sale.title } : undefined }}
                          onHoldPlaced={() => queryClient.invalidateQueries({ queryKey: ['item', item.id] })}
                          variant="default"
                          className="bg-blue-500 hover:bg-blue-600"
                        />
                      )}

                      {/* ADR-097: Message about this item: item-scoped variant, distinct from
                          the sale-level "Message Organizer" button on sales/[id].tsx */}
                      {item.organizerId && (
                        <button
                          onClick={() => {
                            if (!user) {
                              router.push(`/login?redirect=${encodeURIComponent(router.asPath)}`);
                              return;
                            }
                            setItemMessageModalOpen(true);
                          }}
                          title={!user ? 'Sign in to message the organizer' : ''}
                          className="w-full py-2 px-4 rounded-lg font-semibold transition bg-white dark:bg-gray-800 text-blue-600 dark:text-blue-400 border border-blue-300 dark:border-blue-700 hover:bg-blue-50 dark:hover:bg-blue-900/20"
                        >
                          💬 Message about this item
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Purchased State */}
              {purchaseStatus?.hasPurchased && (
                <div className="border-t border-gray-200 dark:border-gray-700 pt-4 bg-green-50 dark:bg-green-900/20 rounded-lg p-4">
                  <p className="text-green-700 dark:text-green-300 font-semibold text-center">✓ You own this item</p>
                  {purchaseStatus?.purchasedAt && mounted && (
                    <p className="text-sm text-green-600 dark:text-green-400 text-center">
                      Purchased on {new Date(purchaseStatus.purchasedAt).toLocaleDateString()}
                    </p>
                  )}
                </div>
              )}

              {/* Auction End Time */}
              {isAuction && !isSold && item.auctionEndTime && (
                <div className="text-sm text-gray-600 dark:text-gray-400 border-t border-gray-200 dark:border-gray-700 pt-4">
                  <span>Auction ends:</span>
                  <p className="font-semibold text-gray-900 dark:text-gray-100">
                    {formatDistanceToNow(parseISO(item.auctionEndTime), {
                      addSuffix: true,
                    })}
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* ADR-013 Phase 2: Bid History with anonymization */}
          {showBidHistory && bids.length > 0 && (
            <div className="mt-8 bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6">
              <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-4">Bid History</h2>
              <BidHistory bids={bids.map(bid => ({
                id: bid.id,
                bidAmount: bid.bidAmount || 0,
                bidderLabel: bid.bidderLabel || bid.bidder?.name || 'Unknown',
                status: bid.status || 'ACTIVE',
                timestamp: bid.timestamp
              }))} />
            </div>
          )}

          {/* Buying Pool: BuyingPoolCard has internal shouldShow gate (price > $100, status AVAILABLE) */}
          <BuyingPoolCard
            itemId={item.id}
            itemPrice={item.price}
            itemStatus={item.status}
            userId={user?.id}
          />

          {/* Similar Items: shown when item is sold */}
          {isSold && (
            <SimilarItemsGrid
              currentItemId={item.id}
              currentSaleId={item.sale.id}
              category={item.category ?? null}
            />
          )}

          {/* eBay comparable listings: shown for all items via EPN affiliate links */}
          <EbayCompTiles itemId={item.id} />
        </div>
      </div>

      {/* Modals */}
      {showBulkPackModal && item && bulkLotInfo && (
        <BulkPackCheckoutModal
          itemId={item.id}
          itemTitle={item.title}
          lot={bulkLotInfo}
          organizerSquareLocationId={item.sale.organizer?.squareLocationId}
          onClose={() => setShowBulkPackModal(false)}
          onPaid={() => { queryClient.invalidateQueries({ queryKey: ['bulk-lot-public', id] }); }}
        />
      )}

      {showCheckoutModal && item && (
        <CheckoutModal
          itemId={item.id}
          itemTitle={item.title}
          rawItemPrice={item.price}
          listingType={item.listingType}
          organizerName={item.sale.organizer?.businessName ?? item.sale.organizer?.name}
          saleId={item.sale.id}
          shippingAvailable={item.shippingAvailable}
          shippingPrice={item.shippingPrice}
          organizerSquareOnboarded={item.sale.organizer?.squareOnboarded}
          organizerSquareMerchantId={item.sale.organizer?.squareMerchantId}
          organizerSquareLocationId={item.sale.organizer?.squareLocationId}
          onClose={() => setShowCheckoutModal(false)}
          onSuccess={() => {
            setShowCheckoutModal(false);
            // Redirect to confirmation page: will query most recent purchase
            router.push('/shopper/checkout-success');
          }}
        />
      )}

      <QrCodeModal
        itemId={item.id}
        itemTitle={item.title}
        isOpen={showQrModal}
        onClose={() => setShowQrModal(false)}
      />

      {/* Hold-to-Pay Modal: Organizer sends invoice.
          Gated on reservationId, which the API returns only to the sale's owner/admin —
          so this modal cannot mount for a shopper or an anonymous visitor. */}
      {item.status === 'RESERVED' && item.reservationId && item.reservedBy && (
        <HoldToPayModal
          // The endpoint behind this modal is POST /reservations/:id/mark-sold and keys
          // on the RESERVATION id. This passed item.id before, which could only 404.
          itemId={item.reservationId}
          itemTitle={item.title}
          itemPrice={item.price}
          itemPhoto={item.photoUrls[0]}
          shopperId={item.reservedBy}
          shopperName={item.reservedByName || 'Shopper'}
          shopperEmail={item.reservedByEmail || ''}
          organizerTier={(user?.organizerTier || 'SIMPLE') as 'SIMPLE' | 'PRO' | 'TEAMS'}
          expiresAt={item.invoiceExpiresAt || ''}
          isOpen={showHoldToPayModal}
          onClose={() => setShowHoldToPayModal(false)}
          onSuccess={() => refetchItem()}
          isAuction={isAuction}
        />
      )}

      {isLightboxOpen && (
        <PhotoLightbox
          photos={item.photoUrls}
          initialIndex={currentLightboxIndex}
          onClose={() => setIsLightboxOpen(false)}
        />
      )}

      {/* Bid Modal: Place Auction Bid */}
      {bidModalOpen && item && (
        <BidModal
          item={{
            id: item.id,
            title: item.title,
            currentBid: item.currentBid || null,
            auctionStartPrice: item.auctionStartPrice || null,
            bidIncrement: item.bidIncrement || null,
            auctionClosed: item.auctionClosed,
            saleCoversFee: item.sale?.coversFee === true,
          }}
          onClose={() => setBidModalOpen(false)}
          onBidPlaced={() => {
            setBidModalOpen(false);
            refetchItem();
          }}
        />
      )}

      {/* ADR-097: Message about this item: item-scoped compose modal */}
      {item && item.organizerId && (
        <MessageComposeModal
          open={itemMessageModalOpen}
          onClose={() => setItemMessageModalOpen(false)}
          organizerId={item.organizerId}
          saleId={item.sale?.id}
          itemId={item.id}
          itemTitle={item.title}
        />
      )}

      {/* Phase 1: Smart Cart: floating action button */}
      {item && <ShopperCartFAB onClick={openCart} />}

      {/* Phase 1: Smart Cart: switch sale confirmation modal */}
      {showSwitchSaleModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg max-w-sm p-6">
            <h3 className="text-lg font-bold text-warm-900 dark:text-gray-50 mb-4">
              Switch Sale?
            </h3>
            <p className="text-warm-700 dark:text-gray-300 mb-6">
              Your cart has items from a different sale. Would you like to clear your cart and start with this sale?
            </p>
            <div className="flex gap-3 justify-end">
              <button
                onClick={() => setShowSwitchSaleModal(false)}
                className="px-4 py-2 rounded border border-warm-300 dark:border-gray-600 text-warm-900 dark:text-gray-50 hover:bg-warm-100 dark:hover:bg-gray-700 transition-colors"
              >
                Keep Current Cart
              </button>
              <button
                onClick={handleConfirmSwitchSale}
                className="px-4 py-2 rounded bg-amber-600 hover:bg-amber-700 text-white font-medium transition-colors"
              >
                Start New Cart
              </button>
            </div>
          </div>
        </div>
      )}

      {/* D-XP-006: Scout Reveal Modal */}
      {scoutRevealModalOpen && (
        <div className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg max-w-sm p-6">
            <h3 className="text-lg font-bold text-warm-900 dark:text-gray-50 mb-4">
              Scout Reveal
            </h3>

            {/* Show results after reveal is complete */}
            {scoutRevealResults !== null ? (
              <div>
                <p className="text-warm-700 dark:text-gray-300 mb-4">
                  {scoutRevealResults.length > 0
                    ? `${scoutRevealResults.length} shopper${scoutRevealResults.length !== 1 ? 's' : ''} ${scoutRevealResults.length === 1 ? 'is' : 'are'} interested in this item:`
                    : 'No one else has saved this item yet. You may have the edge!'}
                </p>

                {scoutRevealResults.length > 0 && (
                  <div className="space-y-3 mb-6 max-h-64 overflow-y-auto">
                    {scoutRevealResults.map((user, idx) => (
                      <div key={idx} className="flex items-center gap-3 p-2 rounded bg-warm-50 dark:bg-gray-700">
                        {user.avatarUrl && (
                          <img
                            src={user.avatarUrl}
                            alt={user.displayName}
                            className="w-8 h-8 rounded-full object-cover"
                          />
                        )}
                        <div className="flex-1">
                          <p className="text-sm font-medium text-warm-900 dark:text-gray-50">
                            {user.displayName}
                          </p>
                          <p className="text-xs text-warm-600 dark:text-gray-400">
                            saved {formatDistanceToNow(parseISO(user.savedAt), { addSuffix: true })}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex gap-3 justify-end">
                  <button
                    onClick={() => {
                      setScoutRevealModalOpen(false);
                      setScoutRevealResults(null);
                    }}
                    className="px-4 py-2 rounded bg-warm-100 dark:bg-gray-700 text-warm-900 dark:text-gray-50 hover:bg-warm-200 dark:hover:bg-gray-600 transition-colors"
                  >
                    Close
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <p className="text-warm-700 dark:text-gray-300 mb-6">
                  Spend 5 XP to see who was interested in this item first?
                </p>
                <div className="flex gap-3 justify-end">
                  <button
                    onClick={() => setScoutRevealModalOpen(false)}
                    disabled={scoutRevealMutation.isPending}
                    className="px-4 py-2 rounded border border-warm-300 dark:border-gray-600 text-warm-900 dark:text-gray-50 hover:bg-warm-100 dark:hover:bg-gray-700 transition-colors disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => scoutRevealMutation.mutate()}
                    disabled={scoutRevealMutation.isPending}
                    className="px-4 py-2 rounded bg-purple-600 hover:bg-purple-700 text-white font-medium transition-colors disabled:opacity-50"
                  >
                    {scoutRevealMutation.isPending ? 'Spending...' : 'Spend 5 XP'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div id="heart-container" className="fixed bottom-10 right-10 pointer-events-none" />
    </>
  );
};

export default ItemDetail;

/**
 * Feature #33: Share Card Factory
 * Fetch item data server-side so OG meta tags are present in the initial HTML
 * before client-side React hydration. This is required for Facebook/Twitter bots
 * which do not execute JavaScript when scraping pages.
 */
export async function getStaticPaths(): Promise<GetStaticPathsResult> {
  // Empty paths: no pages pre-built at build time.
  // fallback: 'blocking' means first hit is server-rendered and then CDN-cached.
  return { paths: [], fallback: 'blocking' };
}

export async function getStaticProps(context: GetStaticPropsContext) {
  const { id } = context.params as { id: string };
  // Use INTERNAL_API_URL (server-only) if set; fall back to NEXT_PUBLIC_API_URL.
  // Never falls back to localhost: that hangs and kills the Vercel function timeout.
  const apiUrl =
    process.env.INTERNAL_API_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    null;

  if (!apiUrl) {
    await logIsrWrite('items/[id]', 'missing_api_url');
    return { props: { ogData: null, initialData: null }, revalidate: 86400 };
  }

  try {
    // 3s timeout: fail fast so Vercel function never hangs waiting for localhost
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await serverFetch(`${apiUrl}/items/${id}`, { signal: controller.signal });
    clearTimeout(timeout);

    if (!res.ok) {
      // ADR-2026-09-16: logging only distinguishes 404 (confirmed-absent, cuid IDs
      // never reused) from other non-2xx here -- revalidate window intentionally
      // left unchanged (86400 for both) to keep this dispatch scoped to adding
      // observability, not re-litigating items/[id]'s cost tuning separately.
      await logIsrWrite('items/[id]', res.status === 404 ? 'backend_404' : 'backend_non_2xx');
      // An item still on hold looks exactly like a missing one to a visitor. Only the time this empty copy is kept
      // differs, so that it does not outlive the hold.
      const answer = res.status === 404 ? await res.json().catch(() => null) : null;
      const opensAt = answer?.code === 'ITEM_HELD' ? answer.opensAt : null;
      return { props: { ogData: null, initialData: null }, revalidate: cacheSecondsUntil(opensAt, 86400, 60) };
    }
    const item = await res.json();

    // Safeguard: check that item has required fields for OG data
    if (!item?.id || !item?.title) {
      await logIsrWrite('items/[id]', 'malformed_body');
      return { props: { ogData: null, initialData: null }, revalidate: 86400 };
    }

    const ogData: OGItemData = {
      id: item.id,
      title: item.title || '',
      description: item.description || '',
      price: typeof item.price === 'number' ? item.price : null,
      condition: item.condition || null,
      photoUrl: Array.isArray(item.photoUrls) && item.photoUrls.length > 0
        ? item.photoUrls[0]
        : null,
      saleId: item.sale?.id || '',
      saleName: item.sale?.title || 'FindA.Sale',
      contentsText: contentsPreviewText(item.lotPieceCount, item.kitContents),
      organizer: item.sale?.organizer ? {
        subscriptionTier: item.sale.organizer.subscriptionTier,
        removeWatermarkEnabled: item.sale.organizer.removeWatermarkEnabled,
      } : undefined,
    };

    // JSON-LD: Extract full item data for structured data injection
    const initialData: InitialItemData = {
      id: item.id,
      title: item.title || '',
      description: item.description || '',
      price: typeof item.price === 'number' ? item.price : null,
      priceBeforeMarkdown: typeof item.priceBeforeMarkdown === 'number' ? item.priceBeforeMarkdown : null,
      photoUrls: Array.isArray(item.photoUrls) ? item.photoUrls : [],
      status: item.status || 'AVAILABLE',
    };

    // ISR write cost: item pages regenerate on the same cadence as sales pages across
    // an even larger path count (multiple items per sale). Sale pages were widened
    // 24h -> 7d/30d (isEnded split) 2026-07-29 (~70% of site ISR writes at the time);
    // items were missed in that pass and stayed at 24h. Same safety justification
    // applies: live data (price/bids/status) is 100% client-polled post-hydration
    // (see useQuery calls above) -- this ISR HTML only backs OG tags/JSON-LD for
    // crawlers and a brief pre-hydration flash. Widened 2026-08-04, Patrick-approved,
    // via findasale-dev cost-optimization batch (Vercel ISR Writes 345% of cap).
    const isEnded = item.sale?.status === 'ENDED';
    await logIsrWrite('items/[id]', isEnded ? 'success_ended' : 'success_active');
    // JSON round trip drops undefined keys (organizer tier fields are absent from the item API). Production already
    // drops them when it serializes; next dev refuses undefined, which made every item page 500 locally.
    return { props: { ogData: JSON.parse(JSON.stringify(ogData)), initialData }, revalidate: isEnded ? 2592000 : 604800 };
  } catch (error) {
    // Fail open: page still works, OG tags fall back to CSR version
    console.error('[items/[id] getStaticProps error]', error);
    await logIsrWrite('items/[id]', 'catch_network_error');
    return { props: { ogData: null, initialData: null }, revalidate: 86400 };
  }
}
