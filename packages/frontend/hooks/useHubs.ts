/**
 * Feature #40+#44: Sale Hubs & Neighborhood Sale Day
 * React Query hooks for hub operations
 *
 * ---------------------------------------------------------------------------
 * PARKED, NOT DEAD (recorded 2026-07-28, Patrick decision: KEEP AND DOCUMENT)
 * ---------------------------------------------------------------------------
 * `useNearbyHubs` and `useHub` currently have ZERO callers in this repo. That is
 * intentional and must not be read as dead code:
 *
 *  - Their only callers were the public `/hubs` pages, deleted in commit
 *    `69b79dee` at S512.
 *  - `useHub(slug)` calls `GET /api/hubs/:slug`. That is exactly the public hub
 *    landing page named in the ADR-014 Target State table
 *    (`claude_docs/architecture/ADR-014-hubs-flea-market-repurpose.md:36`, was
 *    `:35` before the 2026-07-28 Amendment A header lines were added),
 *    backed by the LOCKED S436 entry at `claude_docs/decisions-log.md:94`.
 *    Amendment A (ADR-014:44) narrows that page to venue / event date / map /
 *    booth count / CONFIRMED-vendor names only.
 *  - Building that public landing page is now approved (ADR-014 amendment,
 *    2026-07-28). Deleting these hooks would mean rebuilding them within weeks.
 *
 * Do not remove either hook, and do not change its signature or return shape,
 * without first re-reading ADR-014.
 *
 * SEPARATE CASE: `useMyHubs` is still caller-free (the organizer hub list at
 * pages/organizer/hubs/index.tsx fetches with `api.get` directly). No decision
 * has been made about it — it is NOT covered by the "parked" ruling above.
 *
 * `useDeleteHub` is NO LONGER caller-free as of 2026-07-28: it is the mutation
 * behind the Close-this-market flow on pages/organizer/hubs/index.tsx.
 * ---------------------------------------------------------------------------
 */

import { useQuery, useMutation, QueryKey, UseQueryOptions } from '@tanstack/react-query';
import api from '../lib/api';
import { serverMessage } from '../lib/serverMessage';

export interface SaleHubInfo {
  id: string;
  name: string;
  slug: string;
  lat: number;
  lng: number;
  boothCount: number;
  organizerName?: string;
  saleDate?: string;
  eventName?: string;
}

/** A CONFIRMED vendor on the public hub page: booth number and name only (ADR-014 Amendment A). */
export interface HubVendor {
  boothNumber: string;
  vendorName: string;
}

/** The hub's published FLEA_MARKET sale; inventory is browsed on that sale's page. */
export interface HubLinkedSale {
  dateUnconfirmed?: boolean;
  id: string;
  title: string;
  startDate: string;
  endDate: string;
  saleTimeZone?: string;
  datesAreDayOnly?: boolean;
  isOngoing: boolean;
}

export interface SaleHubDetail extends SaleHubInfo {
  description?: string;
  // Venue details (2026-09-25) -- shown on the public mall page.
  address?: string;
  phone?: string;
  contactEmail?: string;
  hoursText?: string;
  // Roadmap #40a (2026-10-23): additive fields from GET /api/hubs/:slug. Optional so older responses still type-check.
  vendors?: HubVendor[];
  sale?: HubLinkedSale | null;
}

export interface NearbyHubsResponse {
  hubs: SaleHubInfo[];
  total: number;
  page: number;
  limit: number;
}

export interface HubDetailResponse {
  hub: SaleHubDetail;
}

/**
 * Fetch nearby hubs based on user location.
 *
 * PARKED — no callers since the public `/hubs` pages were deleted in `69b79dee`
 * (S512). Retained for the approved ADR-014 public hub landing work; see the
 * file header. Behavior and signature are frozen — do not "clean up".
 */
export const useNearbyHubs = (
  lat?: number,
  lng?: number,
  radiusKm: number = 10,
  page: number = 1,
  limit: number = 20,
  options?: Partial<UseQueryOptions<NearbyHubsResponse>>
) => {
  const queryKey: QueryKey = ['hubs', 'nearby', { lat, lng, radiusKm, page, limit }];

  return useQuery<NearbyHubsResponse>({
    queryKey,
    queryFn: async () => {
      const params = new URLSearchParams();
      if (lat && lng) {
        params.append('lat', lat.toString());
        params.append('lng', lng.toString());
        params.append('radiusKm', radiusKm.toString());
      }
      params.append('page', page.toString());
      params.append('limit', limit.toString());

      const response = await fetch(`/api/hubs?${params}`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to fetch nearby hubs');
      }

      return response.json();
    },
    enabled: lat !== undefined && lng !== undefined,
    staleTime: 5 * 60 * 1000, // 5 minutes
    ...options,
  });
};

