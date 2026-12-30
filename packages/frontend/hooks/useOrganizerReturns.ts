import { useQuery } from '@tanstack/react-query';
import api from '../lib/api';

export interface OrganizerReturn {
  id: number;
  reason: string;
  status: 'PENDING' | 'APPROVED' | 'DENIED';
  requestedAt: string;
  resolvedAt: string | null;
  itemTitle: string;
  saleTitle: string | null;
  buyerName: string;
  price: number;
  refunded: boolean;
  /** The purchase is on the Payouts page, where its Refund button is. */
  onPayouts: boolean;
}

export const ORGANIZER_RETURNS_KEY = ['organizer-returns'];

/** The return requests on the organizer's sales, for the Orders page and the count beside its link on the dashboard. */
export const useOrganizerReturns = (enabled: boolean) =>
  useQuery({
    queryKey: ORGANIZER_RETURNS_KEY,
    queryFn: async () => (await api.get('/returns/organizer')).data as { pendingCount: number; returnRequests: OrganizerReturn[] },
    enabled,
  });
