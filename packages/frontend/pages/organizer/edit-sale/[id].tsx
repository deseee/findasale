/**
 * Edit Sale Page
 *
 * Allows organizers to update:
 * - Sale title, description
 * - Dates and location
 * - Photos
 * - Status (active, draft, ended)
 */

import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/router';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../../lib/api';
import { useAuth } from '../../../components/AuthContext';
import { pinFor, sameAddress, settleAddress, type AddressParts, type Pin, type PlacedAddress } from '../../../lib/typedAddress';
import { OLD_PIN_KEPT, saveSale } from '../../../lib/saveSale';
import { useToast } from '../../../components/ToastContext';
import { useFeedbackSurvey } from '../../../hooks/useFeedbackSurvey';
import { useOrganizerTier } from '../../../hooks/useOrganizerTier';
import Head from 'next/head';
import Link from 'next/link';
import PickupSlotManager from '../../../components/PickupSlotManager';
import EntrancePinPicker from '../../../components/EntrancePinPicker'; // Feature 35: Front Door Locator
import Skeleton from '../../../components/Skeleton';
import PublishCelebration from '../../../components/PublishCelebration';
import AlaCartePublishModal from '../../../components/AlaCartePublishModal'; // #132: À La Carte
import TreasureHuntQRManager from '../../../components/TreasureHuntQRManager'; // Feature #85
import SaleCoverPhotoManager from '../../../components/SaleCoverPhotoManager';
import LocationSelector from '../../../components/LocationSelector';
import ConfirmDialog from '../../../components/ConfirmDialog';
import { nextPlanUp } from '../../../lib/salesLimit';
import { deleteSaleQuestion, peopleInLine } from '../../../lib/deleteSaleQuestion';
import { useGuardedPublish } from '../../../hooks/useGuardedPublish'; // shows PublishWithoutItemsDialog on the server's empty-sale 409 (2026-10-13)
import { isTierLimitPublishError } from '../../../lib/publishSale';
import SaleItemsNudgeBanner from '../../../components/SaleItemsNudgeBanner';
import RedateSalePrompt from '../../../components/RedateSalePrompt';
import VerifyEmailToPublishBanner from '../../../components/VerifyEmailToPublishBanner'; // 2026-10-23: verify to publish // 2026-10-23: one-click re-date when the dates have passed
import { saleDatesHavePassed } from '../../../lib/saleRedate';
import { hasNoRealDates, moveOutDateOf, moveOutDateToSave, saleDatesToSave, saleDayRows, saleHoursFieldsOf, storedSaleDateProblem, withSameHoursEachDay, type SaleDayHours } from '../../../lib/saleDateForm';
import { parseSaleTypeValue, saleTypeGroups, saleTypeOf, saleTypeToSave, saleTypeValue } from '../../../lib/saleTypeChoice';
import type { StorefrontRefusal } from '../../../lib/storefrontPlan';
import StorefrontPlanNotice from '../../../components/StorefrontPlanNotice';
import SaleDayHoursFields, { TIME_PAIR } from '../../../components/SaleDayHoursFields';
import { useSaleItemStatus, getSaleItemState, isSecondSaleOrLater } from '../../../hooks/useSaleItemStatus';
import { AUCTION_BUYER_PREMIUM_LABEL } from '../../../lib/platformFees'; // platform-set auction buyer premium — not organizer-configurable
import { loginPath } from '../../../lib/loginArrival';

// ADR vendor-booth-sale-onboarding-gate (2026-09-25): shape returned by
// GET /api/vendor-booth/my-booths (vendorBoothController.ts listMyVendorBooths), narrowed to
// the fields this page actually needs. Mirrors MyVendorBoothsCard.tsx's MyVendorBooth type.
interface VendorBoothOption {
  id: string;
  vendorName: string;
  hub?: { id: string; name: string } | null;
}