/**
 * Fetch hub landing page data by slug (`GET /api/hubs/:slug`).
 *
 * PARKED — no callers since the public `/hubs` pages were deleted in `69b79dee`
 * (S512). This is the exact endpoint behind the public landing page in
 * ADR-014's Target State table (ADR-014:36, LOCKED via decisions-log.md:94),
 * which is now approved to be built. Behavior and signature are frozen.
 */
export const useHub = (slug: string, options?: Partial<UseQueryOptions<HubDetailResponse>>) => {
  const queryKey: QueryKey = ['hub', slug];

  return useQuery<HubDetailResponse>({
    queryKey,
    queryFn: async () => {
      const response = await fetch(`/api/hubs/${slug}`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });

      if (!response.ok) {
        // BUG FIX 2026-09-02 (found live-QA'ing the public Sale Hub page): hubController.getHub
        // returns { message: 'Hub not found' } on a 404 (see hubController.ts:146 et al), but this
        // read `error.error` (always undefined) and silently fell back to the generic
        // 'Failed to fetch hub' string -- so [slug].tsx's `notFound` check (which matches on
        // error.message === 'Hub not found') never matched, and a genuinely closed/nonexistent hub
        // always rendered the misleading "Something went wrong / try again" copy instead of the
        // correct "Market not found" copy. Fixed to read the real field.
        const error = await response.json();
        throw new Error(error.message || 'Failed to fetch hub');
      }

      return response.json();
    },
    enabled: !!slug,
    staleTime: 5 * 60 * 1000, // 5 minutes
    ...options,
  });
};

/**
 * Full detail for one of the organizer's own hubs, fetched by id (auth + ownership
 * checked server-side). Distinct from useHub(slug) above, which is the PUBLIC
 * by-slug landing-page endpoint -- reusing that here would leak inactive/private
 * hub data to non-owners and doesn't have the hubId the management page has.
 */
export interface MyHubDetail {
  id: string;
  name: string;
  slug: string;
  description?: string;
  lat: number;
  lng: number;
  // Venue details (2026-09-25) -- editable on manage.tsx.
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  phone?: string;
  contactEmail?: string;
  hoursText?: string;
  saleDate?: string;
  eventName?: string;
  isActive: boolean;
  createdAt: string;
  // Close-a-market safety counts, served by hubController.getMyHub. All optional so an
  // older API response renders as zero rather than NaN.
  awaitingConfirmationCount?: number;
  confirmedBoothCount?: number;
  openCartCount?: number;
  unfinishedPayoutCount?: number;
  canClose?: boolean;
}

export interface MyHubDetailResponse {
  hub: MyHubDetail;
}

export const useHubById = (hubId: string, options?: Partial<UseQueryOptions<MyHubDetailResponse>>) => {
  const queryKey: QueryKey = ['hubs', 'byId', hubId];

  return useQuery<MyHubDetailResponse>({
    queryKey,
    queryFn: async () => {
      const response = await fetch(`/api/organizer/hubs/${hubId}`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.message || 'Failed to fetch hub');
      }

      return response.json();
    },
    enabled: !!hubId,
    staleTime: 5 * 60 * 1000,
    ...options,
  });
};

/**
 * Fetch list of organizer's hubs
 */
