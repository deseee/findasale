import { useQuery } from '@tanstack/react-query';
import api from '../lib/api';

export interface TopPerformer {
  id: string;
  title: string;
  finalPrice: number;
  category: string | null;
  costBasis: number | null;
  profit: number | null;
  roi: number | null;
}

export interface CategoryBreakdown {
  category: string;
  total: number;
  sold: number;
  revenue: number;
}

export interface PricingInsights {
  averageAskingPrice: number;
  averageSalePrice: number;
  priceDropRate: number;
}

export interface Recommendation {
  text: string;
  type: 'positive' | 'warning' | 'neutral';
}

export interface FlipReport {
  saleId: string;
  saleTitle: string;
  saleType: string; // Feature #300
  saleStartDate: string;
  saleEndDate: string;
  saleTimeZone?: string;
  datesAreDayOnly?: boolean;
  sellThroughRate: number;
  totalRevenue: number;
  totalCostBasis: number;
  totalProfit: number;
  avgRoi: number | null;
  itemsWithCostBasis: number;
  itemsSold: number;
  itemsUnsold: number;
  topPerformers: TopPerformer[];
  unsoldItems: Array<{ id: string; title: string; askingPrice: number | null; category: string | null }>;
  categoryBreakdown: CategoryBreakdown[];
  pricingInsights: PricingInsights;
  recommendations: Recommendation[];
}

/**
 * Hook to fetch Flip Report for a sale
 * @param saleId - The ID of the sale to fetch report for (null skips fetch)
 * @returns { flipReport, isLoading, error }
 */
export function useFlipReport(saleId: string | null) {
  return useQuery<FlipReport>({
    queryKey: ['flipReport', saleId],
    queryFn: async () => {
      if (!saleId) throw new Error('saleId is required');
      const response = await api.get(`/flip-report/${saleId}`);
      return response.data;
    },
    enabled: !!saleId,
    // A 403 (plan does not include the Flip Report for this sale) is a final answer: show the upgrade card at once.
    retry: (failureCount, err: any) => err?.response?.status !== 403 && failureCount < 3,
    staleTime: 5 * 60 * 1000, // 5 minutes
    gcTime: 10 * 60 * 1000, // 10 minutes. Cache data longer to avoid skeletons on revisit
  });
}