const EditSalePage = () => {
  const router = useRouter();
  const { id } = router.query;
  const { user, isLoading: authLoading } = useAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const { showSurvey } = useFeedbackSurvey();
  const { canAccess, tierKnown } = useOrganizerTier();
  const [isCloning, setIsCloning] = useState(false);
  const [isGeneratingDesc, setIsGeneratingDesc] = useState(false);
  const [isTogglingStatus, setIsTogglingStatus] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [entrancePinTooFar, setEntrancePinTooFar] = useState(false);
  const [showPublishCelebration, setShowPublishCelebration] = useState(false);
  const [showAlaCarteModal, setShowAlaCarteModal] = useState(false); // #132: À La Carte
  // À la carte fee paid on this page this visit (the sale query may not have refetched yet).
  const [alaCartePaidHere, setAlaCartePaidHere] = useState(false);
  const { sales: mySales, findSale: findMySale, isLoading: mySalesLoading } = useSaleItemStatus();
  const publishBannerButtonRef = useRef<HTMLButtonElement>(null);
  const headerStatusButtonRef = useRef<HTMLButtonElement>(null);
  const publishFocusDone = useRef(false);
  const redateButtonRef = useRef<HTMLButtonElement>(null);
  const redateFocusDone = useRef(false);
  const [isSendingApproachNotification, setIsSendingApproachNotification] = useState(false); // Feature #84: Approach Notes notification
  const [geocodingAttempted, setGeocodingAttempted] = useState(false); // Track whether geocoding has been attempted
  const [isAutoGeocodingOnLoad, setIsAutoGeocodingOnLoad] = useState(false); // Track auto-geocoding in progress
  const [tierLimitError, setTierLimitError] = useState<any>(null); // Feature #249: Concurrent Sales Gate
  const planUp = nextPlanUp(tierLimitError?.tier);
  // The server says a storefront needs another plan: on Save or Duplicate.
  const [storefrontPlanError, setStorefrontPlanError] = useState<StorefrontRefusal | null>(null);
  const [suggestions, setSuggestions] = useState<Array<{lat: string, lng: string, displayName: string}>>([]);
  const [isSettingLocation, setIsSettingLocation] = useState(false);
  // A location set for an address that isn't saved yet. Saved with it, as long as the address stays the same (pinFor).
  const [placed, setPlaced] = useState<PlacedAddress | null>(null);
  const formInitialized = useRef(false); // prevent background refetches from resetting form
  const formDataRef = useRef<any>(null); // Capture current formData to avoid stale closure in mutations

  // Confirm dialog state
  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    message: string;
    onConfirm: () => void;
    variant?: 'danger' | 'default';
  }>({ open: false, title: '', message: '', onConfirm: () => {}, variant: 'default' });

  const [formData, setFormData] = useState({
    title: '',
    description: '',
    startDate: '',
    endDate: '',
    address: '',
    city: '',
    state: '',
    zip: '',
    neighborhood: '',
    saleType: 'ESTATE' as string,
    saleSubtype: '' as string,
    isCharitySale: false,
    isOnlineOnly: false,
    // ADR vendor-booth-sale-onboarding-gate (2026-09-25): which of the user's own claimed
    // vendor booths a BOOTH-type sale is for. MUST stay `undefined` (never `null`) when
    // absent -- updateMutation spreads formData straight into the PUT body, and
    // saleUpdateSchema's `vendorBoothId: z.string().optional()` accepts a missing key but
    // rejects a literal `null`, which would 400 every single sale save, not just BOOTH ones.
    vendorBoothId: undefined as string | undefined,
    // One of the locations of the workspace (TEAMS)
    locationId: null as string | null,
    // The first one is the cover. Only to show: SaleCoverPhotoManager saves a change at once.
    photoUrls: [] as string[],
    // Feature 35: Front Door Locator
    entranceLat: undefined as number | undefined,
    entranceLng: undefined as number | undefined,
    entranceNote: '' as string,
    // Feature #84: Approach Notes
    notes: '' as string,
    // Feature #91: Auto-Markdown (Smart Clearance)
    markdownEnabled: false,
    markdownFloor: undefined as number | undefined,
    // Feature #85: Treasure Hunt QR
    treasureHuntEnabled: true,
    // Feature #121: Allow item holds for this sale
    holdsEnabled: true,
    // Feature #397: Crew Invasion
    crewInvasionEnabled: false,
    // Sale times
    startTime: '09:00' as string,
    endTime: '15:00' as string,
    // Off when every day has its own hours (dayHours)
    sameHoursEachDay: true,
    dayHours: [] as SaleDayHours[],
    // S696 Wave 2 features
    safetyNotes: '' as string,
    coversFee: false,
    // Feature #411: Dorm Dash Phase 2
    dormBuilding: '' as string,
    moveOutDate: '' as string, // YYYY-MM-DD for date input
  });

  // Helper: Compute distance between two lat/lng points (degrees, approx)
  // One degree ≈ 111 km, so 0.005 degrees ≈ 0.55 km ≈ 0.34 miles
  const computeDistance = (lat1: number, lng1: number, lat2: number, lng2: number): number => {
    return Math.hypot(lat2 - lat1, lng2 - lng1);
  };

  // Helper: Check if entrance pin is far from sale address (> 0.0045 degrees ≈ 0.5 miles)
  const checkEntrancePinDistance = (entranceLat: number, entranceLng: number, saleLat: number, saleLng: number): boolean => {
    const distance = computeDistance(saleLat, saleLng, entranceLat, entranceLng);
    return distance > 0.0045; // Beyond ~0.5 miles / 0.8 km
  };

  // Auth guard: must live in useEffect to avoid Rules of Hooks violation (early return before useQuery)
  useEffect(() => {
    if (!authLoading && (!user || !user.roles?.includes('ORGANIZER'))) {
      router.push(loginPath());
    }
  }, [authLoading, user, router]);

  const { data: sale, isLoading, isError: saleError, refetch } = useQuery({
    queryKey: ['sale', id],
    queryFn: async () => {
      const response = await api.get(`/sales/${id}`);
      return response.data;
    },
    refetchOnWindowFocus: false, // prevent background refetches from resetting the form mid-edit
    enabled: !!id,
  });

  // Ownership guard (BQ P1 fix, 2026-08-02): the backend already blocks a non-owner from
  // saving/deleting this sale, but the page itself rendered the full edit form for anyone
  // who could view another organizer's Edit Sale URL. Fetch this organizer's own profile id
  // so we can confirm the loaded sale actually belongs to them before rendering the form.
  const {
    data: organizerProfile,
    // v5 note: `isLoading` (= isPending && isFetching) is FALSE while this query is
    // merely pending-but-not-actively-fetching (e.g. `enabled: !!user` still false on a
    // transient render, or the fetch is paused) -- data stays undefined but isLoading
    // reads false, so a loading gate keyed on isLoading alone can fall through with no
    // confirmed profile yet. Use isPending (true whenever status !== 'success'/'error')
    // so "not yet resolved" is never mistaken for "resolved."
    isPending: organizerProfilePending,
    isError: organizerProfileError,
    refetch: refetchOrganizerProfile,
  } = useQuery<{ id: string }>({
    queryKey: ['edit-sale-organizer-profile'],
    queryFn: async () => {
      const response = await api.get('/organizers/me');
      return response.data;
    },
    enabled: !!user,
  });

  // Keep formDataRef in sync with formData state to avoid stale closure in mutations
  useEffect(() => {
    formDataRef.current = formData;
  }, [formData]);

  // Auto-geocode if sale has address but null lat/lng (new sale or failed geocoding before S301 migration)
  const attemptGeocode = async (address: string, city: string, state: string, zip: string) => {
    if (!address || !city || !state) return false;

    setIsAutoGeocodingOnLoad(true);
    setSuggestions([]); // Clear suggestions before new attempt
    try {
      const response = await api.get('/geocode', { params: { address, city, state, zip } });

      if (response.data.lat && response.data.lng) {
        setIsAutoGeocodingOnLoad(false);
        setSuggestions([]); // Clear suggestions on success
        return { lat: response.data.lat, lng: response.data.lng };
      }
      // Check if response contains suggestions (partial match fallback)
      if (response.data.suggestions && response.data.suggestions.length > 0) {
        setSuggestions(response.data.suggestions);
      }
      setIsAutoGeocodingOnLoad(false);
      setGeocodingAttempted(true);
      return false;
    } catch (error) {
      console.error('Geocoding failed:', error);
      setSuggestions([]); // Clear suggestions on error
      setIsAutoGeocodingOnLoad(false);
      setGeocodingAttempted(true);
      showToast('Location could not be auto-detected. Please enter coordinates manually.', 'warning');
      return false;
    }
  };

  useEffect(() => {
    if (!sale) return;
    if (formInitialized.current) return; // Skip resets after first init
    formInitialized.current = true;

    setFormData({
      title: sale.title,
      description: sale.description ?? '',
      ...saleHoursFieldsOf(sale), // no dates for a storefront: what it has are placeholders
      address: sale.address,
      city: sale.city,
      state: sale.state,
      zip: sale.zip,
      neighborhood: sale.neighborhood ?? '',
      ...saleTypeOf(sale),
      // ADR vendor-booth-sale-onboarding-gate (2026-09-25): `?? undefined`, not `?? null` --
      // see the formData initial-state comment above for why.
      vendorBoothId: sale.vendorBoothId ?? undefined,
      locationId: sale.locationId ?? null,
      photoUrls: sale.photoUrls ?? [],
      entranceLat: sale.entranceLat ?? undefined,
      entranceLng: sale.entranceLng ?? undefined,
      entranceNote: sale.entranceNote ?? '',
      // Feature #84: Approach Notes
      notes: sale.notes ?? '',
      // Feature #91: Auto-Markdown (Smart Clearance)
      markdownEnabled: sale.markdownEnabled ?? false,
      markdownFloor: sale.markdownFloor ?? undefined,
      // Feature #85: Treasure Hunt QR
      treasureHuntEnabled: sale.treasureHuntEnabled ?? true,
      // Feature #121: Allow item holds for this sale
      holdsEnabled: sale.holdsEnabled ?? true,
      // Feature #397: Crew Invasion
      crewInvasionEnabled: sale.crewInvasionEnabled ?? false,
      // S696 Wave 2 features
      safetyNotes: sale.safetyNotes ?? '',
      coversFee: sale.coversFee ?? false,
      // Feature #411: Dorm Dash Phase 2
      dormBuilding: sale.dormBuilding ?? '',
      moveOutDate: moveOutDateOf(sale),
    });

    // Auto-trigger geocoding if sale has no coordinates but has address fields
    if (!sale.lat && !sale.lng && sale.address && sale.city && sale.state && !geocodingAttempted) {
      attemptGeocode(sale.address, sale.city, sale.state, sale.zip).then(async (coords) => {
        if (coords) {
          try {
            // With the address that was looked up: the server refuses it if another one was saved meanwhile.
            const { address, city, state, zip } = sale;
            await api.patch(`/sales/${id}/coordinates`, { ...coords, address, city, state, zip });
            refetch();
          } catch {
            setGeocodingAttempted(true);
          }
        }
      });
    }
  }, [sale, geocodingAttempted]);

  // ADR vendor-booth-sale-onboarding-gate (2026-09-25): same GET /api/vendor-booth/my-booths
  // call MyVendorBoothsCard.tsx already makes. Only fetched once 'Vendor Booth' is selected.
  const { data: vendorBooths, isLoading: vendorBoothsLoading } = useQuery<VendorBoothOption[]>({
    queryKey: ['my-vendor-booths-for-edit-sale'],
    queryFn: async () => {
      const response = await api.get('/vendor-booth/my-booths');
      return Array.isArray(response.data) ? response.data : [];
    },
    enabled: formData.saleType === 'BOOTH',
    staleTime: 60_000,
  });

  const showBoothOnboarding = formData.saleType === 'BOOTH' && !vendorBoothsLoading && !!vendorBooths && vendorBooths.length === 0;
  const showBoothPicker = formData.saleType === 'BOOTH' && !vendorBoothsLoading && !!vendorBooths && vendorBooths.length > 1;

  // Auto-select silently when exactly one claimed booth exists.
  useEffect(() => {
    if (formData.saleType === 'BOOTH' && vendorBooths && vendorBooths.length === 1 && !formData.vendorBoothId) {
      setFormData(prev => ({ ...prev, vendorBoothId: vendorBooths[0].id }));
    }
  }, [formData.saleType, vendorBooths, formData.vendorBoothId]);

  const ADDRESS_FIELDS = ['address', 'city', 'state', 'zip'] as const;
  const addressOf = (f: AddressParts): AddressParts => ({ address: f.address ?? '', city: f.city ?? '', state: f.state ?? '', zip: f.zip ?? '' });
  // The kind of sale is sent only when it was changed, so an old one that the server no longer takes can still get a new title.
  const typeToSave = saleTypeToSave(formData, sale ?? {});
  const isStorefront = (typeToSave.saleType ?? sale?.saleType) === 'RETAIL';
  const addressEdited = !!sale && ADDRESS_FIELDS.some((k) => (formData[k] ?? '') !== (sale[k] ?? ''));

  // The address to save with its map position. Nothing when it wasn't touched, so a position found meanwhile stays; null for
  // an address without a known position, which tells the server to drop the old one and look the new address up.
  const addressToSave = (f: AddressParts): (AddressParts & { lat: number | null; lng: number | null }) | { problem: string } | null => {
    const getsAPlace = !!sale && saleTypeOf(sale).isOnlineOnly && !formData.isOnlineOnly;
    if (getsAPlace && !f.address?.trim()) return { problem: 'Please enter a sale address, or keep the sale online only.' };
    if (!addressEdited && !getsAPlace && !pinFor(addressOf(f), placed)) return null;
    const settled = formData.isOnlineOnly ? addressOf(f) : settleAddress(addressOf(f));
    if ('problem' in settled) return settled;
    const pin = pinFor(settled, placed) ?? pinFor(settled, sale ? { ...addressOf(sale), lat: sale.lat, lng: sale.lng } : null);
    return { ...settled, lat: pin?.lat ?? null, lng: pin?.lng ?? null };
  };

  // A location found or set for the address `parts`: stored at once for the saved address, else together with the new one.
  const setLocation = async (pin: Pin, parts: AddressParts) => {
    if (sale && sameAddress(parts, addressOf(sale))) {
      await api.patch(`/sales/${id}/coordinates`, { ...pin, ...addressOf(sale) });
      showToast('Location set', 'success');
      setGeocodingAttempted(false);
      refetch();
    } else {
      setPlaced({ ...parts, ...pin });
      showToast('Location set. Save your changes to keep it.', 'success');
    }
  };

  /** True when the server refused because a storefront needs another plan. Shown under the kind of sale, as create-sale does. */
  const showStorefrontPlanError = (error: any): boolean => {
    if (error?.response?.data?.code !== 'RETAIL_MODE_REQUIRES_TEAMS') return false;
    setStorefrontPlanError({ upgradeUrl: error.response.data.upgradeUrl || '/pricing' });
    showToast('Storefront requires TEAMS. Nothing was changed.', 'error');
    return true;
  };

  const updateMutation = useMutation({
    mutationFn: async () => {
      // Feature #91: Exclude markdown fields from main update (they go to separate endpoint)
      // Feature #85: Include treasure hunt fields in main update
      // Feature #121: Include holdsEnabled in main update
      const {
        markdownEnabled, markdownFloor, startDate, endDate, startTime, endTime, sameHoursEachDay, dayHours,
        saleType: _saleType, saleSubtype: _saleSubtype, isCharitySale: _isCharitySale, isOnlineOnly: _isOnlineOnly, ...rest
      } = formDataRef.current;
      // The photos stay out: this page may have been open since before another tab changed them.
      const { vendorBoothId, dormBuilding, moveOutDate, locationId, photoUrls: _photoUrls, ...common } = rest;

      // Recombine date + time into UTC ISO strings before submitting
      const newAddress = addressToSave(common);
      if (newAddress && 'problem' in newAddress) throw { response: { data: { message: newAddress.problem } } };
      const saleData = {
        ...common,
        ...newAddress,
        ...saleTypeToSave(formDataRef.current, sale ?? {}),
        // A storefront is always open, so its dates stay as they are.
        ...(isStorefront
          ? {}
          : saleDatesToSave({ startDate, endDate, startTime, endTime, sameHoursEachDay, dayHours }, sale ?? {})),
        ...(locationId !== (sale?.locationId ?? null) ? { locationId } : {}),
        // These belong to one kind of sale. The server drops them when the sale becomes another.
        ...(_saleType === 'BOOTH' ? { vendorBoothId } : {}),
        // Feature #411: Dorm Dash. The date goes only when it was changed.
        ...(_saleType === 'DORM_DASH' ? { dormBuilding, ...moveOutDateToSave(moveOutDate, sale ?? {}) } : {}),
      };

      // First update the sale (includes treasure hunt fields and holdsEnabled)
      const { oldPinKept } = await saveSale(api, id as string, saleData);

      // Then update markdown config. The default Day 2 / Day 3 markdown schedule is free for every
      // tier (Patrick, 2026-09-29, D3), so a failure here is a real failure and must be shown, not
      // swallowed. The sale update above already succeeded, so report the markdown failure back to
      // onSuccess (instead of throwing) to keep the "sale saved" outcome accurate.
      let markdownError: string | null = null;
      try {
        await api.put(`/sales/${id}/markdown-config`, {
          markdownEnabled,
          markdownFloor,
        });
      } catch (err: any) {
        markdownError = err?.response?.data?.message || 'The markdown settings could not be saved.';
      }
      return { markdownError, oldPinKept };
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['sale', id] });
      // The dashboard is next, and it would show the old name for up to a minute.
      for (const key of ['organizer-sales', 'organizer-sales-list']) {
        queryClient.invalidateQueries({ queryKey: [key], refetchType: 'all' });
      }
      if (result?.markdownError) {
        // Stay on the page so the organizer can retry the markdown setting.
        showToast(`Sale updated, but the auto markdown setting was not saved: ${result.markdownError}`, 'error');
        return;
      }
      if (result?.oldPinKept) showToast(OLD_PIN_KEPT, 'warning');
      else showToast('Sale updated', 'success');
      router.push(`/organizer/dashboard`);
    },
    onError: (error: any) => {
      // ADR vendor-booth-sale-onboarding-gate (2026-09-25): belt-and-suspenders for a stale
      // tab that bypassed the form's own gate below (e.g. lost its claimed booth between
      // load and save). Reuses the same onboarding messaging the panel shows.
      if (
        error.response?.status === 403 &&
        (error.response?.data?.error === 'NO_VENDOR_BOOTH' || error.response?.data?.error === 'INVALID_VENDOR_BOOTH')
      ) {
        showToast(
          error.response.data.message || 'You need a vendor booth before creating a Vendor Booth sale.',
          'error'
        );
        return;
      }
      if (showStorefrontPlanError(error)) return;
      showToast(error.response?.data?.message || 'Failed to update sale', 'error');
    },
  });

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  // Feature #91: Auto-Markdown handler
  const handleMarkdownToggle = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFormData({ ...formData, markdownEnabled: e.target.checked });
  };

  const handleMarkdownFloorChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setFormData({ ...formData, markdownFloor: value ? parseFloat(value) : undefined });
  };

  const markdownConfigMutation = useMutation({
    mutationFn: async () => {
      return await api.put(`/sales/${id}/markdown-config`, {
        markdownEnabled: formData.markdownEnabled,
        markdownFloor: formData.markdownFloor,
      });
    },
    onSuccess: () => {
      showToast('Markdown settings saved', 'success');
    },
    onError: (error: any) => {
      showToast(error.response?.data?.message || 'Failed to save markdown settings', 'error');
    },
  });

  // Feature #84: Send approach notification to shoppers who saved the sale
  const handleSendApproachNotification = async () => {
    if (!id || !formData.notes.trim()) {
      showToast('Please add approach notes before sending', 'error');
      return;
    }
    setIsSendingApproachNotification(true);
    try {
      await api.post(`/sales/${id}/send-approach-notification`);
      showToast('Approach notes sent to shoppers!', 'success');
    } catch (error: any) {
      showToast(error.response?.data?.message || 'Failed to send notification', 'error');
    } finally {
      setIsSendingApproachNotification(false);
    }
  };

  const handleGenerateDescription = async () => {
    if (!formData.title.trim()) return;
    setIsGeneratingDesc(true);
    try {
      const response = await api.post('/sales/generate-description', {
        title: formData.title,
        city: formData.city || undefined,
        saleType: formData.saleType,
        startDate: formData.startDate || undefined,
        endDate: formData.endDate || undefined,
      });
      setFormData(prev => ({ ...prev, description: response.data.description }));
    } catch {
      showToast("Couldn't generate description, try again", 'error');
    } finally {
      setIsGeneratingDesc(false);
    }
  };

  const handleCloneSale = async () => {
    if (!id) return;
    setIsCloning(true);
    try {
      const response = await api.post(`/sales/${id}/clone`);
      const newSaleId = response.data.id;
      showToast('Sale cloned! Redirecting...', 'success');
      setTimeout(() => {
        router.push(`/organizer/edit-sale/${newSaleId}`);
      }, 500);
    } catch (error: any) {
      if (showStorefrontPlanError(error)) return;
      showToast(error.response?.data?.message || 'Failed to clone sale', 'error');
    } finally {
      setIsCloning(false);
    }
  };

  // Shared publish error handling (tier limit gets its own panel; anything else a toast).
  const handlePublishError = (error: any, fallback = 'Failed to update sale status') => {
    if (isTierLimitPublishError(error)) {
      setTierLimitError(error.response.data);
      showToast(error.response.data.message, 'error');
    } else {
      showToast(error?.response?.data?.message || fallback, 'error');
    }
  };

  // 2026-10-23 (first-sale QA): the photo-confidence survey used to open together with the
  // "You're live!" celebration, and closing one closed both. It now waits until the celebration is
  // closed, and is skipped entirely when the sale has no photos (the question would make no sense).
  const pendingPhotoSurveyRef = useRef(false);

  const onPublishedHere = () => {
    // Item counts and nudges change when ready items go live with the sale (2026-10-23).
    queryClient.invalidateQueries({ queryKey: ['organizer-sales'] });
    // 2026-10-23 (first-sale QA): the header kept saying "Edit Sale (Draft)" after publishing until a
    // reload, because this query never refetches on its own (refetchOnWindowFocus: false). The form is
    // initialized once (formInitialized), so the refetch does not overwrite in-progress edits.
    queryClient.invalidateQueries({ queryKey: ['sale', id] });
    queryClient.invalidateQueries({ queryKey: ['sale-publish-readiness', id] });
    queryClient.invalidateQueries({ queryKey: ['items', id] });
    const salePhotos = Array.isArray(sale?.photoUrls) ? sale.photoUrls.length : 0;
    const itemPhotos = Array.isArray(sale?.items)
      ? sale.items.some((it: any) => Array.isArray(it?.photoUrls) && it.photoUrls.length > 0)
      : false;
    pendingPhotoSurveyRef.current = salePhotos > 0 || itemPhotos;
    setShowPublishCelebration(true);
  };

  // Every publish on this page goes through the guarded helper: the server answers 409
  // EMPTY_SALE_PUBLISH for a sale with no items, the helper shows "Publish without items?", and
  // only the organizer's yes there sends allowEmpty (2026-10-13).
  const guardedPublish = useGuardedPublish();
  // Set when the organizer already said yes in "Publish without items?" for this publish attempt,
  // so the SIMPLE-tier à la carte step that follows can publish without asking twice.
  const emptyPublishConfirmedRef = useRef(false);

  // Direct publish used after the "Publish without items?" dialog.
  const publishNow = async (intentConfirmed = false) => {
    if (!id || typeof id !== 'string') return;
    try {
      await guardedPublish.publish(id, {
        allowEmpty: emptyPublishConfirmedRef.current,
        intentConfirmed,
        onPublished: onPublishedHere,
        onError: (error) => handlePublishError(error),
      });
    } finally {
      setIsTogglingStatus(false);
    }
  };

  // Total items in this sale (any review state), from GET /sales/mine. undefined = unknown.
  const mySale = typeof id === 'string' ? findMySale(id) : undefined;
  const totalItemCount: number | undefined = mySale?.stats?.itemCount;

  const handleToggleSaleStatus = async (opts?: { confirmedWithoutItems?: boolean }) => {
    if (!id || !sale) return;

    // Verify to publish (2026-10-23): an unverified organizer gets the "Verify your email to publish" dialog
    // with a resend button first, before any empty-sale question or the optional à la carte offer.
    if (sale.status !== 'PUBLISHED' && user?.emailVerified === false) {
      await guardedPublish.publish(String(id));
      return;
    }

    // Guided first-sale flow: a DRAFT with zero items gets "Publish without items?" INSTEAD of the
    // generic confirm, and BEFORE the SIMPLE-tier à la carte modal, so nobody pays for an empty
    // sale without seeing it. Unknown counts (status still loading/failed) never block publishing.
    const publishingDraft = sale.status === 'DRAFT';
    emptyPublishConfirmedRef.current = !!opts?.confirmedWithoutItems;
    if (publishingDraft && !opts?.confirmedWithoutItems && mySale && getSaleItemState(mySale) === 'DRAFT_EMPTY') {
      guardedPublish.askToPublishEmpty({
        saleId: String(id),
        onConfirm: () => handleToggleSaleStatus({ confirmedWithoutItems: true }),
      });
      return;
    }

    setIsTogglingStatus(true);
    try {
      const newStatus = sale.status === 'PUBLISHED' ? 'ENDED' : 'PUBLISHED';

      // #132: À La Carte is an OPTIONAL $9.99 upgrade, never a requirement (Patrick, 2026-10-16:
      // "simple is always free. Ala carte is after the first one."). SIMPLE organizers always publish
      // free. The offer modal (with a "Publish free" button) shows only from the organizer's second
      // sale onward, and never when this sale's fee is already paid (Sale.alaCarteFeePaid, or paid on
      // this page a moment ago and the organizer chose not to publish yet). First sale, PRO, TEAMS and
      // an unknown sale list all skip the modal and fall through to the normal publish path.
      const alaCarteAlreadyPaid = !!sale.alaCarteFeePaid || alaCartePaidHere;
      const offerAlaCarte = isSecondSaleOrLater(String(id), mySales);
      if (newStatus === 'PUBLISHED' && sale.status === 'DRAFT' && user?.organizerTier === 'SIMPLE' && offerAlaCarte && !alaCarteAlreadyPaid) {
        setShowAlaCarteModal(true);
        setIsTogglingStatus(false);
        return;
      }

      // Already confirmed in the "Publish without items?" dialog: publish straight away.
      if (opts?.confirmedWithoutItems && newStatus === 'PUBLISHED') {
        await publishNow();
        return;
      }

      // Publishing (draft or reopen) goes through the guarded helper. Its dialog is the confirm step and,
      // when the sale has unpublished items, offers "Also publish N ready items" (ticked by default) and
      // lists the items that are not ready (2026-10-23). An empty sale gets "Publish without items?" instead.
      if (newStatus === 'PUBLISHED') {
        const reopening = sale.status === 'ENDED';
        try {
          await guardedPublish.publish(String(id), {
            confirm: reopening
              ? { title: 'Reopen this sale?', message: 'It will be visible to shoppers again.', confirmLabel: 'Reopen sale' }
              : { title: 'Publish this sale?', message: 'Your sale will be visible to shoppers on the map.', confirmLabel: 'Publish sale' },
            onPublished: onPublishedHere,
            onError: (error) => handlePublishError(error),
          });
        } finally {
          setIsTogglingStatus(false);
        }
        return;
      }

      const getConfirmMessage = (status: string) => {
        if (status === 'PUBLISHED') return 'Close this sale early? You can reopen it later from your dashboard.';
        if (status === 'ENDED') return 'Reopen this sale? It will become visible to shoppers again.';
        return 'Make this sale visible to shoppers on the map?';
      };

      setConfirmState({
        open: true,
        title: 'Confirm Status Change',
        message: getConfirmMessage(sale.status),
        onConfirm: async () => {
          // Publishing (draft or reopen) returned above through the guarded helper (2026-10-23).
          try {
            // Only ENDED reaches this point; publishing returned above.
            await api.patch(`/sales/${id}/status`, { status: newStatus });
            showToast('Sale is now hidden', 'success');
            // Refetch the sale data
            await new Promise(resolve => setTimeout(resolve, 500));
            router.push(`/organizer/edit-sale/${id}`);
          } catch (error: any) {
            // Feature #249: Handle concurrent sales tier limit (409)
            if (error.response?.status === 409 && error.response?.data?.code === 'TIER_LIMIT_EXCEEDED') {
              setTierLimitError(error.response.data);
              showToast(error.response.data.message, 'error');
            } else {
              showToast(error.response?.data?.message || 'Failed to update sale status', 'error');
            }
          } finally {
            setIsTogglingStatus(false);
            setConfirmState(s => ({ ...s, open: false }));
          }
        },
      });
    } catch (error: any) {
      console.error('Failed to toggle sale status:', error);
      setIsTogglingStatus(false);
    }
  };

  // Sale deletion (soft-delete server-side): organizer no longer needs this sale.
  const handleDeleteSale = () => {
    if (!id || !sale) return;
    setConfirmState({
      open: true,
      title: 'Delete Sale',
      message: deleteSaleQuestion(sale.title),
      variant: 'danger',
      onConfirm: async () => {
        setIsDeleting(true);
        try {
          const response = await api.delete(`/sales/${id}`);
          // 2026-10-23 (first-sale QA): /organizer/sales kept listing the deleted sale until a reload.
          // Drop it from every cached sale list before navigating there (global staleTime is 60s, so an
          // invalidate alone still renders the cached list first), then refetch in the background.
          for (const key of ['organizer-sales', 'organizer-sales-list']) {
            queryClient.setQueriesData({ queryKey: [key] }, (old: unknown) =>
              Array.isArray(old) ? old.filter((s: any) => s?.id !== id) : old
            );
            queryClient.invalidateQueries({ queryKey: [key] });
          }
          queryClient.removeQueries({ queryKey: ['sale', id] });
          if (response.data?.hadActivity) {
            showToast(
              "Sale deleted. It's hidden from your dashboard. Existing purchase and review records are kept.",
              'success'
            );
          } else {
            showToast('Sale deleted', 'success');
          }
          router.push('/organizer/sales');
        } catch (error: any) {
          showToast(error.response?.data?.message || 'Failed to delete sale', 'error');
        } finally {
          setIsDeleting(false);
          setConfirmState(s => ({ ...s, open: false }));
        }
      },
    });
    void peopleInLine({ id: sale.id, status: sale.status }).then((inLine) => {
      const message = deleteSaleQuestion(sale.title, inLine);
      if (inLine > 0) setConfirmState(s => (s.open && s.title === 'Delete Sale' ? { ...s, message } : s));
    });
  };

  // ?publish=1 (from the dashboard "Review and publish" card): bring the Ready-to-publish banner
  // into view and focus its Publish button once. One more tap publishes through the normal path.
  useEffect(() => {
    if (publishFocusDone.current) return;
    if (router.query.publish !== '1' || !sale || sale.status !== 'DRAFT' || mySalesLoading) return;
    // The banner only has a Publish button once the sale has items; for an empty draft (e.g. the
    // add-items "Publish sale" link) fall back to the header Publish button, which asks first.
    const btn = publishBannerButtonRef.current ?? headerStatusButtonRef.current;
    if (!btn) return;
    publishFocusDone.current = true;
    btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
    btn.focus({ preventScroll: true });
  });

  // 2026-10-23: a draft or live sale whose dates have passed gets the one-click re-date prompt.
  // ?redate=1 (activation email and the dashboard card) brings it into view and focuses its button once.
  const showRedatePrompt =
    !!sale &&
    (sale.status === 'DRAFT' || sale.status === 'PUBLISHED') &&
    sale.saleType !== 'RETAIL' &&
    !sale.isOngoing &&
    saleDatesHavePassed(sale.endDate);
  useEffect(() => {
    if (redateFocusDone.current) return;
    if (router.query.redate !== '1' || !showRedatePrompt) return;
    const btn = redateButtonRef.current;
    if (!btn) return;
    redateFocusDone.current = true;
    btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
    btn.focus({ preventScroll: true });
  });

  // After a one-click re-date, show the new dates in the form (it only initialises once) and refetch.
  // Hours per day move along on the server, so they come from there too.
  const handleRedated = async (dates: { startDate: string; endDate: string }) => {
    const { data: moved } = await refetch();
    setFormData(prev => ({ ...prev, ...saleHoursFieldsOf(moved ?? { ...dates, datesAreDayOnly: false }) }));
  };

  // Same rule as the create-sale form, except that dates nobody touched never stand in the way (storedSaleDateProblem).
  const needsNewDates = !!sale && hasNoRealDates(sale);
  const dateProblem = isStorefront ? null : storedSaleDateProblem(formData, sale ?? {});
  // A sale without dates so far isn't told to set them before Save.
  const shownDateProblem = (!needsNewDates || (formData.startDate && formData.endDate) ? dateProblem : null) ?? undefined;

  const focusDateFields = () => {
    const el = document.getElementById('edit-startDate');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      (el as HTMLInputElement).focus({ preventScroll: true });
    }
  };

  const handlePublishCelebrationClose = () => {
    setShowPublishCelebration(false);
    if (pendingPhotoSurveyRef.current) {
      pendingPhotoSurveyRef.current = false;
      // Opens after the celebration has closed, never stacked on top of it.
      setTimeout(() => { showSurvey('OG-1'); }, 400);
    }
    // Refetch and redirect after celebration
    setTimeout(() => {
      router.push(`/organizer/edit-sale/${id}`);
    }, 300);
  };

  // #132: À La Carte: Update sale status after successful checkout
  // Payment is done at this point. If the sale is still empty and the organizer has not already
  // said yes, the server's 409 brings up "Publish without items?": publishing stays their choice.
  // Going back leaves the sale a paid DRAFT that they can publish later from here or the dashboard.
  const handleAlaCarteSuccess = async () => {
    if (!id || !sale) return;
    const confirmedEmpty = emptyPublishConfirmedRef.current;
    setAlaCartePaidHere(true);
    setShowAlaCarteModal(false);
    queryClient.invalidateQueries({ queryKey: ['sale', id] });
    await guardedPublish.publish(String(id), {
      allowEmpty: confirmedEmpty,
      onPublished: onPublishedHere,
      onError: (error) => handlePublishError(error, 'Payment received, but we could not publish your sale. Try Publish again from this page.'),
      onDeclined: () => {
        queryClient.invalidateQueries({ queryKey: ['organizer-sales'] });
        showToast(
          "Payment received. Your sale is still a draft. Publish it any time from this page or your dashboard, you won't be charged again.",
          'info'
        );
      },
      onAddItemsFirst: (saleId) => {
        showToast("Payment received. Add your items, then publish from this page or your dashboard.", 'info');
        router.push(`/organizer/add-items/${saleId}`);
      },
    });
  };

  // Optional à la carte offer, "Publish free" choice: publish with no fee, same guarded path as any
  // other publish (an empty sale still gets the server's "Publish without items?" if not yet confirmed).
  const handleAlaCartePublishFree = async () => {
    if (!id || !sale) return;
    setShowAlaCarteModal(false);
    setIsTogglingStatus(true);
    try {
      await publishNow(true);
    } finally {
      setIsTogglingStatus(false);
    }
  };

  if (authLoading || isLoading || organizerProfilePending) {
    return (
      <div className="min-h-screen bg-white dark:bg-gray-900 py-8">
        <div className="max-w-2xl mx-auto px-4">
          <Skeleton className="h-10 w-48 mb-8" />
          <div className="space-y-4">
            <Skeleton className="h-12" />
            <Skeleton className="h-24" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        </div>
      </div>
    );
  }

  if (saleError || !sale) {
    return (
      <div className="min-h-screen bg-white dark:bg-gray-900 py-8">
        <div className="max-w-2xl mx-auto px-4">
          <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 p-6">
            <h1 className="text-lg font-semibold text-red-800 dark:text-red-200 mb-2">Something went wrong</h1>
            <p className="text-red-700 dark:text-red-300 mb-4">We couldn't load this sale. Please refresh the page or go back to your sales list.</p>
            <Link href="/organizer/sales" className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors">
              Back to Sales
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Ownership-guard fail-open fix (2026-08-15, HIGH security finding, this session's
  // Blocked Queue sweep): if the profile fetch itself errors, organizerProfile was
  // undefined and the check below silently no-op'd, letting the edit form render (with
  // real sale data -- address, financial figures, entrance pin) for anyone who could view
  // the URL, even though the backend's own save/delete ownership check still blocked any
  // actual write. Block rendering instead of failing open -- never trust an unconfirmed
  // ownership state.
  if (organizerProfileError) {
    return (
      <div className="min-h-screen bg-white dark:bg-gray-900 py-8">
        <div className="max-w-2xl mx-auto px-4">
          <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 p-6">
            <h1 className="text-lg font-semibold text-red-800 dark:text-red-200 mb-2">Something went wrong</h1>
            <p className="text-red-700 dark:text-red-300 mb-4">We couldn't verify your access to this sale. Please try again.</p>
            <button
              onClick={() => refetchOrganizerProfile()}
              className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors mr-3"
            >
              Try Again
            </button>
            <Link href="/organizer/sales" className="inline-block bg-gray-200 hover:bg-gray-300 dark:bg-gray-700 dark:hover:bg-gray-600 text-gray-800 dark:text-gray-200 font-semibold py-2 px-4 rounded-lg transition-colors">
              Back to Sales
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Ownership guard (BQ P1 fix, 2026-08-02; hardened 2026-08-15): don't render the edit form
  // for a sale that belongs to a different organizer. The profile-fetch-error case is now
  // handled above and blocks rendering, so this check no longer needs to no-op on it.
  // Fail CLOSED: require organizerProfile to be affirmatively present, not just "not
  // mismatched." The prior `organizerProfile && ...` form treated an undefined profile
  // (falsy) as "no mismatch found" and fell through to render -- the exact fail-open gap
  // this session's QA flagged, reachable via the isPending/isLoading v5 race above even
  // with the error case handled separately. Never render the edit form without a
  // confirmed, matching organizerProfile.
  if (!organizerProfile || sale.organizerId !== organizerProfile.id) {
    return (
      <div className="min-h-screen bg-white dark:bg-gray-900 py-8">
        <div className="max-w-2xl mx-auto px-4">
          <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 p-6">
            <h1 className="text-lg font-semibold text-red-800 dark:text-red-200 mb-2">Not your sale</h1>
            <p className="text-red-700 dark:text-red-300 mb-4">This sale belongs to a different organizer account. You don't have access to edit it.</p>
            <Link href="/organizer/sales" className="inline-block bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-4 rounded-lg transition-colors">
              Back to Sales
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <Head>
        <title>Edit Sale - FindA.Sale</title>
      </Head>

      <PublishCelebration
        isOpen={showPublishCelebration}
        saleName={sale?.title || ''}
        saleId={String(id) || ''}
        salePhotoUrl={sale?.photoUrls?.[0] || null}
        onClose={handlePublishCelebrationClose}
        itemCount={totalItemCount}
        onAddItems={() => {
          setShowPublishCelebration(false);
          router.push(`/organizer/add-items/${id}`);
        }}
      />

      {/* "Publish without items?" for every publish path on this page (useGuardedPublish). */}
      {guardedPublish.dialog}

      {/* #132: À La Carte Publish Modal */}
      <AlaCartePublishModal
        isOpen={showAlaCarteModal}
        saleId={String(id) || ''}
        saleName={sale?.title || ''}
        onClose={() => setShowAlaCarteModal(false)}
        onPublishSuccess={handleAlaCarteSuccess}
        onPublishFree={handleAlaCartePublishFree}
      />

      <div className="min-h-screen bg-white dark:bg-gray-900">
        <div className="max-w-2xl mx-auto px-4 py-8">
          {/* Items banner (guided first-sale flow, 2026-10-12). Replaces the old "no items yet" banner,
              which read sale.items (shopper-visible items only) and told organizers with unreviewed
              items that their sale had none. */}
          <VerifyEmailToPublishBanner className="mb-4" />
          {showRedatePrompt && typeof id === 'string' && (
            <RedateSalePrompt
              ref={redateButtonRef}
              saleId={id}
              startDate={sale.startDate || sale.endDate}
              endDate={sale.endDate}
              datesAreDayOnly={sale.datesAreDayOnly}
              onRedated={handleRedated}
              onPickOtherDates={focusDateFields}
              className="mb-4"
            />
          )}
          {sale && typeof id === 'string' && (
            <SaleItemsNudgeBanner
              ref={publishBannerButtonRef}
              saleId={id}
              onPublish={() => handleToggleSaleStatus()}
              publishBusy={isTogglingStatus}
              fallbackLiveCount={sale.items?.length}
              fallbackStatus={sale.status}
              className="mb-8"
            />
          )}

          {/* Feature #249: Tier limit error modal */}
          {tierLimitError && (
            <div className="mb-8 p-6 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg">
              <h3 className="text-lg font-bold text-amber-900 dark:text-amber-100 mb-2">
                Concurrent Sales Limit Reached
              </h3>
              <p className="text-amber-800 dark:text-amber-200 mb-4">
                You're currently running <strong>{tierLimitError.current}</strong> active sale{tierLimitError.current !== 1 ? 's' : ''}.
                Your <strong>{tierLimitError.tier}</strong> plan allows <strong>{tierLimitError.limit}</strong> at a time.
                {planUp ? ` ${planUp.sales}` : ' End one to publish this one.'}
              </p>
              {planUp && (
                <Link
                  href={tierLimitError.upgradeUrl}
                  className="inline-block mr-4 bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-6 rounded-lg transition-colors"
                >
                  Upgrade to {planUp.name}
                </Link>
              )}
              <button
                onClick={() => setTierLimitError(null)}
                className="text-amber-700 dark:text-amber-300 font-semibold underline hover:no-underline"
              >
                Dismiss
              </button>
            </div>
          )}

          <Link href="/organizer/dashboard" className="text-amber-600 hover:underline text-sm font-medium mb-4 inline-block">
            Back to dashboard
          </Link>

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-8">
            <h1 className="text-3xl font-bold text-warm-900 dark:text-gray-100 min-w-0 truncate">
              Edit Sale {sale?.status === 'PUBLISHED' ? '(Live)' : sale?.status === 'ENDED' ? '(Ended)' : '(Draft)'}
            </h1>
            {sale && (
              <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap sm:gap-3">
                {sale.status === 'PUBLISHED' ? (
                  <span className="inline-flex items-center gap-1 bg-green-100 text-green-800 rounded-full px-3 py-1 text-sm font-semibold flex-shrink-0">
                    ● LIVE
                  </span>
                ) : sale.status === 'ENDED' ? (
                  <span className="inline-flex items-center gap-1 bg-gray-200 dark:bg-gray-600 text-gray-600 dark:text-gray-300 rounded-full px-3 py-1 text-sm font-semibold flex-shrink-0">
                    ✓ ENDED
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 rounded-full px-3 py-1 text-sm font-semibold flex-shrink-0">
                    ◌ DRAFT
                  </span>
                )}
                {sale.status !== 'PUBLISHED' && sale.status !== 'ENDED' && (
                  <Link href={`/organizer/preview-sale/${sale.id}`} className="inline-flex items-center min-h-[44px] px-3 rounded border border-warm-300 dark:border-gray-600 text-sm font-medium text-warm-900 dark:text-gray-100 hover:bg-warm-50 dark:hover:bg-gray-800 flex-shrink-0" title="See the saved draft as shoppers will">
                    Preview
                  </Link>
                )}
                <button
                  ref={headerStatusButtonRef}
                  type="button"
                  onClick={() => handleToggleSaleStatus()}
                  disabled={isTogglingStatus}
                  // 2026-10-23: Publish / Reopen is the page's primary action, so it uses the brand CTA orange;
                  // "Close Early" keeps the previous blue so it never looks like the go-live button.
                  className={`text-sm ${sale.status === 'PUBLISHED' ? 'bg-blue-600 hover:bg-blue-700' : 'bg-amber-600 hover:bg-amber-700'} text-white py-1 px-3 min-h-[44px] rounded disabled:opacity-50 font-medium flex-shrink-0`}
                >
                  {isTogglingStatus ? 'Updating...' : (sale.status === 'PUBLISHED' ? 'Close Early' : sale.status === 'ENDED' ? 'Reopen' : 'Publish')}
                </button>
                {sale.status === 'ENDED' && (
                  <a
                    href={`/organizer/settlement/${sale.id}`}
                    className="text-sm bg-green-700 hover:bg-green-800 text-white py-1 px-3 rounded font-medium flex-shrink-0 whitespace-nowrap"
                  >
                    Settle This Sale
                  </a>
                )}
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              // ADR vendor-booth-sale-onboarding-gate (2026-09-25)
              if (formData.saleType === 'BOOTH') {
                if (vendorBoothsLoading || vendorBooths === undefined) {
                  showToast('Still checking your vendor booths. Try again in a moment.', 'error');
                  return;
                }
                if (vendorBooths.length === 0) {
                  showToast('You need a vendor booth before creating a Vendor Booth sale.', 'error');
                  return;
                }
                if (vendorBooths.length > 1 && !formData.vendorBoothId) {
                  showToast('Please choose which vendor booth this sale is for.', 'error');
                  return;
                }
              }
              if (dateProblem) {
                showToast(`Please fix the dates. ${dateProblem}`, 'error');
                focusDateFields();
                return;
              }
              setStorefrontPlanError(null);
              updateMutation.mutate();
            }}
            className="space-y-6"
          >
            {/* Save button at top for quick access */}
            <button
              type="submit"
              disabled={updateMutation.isPending}
              className="w-full bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-4 rounded-lg disabled:opacity-50"
            >
              {updateMutation.isPending ? 'Saving...' : 'Save Changes'}
            </button>

            {sale?.status === 'PUBLISHED' && (
              <div className="bg-yellow-50 dark:bg-yellow-900/20 border-l-4 border-yellow-500 p-4 rounded">
                <p className="text-sm text-yellow-800 dark:text-yellow-200 font-semibold">
                  ⚠️ This sale is live to shoppers. Changes will be visible immediately.
                </p>
              </div>
            )}

            <div className="flex flex-col sm:flex-row gap-3">
              <div className="flex-1 flex items-center justify-between gap-3 bg-blue-50 dark:bg-blue-900/20 border-l-4 border-blue-500 px-4 py-2 rounded">
                <p className="text-sm text-blue-700 dark:text-blue-200">Want a similar sale?</p>
                <button
                  type="button"
                  onClick={handleCloneSale}
                  disabled={isCloning}
                  className="text-sm bg-blue-600 hover:bg-blue-700 text-white py-1 px-3 rounded disabled:opacity-50 whitespace-nowrap flex-shrink-0"
                >
                  {isCloning ? 'Duplicating...' : 'Duplicate'}
                </button>
              </div>

              <div className="flex-1 flex items-center justify-between gap-3 bg-red-50 dark:bg-red-900/20 border-l-4 border-red-500 px-4 py-2 rounded">
                <p className="text-sm text-red-700 dark:text-red-200">No longer need this?</p>
                <button
                  type="button"
                  onClick={handleDeleteSale}
                  disabled={isDeleting}
                  className="text-sm bg-red-600 hover:bg-red-700 text-white py-1 px-3 rounded disabled:opacity-50 whitespace-nowrap flex-shrink-0"
                >
                  {isDeleting ? 'Deleting...' : 'Delete Sale'}
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="edit-title" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">Title</label>
              <input
                id="edit-title"
                type="text"
                name="title"
                value={formData.title}
                onChange={handleChange}
                className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100" />
            </div>

            <div>
              <label htmlFor="edit-saleType" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">Sale Type</label>
              <select
                id="edit-saleType"
                name="saleType"
                value={saleTypeValue(formData)}
                onChange={(e) => {
                  const picked = parseSaleTypeValue(e.target.value);
                  setFormData((prev) => ({ ...prev, ...picked }));
                  setStorefrontPlanError(null);
                }}
                className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100"
              >
                {saleTypeGroups(sale).map((group) => (
                  <optgroup key={group.label} label={group.label}>
                    {group.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </optgroup>
                ))}
              </select>
              {([
                ['isCharitySale', 'This is a benefit or charity sale'],
                ['isOnlineOnly', 'Online only. No physical address, items ship to buyers'],
              ] as const).map(([field, label]) => (
                <label key={field} className="mt-1 flex items-center gap-2 min-h-[44px] text-sm font-medium text-warm-700 dark:text-gray-300 cursor-pointer">
                  <input
                    type="checkbox"
                    name={field}
                    checked={formData[field]}
                    onChange={(e) => setFormData((prev) => ({ ...prev, [field]: e.target.checked }))}
                    className="w-4 h-4 accent-amber-600"
                  />
                  {label}
                </label>
              ))}
            </div>

            {/* The same as on the last step of create-sale */}
            {storefrontPlanError && (
              <StorefrontPlanNotice refusal={storefrontPlanError} onDismiss={() => setStorefrontPlanError(null)}>
                Upgrade to have this as a Storefront, or pick another sale type.
              </StorefrontPlanNotice>
            )}

            {/* ADR vendor-booth-sale-onboarding-gate (2026-09-25) */}
            {showBoothOnboarding && (
              <div className="rounded-lg border border-dashed border-warm-300 dark:border-gray-600 bg-warm-50 dark:bg-gray-700/50 p-4">
                <p className="text-sm font-medium text-warm-900 dark:text-warm-100 mb-1">You'll need a vendor booth first</p>
                <p className="text-sm text-warm-600 dark:text-gray-400">
                  You need a vendor booth before you can create this kind of sale. If a mall or
                  market sent you a booth invite link, open it to claim your booth. Otherwise,
                  ask the hub organizer to set one up for you.
                </p>
              </div>
            )}

            {showBoothPicker && (
              <div>
                <label htmlFor="edit-vendorBoothId" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">
                  Which vendor booth is this sale for? <span className="text-warm-600 dark:text-gray-400 font-normal">Required</span>
                </label>
                <select
                  id="edit-vendorBoothId"
                  value={formData.vendorBoothId ?? ''}
                  onChange={(e) => setFormData(prev => ({ ...prev, vendorBoothId: e.target.value || undefined }))}
                  required
                  className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100"
                >
                  <option value="" disabled>Choose a booth…</option>
                  {(vendorBooths ?? []).map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.vendorName}{b.hub?.name ? ` (${b.hub.name})` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <label htmlFor="edit-description" className="block text-sm font-medium text-warm-700 dark:text-gray-300">Description</label>
                <button
                  type="button"
                  onClick={handleGenerateDescription}
                  disabled={!formData.title.trim() || isGeneratingDesc}
                  className="text-xs bg-sage-600 hover:bg-sage-700 text-white py-1 px-3 rounded-full disabled:opacity-40 transition-colors flex items-center gap-1"
                >
                  {isGeneratingDesc ? 'Generating\u2026' : '\u2728 Generate'}
                </button>
              </div>
              <textarea
                id="edit-description"
                name="description"
                value={formData.description}
                onChange={handleChange}
                rows={4}
                className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100"
              />
            </div>

            {!isStorefront && (
              <>
                {needsNewDates && (
                  <p className="text-sm text-warm-700 dark:text-gray-300">
                    {sale.saleType === 'RETAIL'
                      ? 'A storefront is always open. This kind of sale has dates, so set them here.'
                      : 'This sale used to be a storefront and still shows as always open. Set its dates to change that. Other changes save without them.'}
                  </p>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="edit-startDate" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">Start Date</label>
                    <input
                      id="edit-startDate"
                      type="date"
                      name="startDate"
                      value={formData.startDate}
                      onChange={handleChange}
                      className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100" />
                  </div>
                  <div>
                    <label htmlFor="edit-endDate" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">End Date</label>
                    <input
                      id="edit-endDate"
                      type="date"
                      name="endDate"
                      value={formData.endDate}
                      onChange={handleChange}
                      className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100" />
                  </div>
                </div>

                <label className="flex items-center gap-2 min-h-[44px] text-sm font-medium text-warm-700 dark:text-gray-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={formData.sameHoursEachDay}
                    onChange={(e) => {
                      const same = e.target.checked;
                      setFormData(prev => withSameHoursEachDay(prev, same));
                    }}
                    className="w-4 h-4 accent-amber-600"
                  />
                  Same hours each day
                </label>

                {!formData.sameHoursEachDay ? (
                  <div className="text-warm-700 dark:text-gray-300">
                    <SaleDayHoursFields
                      rows={saleDayRows(formData)}
                      hasDates={!!formData.startDate && formData.endDate >= formData.startDate}
                      onChange={(dayHours) => setFormData(prev => ({ ...prev, dayHours }))}
                      problem={shownDateProblem}
                      input={{ className: 'w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100' }}
                    />
                  </div>
                ) : (
                <div style={TIME_PAIR}>
                  <div>
                    <label htmlFor="edit-startTime" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">Start Time</label>
                    <input
                      id="edit-startTime"
                      type="time"
                      value={formData.startTime}
                      onChange={(e) => setFormData(prev => ({ ...prev, startTime: e.target.value, dayHours: [] }))}
                      className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100"
                    />
                  </div>
                  <div>
                    <label htmlFor="edit-endTime" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">End Time</label>
                    <input
                      id="edit-endTime"
                      type="time"
                      value={formData.endTime}
                      onChange={(e) => setFormData(prev => ({ ...prev, endTime: e.target.value, dayHours: [] }))}
                      className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100"
                    />
                  </div>
                </div>
                )}
                {formData.sameHoursEachDay && shownDateProblem && (
                  <p role="alert" className="text-sm text-red-600 dark:text-red-400">{shownDateProblem}</p>
                )}
              </>
            )}

            {isStorefront && (
              <div className="p-4 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg">
                <p className="text-sm text-blue-900 dark:text-blue-100">
                  ✓ Your retail store stays live automatically. Items stay listed until marked sold.
                </p>
              </div>
            )}

            <div>
              <label htmlFor="edit-address" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">Address</label>
              <input
                id="edit-address"
                type="text"
                name="address"
                value={formData.address}
                onChange={handleChange}
                className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100" />
            </div>

            <div className="grid grid-cols-3 gap-4">
              <div>
                <label htmlFor="edit-city" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">City</label>
                <input
                  id="edit-city"
                  type="text"
                  name="city"
                  value={formData.city}
                  onChange={handleChange}
                  className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100" />
              </div>
              <div>
                <label htmlFor="edit-state" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">State</label>
                <input
                  id="edit-state"
                  type="text"
                  name="state"
                  value={formData.state}
                  onChange={handleChange}
                  className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100" />
              </div>
              <div>
                <label htmlFor="edit-zip" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">ZIP</label>
                <input
                  id="edit-zip"
                  type="text"
                  name="zip"
                  value={formData.zip}
                  onChange={handleChange}
                  className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100" />
              </div>
            </div>

            {/* Neighborhood \u2014 autocomplete input */}
            <div>
              <label htmlFor="neighborhood" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">
                Neighborhood <span className="text-warm-600 dark:text-gray-400 font-normal">(optional. Helps shoppers find you)</span>
              </label>
              <input
                id="neighborhood"
                type="text"
                name="neighborhood"
                list="neighborhood-list"
                value={formData.neighborhood}
                onChange={handleChange}
                placeholder="Start typing or select..."
                className="w-full px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100"
                autoComplete="off" />
              <datalist id="neighborhood-list">
                <option value="Downtown" />
                <option value="Eastown" />
                <option value="East Hills" />
                <option value="Heritage Hill" />
                <option value="Creston" />
                <option value="Westside" />
                <option value="Midtown" />
                <option value="Fulton Heights" />
                <option value="Alger Heights" />
                <option value="Ada Township" />
                <option value="Cascade" />
                <option value="Kentwood" />
                <option value="Wyoming" />
                <option value="Grandville" />
              </datalist>
            </div>

            {/* Shows only with the TEAMS plan and at least one location */}
            <LocationSelector
              value={formData.locationId}
              onChange={(locationId) => setFormData(prev => ({ ...prev, locationId }))}
              placeholder="Link to an existing location"
            />

            {/* Feature 35: Front Door Locator: entrance/parking pin */}
            {sale?.lat && sale?.lng ? (
              <div className="mt-6">
                <label className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">
                  Entrance / Parking Pin <span className="text-warm-600 dark:text-gray-400 font-normal">(optional)</span>
                </label>
                <p className="text-sm text-warm-600 dark:text-gray-400 mb-3">
                  Drop a pin to show shoppers exactly where to park or enter. Especially useful for large properties.
                </p>
                {addressEdited && !pinFor(addressOf(formData), { ...addressOf(sale), lat: sale.lat, lng: sale.lng }) && (
                  <p role="status" className="text-sm text-yellow-800 dark:text-yellow-200 mb-3">
                    You changed the address. This map still shows the old one. We find the new address on the map when you save.
                  </p>
                )}
                <EntrancePinPicker
                  saleAddress={formData.address}
                  saleLat={sale.lat}
                  saleLng={sale.lng}
                  initialEntranceLat={formData.entranceLat}
                  initialEntranceLng={formData.entranceLng}
                  initialEntranceNote={formData.entranceNote}
                  onChange={(data) => {
                    setFormData(prev => ({
                      ...prev,
                      entranceLat: data.entranceLat,
                      entranceLng: data.entranceLng,
                      entranceNote: data.entranceNote ?? '',
                    }));

                    // Check distance from sale address
                    if (data.entranceLat !== undefined && data.entranceLng !== undefined && sale?.lat && sale?.lng) {
                      const isTooFar = checkEntrancePinDistance(data.entranceLat, data.entranceLng, sale.lat, sale.lng);
                      setEntrancePinTooFar(isTooFar);
                    } else {
                      setEntrancePinTooFar(false);
                    }
                  }}
                />

                {/* Distance warning banner */}
                {entrancePinTooFar && (
                  <div className="mt-3 p-3 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-md">
                    <p className="text-sm text-yellow-800 dark:text-yellow-200">
                      ⚠️ Your entrance pin is far from the sale address. Shoppers may have trouble finding you. Drag the pin to adjust.
                    </p>
                  </div>
                )}
              </div>
            ) : pinFor(addressOf(formData), placed) ? (
              <p role="status" className="bg-blue-50 dark:bg-blue-900/20 border-l-4 border-blue-500 p-4 rounded text-blue-800 dark:text-blue-200 font-semibold">
                📍 Location set for this address. Save your changes to keep it.
              </p>
            ) : isAutoGeocodingOnLoad ? (
              <div className="bg-blue-50 dark:bg-blue-900/20 border-l-4 border-blue-500 p-4 rounded">
                <p className="text-blue-800 dark:text-blue-200 font-semibold">
                  Finding location coordinates...
                </p>
              </div>
            ) : geocodingAttempted ? (
              <div>
                <div className="bg-yellow-50 dark:bg-yellow-900/20 border-l-4 border-yellow-500 p-4 rounded mb-4">
                  <p className="text-yellow-800 dark:text-yellow-200 font-semibold">
                    Coordinates not found. Try one of the options below.
                  </p>
                  <button
                    type="button"
                    onClick={async () => {
                      const parts = addressOf(formData);
                      const coords = await attemptGeocode(parts.address, parts.city, parts.state, parts.zip);
                      if (!coords) return;
                      await setLocation(coords, parts).catch((error: any) =>
                        showToast(error.response?.data?.message || 'Failed to save location', 'error'));
                    }}
                    className="text-sm bg-yellow-700 hover:bg-yellow-800 text-white py-2 px-4 rounded mt-3"
                  >
                    Retry Geocoding
                  </button>
                </div>

                {/* Option A: Use current location button */}
                <div className="bg-white dark:bg-gray-800 border border-amber-200 dark:border-amber-700 rounded-lg p-4 mb-4">
                  <p className="text-sm text-gray-700 dark:text-gray-300 font-semibold mb-3">
                    Quick setup options:
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      if (!navigator.geolocation) {
                        showToast('Geolocation not supported', 'error');
                        return;
                      }
                      setIsSettingLocation(true);
                      const parts = addressOf(formData);
                      navigator.geolocation.getCurrentPosition(
                        async (pos) => {
                          try {
                            const { latitude: lat, longitude: lng } = pos.coords;
                            await setLocation({ lat, lng }, parts);
                          } catch (error: any) {
                            showToast(error.response?.data?.message || 'Failed to save location', 'error');
                          } finally {
                            setIsSettingLocation(false);
                          }
                        },
                        () => {
                          showToast('Location access denied', 'error');
                          setIsSettingLocation(false);
                        }
                      );
                    }}
                    disabled={isSettingLocation}
                    className="w-full bg-blue-600 hover:bg-blue-700 text-white font-semibold py-2 px-4 rounded-lg disabled:opacity-50 transition-colors mb-3"
                  >
                    {isSettingLocation ? 'Getting location...' : '📍 Use my current location'}
                  </button>
                  <p className="text-xs text-gray-600 dark:text-gray-400">
                    Uses your device's GPS to set the sale location
                  </p>
                </div>

                {/* Option B: Address suggestions (if available) */}
                {suggestions.length > 0 && (
                  <div className="bg-white dark:bg-gray-800 border border-amber-200 dark:border-amber-700 rounded-lg p-4">
                    <p className="text-sm text-gray-700 dark:text-gray-300 font-semibold mb-3">
                      Did we find your address?
                    </p>
                    <div className="space-y-2">
                      {suggestions.map((suggestion, idx) => {
                        const truncatedName = suggestion.displayName.length > 60
                          ? suggestion.displayName.substring(0, 60) + '...'
                          : suggestion.displayName;
                        return (
                          <div key={idx} className="flex items-center justify-between gap-2 p-2 bg-gray-50 dark:bg-gray-700 rounded">
                            <span className="text-sm text-gray-700 dark:text-gray-300">
                              {truncatedName}
                            </span>
                            <button
                              type="button"
                              onClick={async () => {
                                try {
                                  setIsSettingLocation(true);
                                  const lat = parseFloat(suggestion.lat);
                                  const lng = parseFloat(suggestion.lng);
                                  await setLocation({ lat, lng }, addressOf(formData));
                                  setSuggestions([]);
                                } catch (error: any) {
                                  showToast(error.response?.data?.message || 'Failed to save location', 'error');
                                } finally {
                                  setIsSettingLocation(false);
                                }
                              }}
                              disabled={isSettingLocation}
                              className="text-xs bg-amber-600 hover:bg-amber-700 text-white py-1 px-3 rounded disabled:opacity-50 transition-colors whitespace-nowrap"
                            >
                              Use This
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            ) : null}

            {/* Feature #84: Approach Notes: day-of info for shoppers */}
            <div className="border-t border-warm-300 dark:border-gray-600 pt-6 mt-6">
              <div className="flex items-center justify-between gap-2 mb-2">
                <label htmlFor="edit-notes" className="block text-sm font-medium text-warm-700 dark:text-gray-300">
                  Day-of Approach Notes <span className="text-warm-600 dark:text-gray-400 font-normal">(optional)</span>
                </label>
                {sale?.status === 'PUBLISHED' && (
                  <button
                    type="button"
                    onClick={handleSendApproachNotification}
                    disabled={!formData.notes.trim() || isSendingApproachNotification}
                    className="text-xs bg-blue-600 hover:bg-blue-700 text-white py-1 px-2 rounded disabled:opacity-40 transition-colors"
                  >
                    {isSendingApproachNotification ? 'Sending...' : '📢 Notify Shoppers'}
                  </button>
                )}
              </div>
              <p className="text-sm text-warm-600 dark:text-gray-400 mb-3">
                Share parking info, entrance location, hours reminders, or other day-of details with shoppers who have saved your sale.
              </p>
              <textarea
                id="edit-notes"
                name="notes"
                value={formData.notes}
                onChange={(e) => setFormData(prev => ({ ...prev, notes: e.target.value }))}
                placeholder="e.g., Park in back lot. Enter through the red door. We open at 8 AM sharp."
                rows={4}
                className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-700 text-warm-900 dark:text-gray-100 placeholder-warm-400 dark:placeholder-gray-500 focus:ring-2 focus:ring-amber-500 focus:border-transparent"
              />
            </div>

            {/* Cover Photo Manager */}
            <div className="border-t border-warm-300 dark:border-gray-600 pt-6 mt-6">
              <SaleCoverPhotoManager
                saleId={id as string}
                photoUrls={formData.photoUrls}
                onPhotosChange={(photoUrls) => setFormData(prev => ({ ...prev, photoUrls }))}
              />
            </div>

            {/* Feature #91: Auto-Markdown (Smart Clearance) */}
            <div className="border-t border-warm-300 dark:border-gray-600 pt-6 mt-6">
              <h3 className="text-lg font-semibold text-warm-900 dark:text-warm-100 mb-4">Advanced Settings</h3>

              <div className="space-y-4">
                <div className="flex items-start space-x-3">
                  <input
                    type="checkbox"
                    id="markdownEnabled"
                    name="markdownEnabled"
                    checked={formData.markdownEnabled}
                    onChange={handleMarkdownToggle}
                    className="mt-1 w-4 h-4 text-amber-600 focus:ring-amber-500 border-warm-300 rounded cursor-pointer"
                  />
                  <label htmlFor="markdownEnabled" className="cursor-pointer flex flex-col">
                    <span className="text-sm font-medium text-warm-700 dark:text-gray-300">
                      Enable Auto-Markdown for this sale
                    </span>
                    <span className="text-xs text-warm-600 dark:text-gray-400 mt-1">
                      Items will be automatically discounted 50% on Day 2, 75% on Day 3 of your sale
                    </span>
                  </label>
                </div>

                {/* Only options beyond the default schedule are PRO: custom markdown steps (cycles). */}
                {canAccess('PRO') ? (
                  <p className="ml-7 text-xs text-warm-600 dark:text-gray-400">
                    Want different steps or timing?{' '}
                    <Link href="/organizer/markdown-cycles" className="text-amber-600 dark:text-amber-400 hover:underline">
                      Set up custom markdown steps
                    </Link>
                  </p>
                ) : tierKnown ? (
                  <p className="ml-7 text-xs text-warm-600 dark:text-gray-400">
                    <span className="inline-block px-1.5 py-0.5 mr-1 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200 font-semibold">PRO</span>
                    Custom markdown steps and timing.{' '}
                    <Link href="/organizer/subscription" className="text-amber-600 dark:text-amber-400 hover:underline">
                      See PRO plans
                    </Link>
                  </p>
                ) : null}

                {formData.markdownEnabled && (
                  <div className="ml-7">
                    <label htmlFor="markdownFloor" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">
                      Price floor (minimum price, $)
                    </label>
                    <input
                      type="number"
                      id="markdownFloor"
                      name="markdownFloor"
                      min="0"
                      step="0.01"
                      value={formData.markdownFloor ?? ''}
                      onChange={handleMarkdownFloorChange}
                      placeholder="e.g., 5.00 (optional)"
                      className="w-full max-w-xs px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-amber-500 dark:bg-gray-700 dark:text-warm-100" />
                    <p className="text-xs text-warm-600 dark:text-gray-400 mt-1">
                      Items will never be discounted below this price
                    </p>
                  </div>
                )}

                <div className="flex items-start space-x-3 pt-4">
                  <input
                    type="checkbox"
                    id="holdsEnabled"
                    name="holdsEnabled"
                    checked={formData.holdsEnabled}
                    onChange={(e) => setFormData({ ...formData, holdsEnabled: e.target.checked })}
                    className="mt-1 w-4 h-4 text-amber-600 focus:ring-amber-500 border-warm-300 rounded cursor-pointer"
                  />
                  <label htmlFor="holdsEnabled" className="cursor-pointer flex flex-col">
                    <span className="text-sm font-medium text-warm-700 dark:text-gray-300">
                      Allow item holds for this sale
                    </span>
                    <span className="text-xs text-warm-600 dark:text-gray-400 mt-1">
                      Shoppers can reserve items for pickup. Holds expire automatically.
                    </span>
                  </label>
                </div>

                {/* Feature #397: Crew Invasion: group discount opt-in */}
                <div className="flex items-start space-x-3 pt-4">
                  <input
                    type="checkbox"
                    id="crewInvasionEnabled"
                    name="crewInvasionEnabled"
                    checked={formData.crewInvasionEnabled}
                    onChange={(e) => setFormData({ ...formData, crewInvasionEnabled: e.target.checked })}
                    className="mt-1 w-4 h-4 text-amber-600 focus:ring-amber-500 border-warm-300 rounded cursor-pointer"
                  />
                  <label htmlFor="crewInvasionEnabled" className="cursor-pointer flex flex-col">
                    <span className="text-sm font-medium text-warm-700 dark:text-gray-300">
                      Enable Crew Invasion (group discount)
                    </span>
                    <span className="text-xs text-warm-600 dark:text-gray-400 mt-1">
                      When 4 or more members of the same crew hold items at this sale at the same time, those shoppers earn bonus XP and the crew gets 10% off its held items at this sale. Each crew member gets one use of the discount, it lasts 45 minutes, and it is applied automatically when you invoice a crew member&apos;s held items. It comes off your item prices, and the platform fee is charged on the discounted price.
                    </span>
                  </label>
                </div>

                {/* BUYER'S PREMIUM INPUT REMOVED (2026-08-17, Patrick-authorized) — see
                    create-sale.tsx for the full rationale. The premium is FindA.Sale revenue and
                    is locked at the platform rate; the organizer's control over it is gone.
                    "Cover the buyer's premium" below is UNAFFECTED and still works. */}
                {formData.saleType === 'AUCTION' && (
                  <p className="pt-4 text-xs text-warm-600 dark:text-gray-400">
                    Winning bidders pay a {AUCTION_BUYER_PREMIUM_LABEL} buyer&apos;s premium on top
                    of their bid. It is set by FindA.Sale and does not come out of your payout.
                  </p>
                )}

                {/* S696 Wave 2: Cover the Fee: AUCTION only */}
                {formData.saleType === 'AUCTION' && (
                  <div className="flex items-start space-x-3 pt-4">
                    <input
                      type="checkbox"
                      id="coversFee"
                      name="coversFee"
                      checked={formData.coversFee}
                      onChange={(e) => setFormData({ ...formData, coversFee: e.target.checked })}
                      className="mt-1 w-4 h-4 text-amber-600 focus:ring-amber-500 border-warm-300 rounded cursor-pointer"
                    />
                    <label htmlFor="coversFee" className="cursor-pointer flex flex-col">
                      <span className="text-sm font-medium text-warm-700 dark:text-gray-300">
                        Cover the buyer&apos;s premium
                      </span>
                      <span className="text-xs text-warm-600 dark:text-gray-400 mt-1">
                        Winning bidders normally pay the buyer&apos;s premium set above on top of their bid. Turn this on and you absorb it instead, so the winner pays exactly what they bid. At the standard 5%, a $200 winning bid charges the buyer $200 rather than $210, and the $10 premium comes out of your payout. Your platform fee is separate and does not change. Useful for charity auctions.
                      </span>
                    </label>
                  </div>
                )}
              </div>
            </div>

            {/* S696 Wave 2: Safety Notes */}
            <div className="border-t border-warm-300 dark:border-gray-600 pt-6 mt-6">
              <label htmlFor="safetyNotes" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-1">
                Safety & Entry Notes <span className="text-warm-600 dark:text-gray-400 font-normal">(optional)</span>
              </label>
              <p className="text-sm text-warm-600 dark:text-gray-400 mb-3">
                Share any safety, parking, or entry details shoppers should know. Displayed prominently on your sale page.
              </p>
              <textarea
                id="safetyNotes"
                name="safetyNotes"
                value={formData.safetyNotes}
                onChange={(e) => setFormData(prev => ({ ...prev, safetyNotes: e.target.value }))}
                placeholder="e.g., Please wear closed-toe shoes. No strollers on upper floor. Parking available on street."
                rows={3}
                maxLength={1000}
                className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-700 text-warm-900 dark:text-gray-100 placeholder-warm-400 dark:placeholder-gray-500 focus:ring-2 focus:ring-amber-500 focus:border-transparent"
              />
              <p className="text-xs text-warm-600 dark:text-gray-400 mt-1 text-right">{formData.safetyNotes.length}/1000</p>
            </div>

            {/* Feature #411: Dorm Dash Phase 2: dorm-specific fields */}
            {formData.saleType === 'DORM_DASH' && (
              <div className="border-t border-warm-300 dark:border-gray-600 pt-6 mt-6">
                <h3 className="text-sm font-medium text-warm-700 dark:text-gray-300 mb-4">Dorm Dash Details</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="dormBuilding" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-1">
                      Dorm Building <span className="text-warm-600 dark:text-gray-400 font-normal">(optional)</span>
                    </label>
                    <input
                      type="text"
                      id="dormBuilding"
                      name="dormBuilding"
                      value={formData.dormBuilding}
                      onChange={(e) => setFormData(prev => ({ ...prev, dormBuilding: e.target.value }))}
                      placeholder="e.g., North Hall"
                      maxLength={200}
                      className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-700 text-warm-900 dark:text-gray-100 placeholder-warm-400 dark:placeholder-gray-500 focus:ring-2 focus:ring-amber-500 focus:border-transparent"
                    />
                  </div>
                  <div>
                    <label htmlFor="moveOutDate" className="block text-sm font-medium text-warm-700 dark:text-gray-300 mb-1">
                      Move-Out Deadline <span className="text-warm-600 dark:text-gray-400 font-normal">(optional)</span>
                    </label>
                    <input
                      type="date"
                      id="moveOutDate"
                      name="moveOutDate"
                      value={formData.moveOutDate}
                      onChange={(e) => setFormData(prev => ({ ...prev, moveOutDate: e.target.value }))}
                      className="w-full px-3 py-2 border border-warm-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-700 text-warm-900 dark:text-gray-100 focus:ring-2 focus:ring-amber-500 focus:border-transparent"
                    />
                    <p className="text-xs text-warm-600 dark:text-gray-400 mt-1">When you must be out. Shoppers see urgency</p>
                  </div>
                </div>
              </div>
            )}

            {/* S696 Wave 2: Sale Floor Map: managed via item room tags */}
            <div className="border-t border-warm-300 dark:border-gray-600 pt-6 mt-6">
              <h3 className="text-sm font-medium text-warm-700 dark:text-gray-300 mb-1">Sale Floor Map</h3>
              <p className="text-sm text-warm-600 dark:text-gray-400 mb-3">
                A visual room-by-room guide is automatically generated for shoppers when your items have room labels (e.g., "Living Room", "Garage"). Add or edit room labels on individual items.
              </p>
              <Link
                href={`/organizer/inventory?saleId=${id}`}
                className="inline-block text-sm font-semibold text-amber-600 hover:text-amber-700 hover:underline"
              >
                Manage Item Room Labels →
              </Link>
            </div>

            {/* S696 Wave 2: Bundle Pricing: managed in add-items */}
            <div className="border-t border-warm-300 dark:border-gray-600 pt-6 mt-6">
              <h3 className="text-sm font-medium text-warm-700 dark:text-gray-300 mb-1">Bundle Pricing</h3>
              <p className="text-sm text-warm-600 dark:text-gray-400 mb-3">
                Group items together and offer them at a fixed bundle price. Bundles are created and managed from the Add Items page.
              </p>
              <Link
                href={`/organizer/add-items/${id}`}
                className="inline-block text-sm font-semibold text-amber-600 hover:text-amber-700 hover:underline"
              >
                Manage Bundles in Add Items →
              </Link>
            </div>

            {/* S696 Wave 2: Donation Kit: managed via settlement */}
            <div className="border-t border-warm-300 dark:border-gray-600 pt-6 mt-6">
              <h3 className="text-sm font-medium text-warm-700 dark:text-gray-300 mb-1">Donation Kit</h3>
              <p className="text-sm text-warm-600 dark:text-gray-400 mb-3">
                Donate unsold items to charity and generate a tax receipt PDF. Available after your sale ends from the settlement page.
              </p>
              <Link
                href={`/organizer/settlement/${id}`}
                className="inline-block text-sm font-semibold text-amber-600 hover:text-amber-700 hover:underline"
              >
                Go to Settlement &amp; Donation →
              </Link>
            </div>

            {/* Feature #85: Treasure Hunt QR Manager */}
            <TreasureHuntQRManager
              saleId={id as string}
              enabled={formData.treasureHuntEnabled}
              onEnabledChange={(enabled) =>
                setFormData({ ...formData, treasureHuntEnabled: enabled })
              }
            />

            {/* Pickup Scheduling Section */}
            {id && <div className="mt-4"><PickupSlotManager saleId={id as string} /></div>}

            <button
              type="submit"
              disabled={updateMutation.isPending}
              className="w-full bg-amber-600 hover:bg-amber-700 text-white font-bold py-2 px-4 rounded-lg disabled:opacity-50"
            >
              {updateMutation.isPending ? 'Saving...' : 'Save Changes'}
            </button>
          </form>
        </div>
      </div>

      <ConfirmDialog
        isOpen={confirmState.open}
        title={confirmState.title}
        message={confirmState.message}
        variant={confirmState.variant || 'default'}
        onConfirm={() => confirmState.onConfirm()}
        onCancel={() => {
          setConfirmState(s => ({ ...s, open: false }));
          setIsTogglingStatus(false);
          setIsDeleting(false);
        }}
      />
    </>
  );
};

export default EditSalePage;