export const useMyHubs = (options?: Partial<UseQueryOptions<{ hubs: SaleHubInfo[] }>>) => {
  const queryKey: QueryKey = ['hubs', 'my'];

  return useQuery<{ hubs: SaleHubInfo[] }>({
    queryKey,
    queryFn: async () => {
      const response = await fetch('/api/organizer/hubs', {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to fetch hubs');
      }

      return response.json();
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
    ...options,
  });
};

/**
 * Create a new hub
 */
export const useCreateHub = () => {
  return useMutation({
    mutationFn: async (data: {
      name: string;
      slug: string;
      description?: string;
      lat: number;
      lng: number;
      address?: string;
      city?: string;
      state?: string;
      zip?: string;
      phone?: string;
      contactEmail?: string;
      hoursText?: string;
    }) => {
      try {
        const response = await api.post('/organizer/hubs', data);
        return response.data;
      } catch (err: any) {
        throw new Error(serverMessage(err, 'Failed to create hub'));
      }
    },
  });
};

/**
 * Update an existing hub
 */
export const useUpdateHub = (hubId: string) => {
  return useMutation({
    mutationFn: async (data: {
      name?: string;
      description?: string;
      lat?: number;
      lng?: number;
      address?: string;
      city?: string;
      state?: string;
      zip?: string;
      phone?: string;
      contactEmail?: string;
      hoursText?: string;
    }) => {
      try {
        const response = await api.put(`/organizer/hubs/${hubId}`, data);
        return response.data;
      } catch (err: any) {
        throw new Error(serverMessage(err, 'Failed to update hub'));
      }
    },
  });
};

/**
 * Blockers the server reports when it refuses to close a hub (409 HUB_NOT_EMPTY).
 * Mirrors HubCloseBlockers in backend/src/controllers/hubController.ts.
 */
export interface HubCloseBlockers {
  confirmedBoothCount: number;
  awaitingConfirmationCount: number;
  openCartCount: number;
  unfinishedPayoutCount: number;
}

export interface HubMutationError extends Error {
  status?: number;
  code?: string;
  blockers?: HubCloseBlockers;
}

/**
 * Turn an axios error into an Error that still carries the HTTP status, the
 * server's `code`, and (for 409 HUB_NOT_EMPTY) the blocker counts.
 *
 * WHY THIS EXISTS: the previous body of useDeleteHub was
 * `throw new Error(err.response?.data?.message || 'Failed to delete hub')`,
 * which flattened every failure to one string. The Close-this-market UI has to
 * tell four different failures apart and say something different for each:
 * 409 HUB_NOT_EMPTY (name the vendors in the way), 403 TIER_REQUIRED (the page
 * shows an upgrade link), and 429 rate limiting. 403 GRACE_PERIOD_RESTRICTION is no
 * longer emitted by requireTier (2026-09-29); the page keeps a harmless branch for
 * it. With only a message
 * string the page could not do better than one generic red box.
 * The thrown value is still an Error, so nothing that only reads `.message`
 * changes behaviour.
 */
const asHubMutationError = (err: any, fallback: string): HubMutationError => {
  const wrapped: HubMutationError = new Error(serverMessage(err, err?.message || fallback));
  wrapped.status = err?.response?.status;
  wrapped.code = err?.response?.data?.code;
  wrapped.blockers = err?.response?.data?.blockers;
  return wrapped;
};

/**
 * Close a hub. This is a SOFT delete server-side: hubController.deleteHub sets
 * isActive: false and keeps every booth, cart transaction and payout row. It
 * returns 409 HUB_NOT_EMPTY when the hub still has confirmed or claimed booths,
 * an open register cart, or unfinished payouts. Pair with useReopenHub.
 */
export const useDeleteHub = (hubId: string) => {
  return useMutation({
    mutationFn: async () => {
      try {
        const response = await api.delete(`/organizer/hubs/${hubId}`);
        return response.data;
      } catch (err: any) {
        throw asHubMutationError(err, 'Failed to close market');
      }
    },
  });
};

/**
 * Reopen a hub that was closed (POST /api/organizer/hubs/:hubId/reopen).
 * Exists because deleteHub never erased anything, so "closed" must be undoable.
 */
export const useReopenHub = (hubId: string) => {
  return useMutation({
    mutationFn: async () => {
      try {
        const response = await api.post(`/organizer/hubs/${hubId}/reopen`);
        return response.data;
      } catch (err: any) {
        throw asHubMutationError(err, 'Failed to reopen market');
      }
    },
  });
};

/**
 * Set hub event date (Neighborhood Sale Day)
 */
export const useSetHubEvent = (hubId: string) => {
  return useMutation({
    mutationFn: async (data: { saleDate?: string; eventName?: string }) => {
      try {
        const response = await api.patch(`/organizer/hubs/${hubId}/event`, data);
        return response.data;
      } catch (err: any) {
        throw new Error(serverMessage(err, 'Failed to set hub event'));
      }
    },
  });
};
