import type { ReturnRequest } from '../components/ReturnRequestModal';

const BADGE = {
  yellow: 'bg-yellow-50 dark:bg-yellow-900/20 text-yellow-800 dark:text-yellow-200',
  green: 'bg-green-50 dark:bg-green-900/20 text-green-800 dark:text-green-200',
  red: 'bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200',
};
const REQUEST = {
  PENDING: { label: 'Return requested', className: BADGE.yellow },
  APPROVED: { label: 'Return approved', className: BADGE.green },
  DENIED: { label: 'Return declined', className: BADGE.red },
};

/**
 * What a shopper sees of a return, on the receipt and under Returns. Once the money is back or settled elsewhere that is all
 * there is to say: a request that nobody answered no longer waits for anyone.
 */
export function shopperReturnStatus(request: ReturnRequest['status'], purchase: string) {
  if (purchase === 'REFUNDED') return { label: 'Refunded', className: BADGE.green, settled: true };
  if (purchase === 'REFUNDING') return { label: 'Refund on its way', className: BADGE.yellow, settled: true };
  if (purchase === 'DISPUTED') return { label: 'Disputed with your bank', className: BADGE.yellow, settled: true };
  if (purchase === 'DISPUTE_LOST') return { label: 'Returned by your bank', className: BADGE.green, settled: true };
  return { ...REQUEST[request], settled: false };
}
