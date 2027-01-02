import { useEffect } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import Head from 'next/head';
import { useQuery } from '@tanstack/react-query';
import api from '../lib/api';
import { useAuth } from './AuthContext';

interface SaleSummary {
  id: string;
  title: string;
  status: string;
}

/**
 * The address without a sale in it (/organizer/label-composer, /organizer/trails), which the guides and the support
 * chat send organizers to. One draft or published sale goes straight to the tool; otherwise the organizer picks one.
 */
interface Props {
  heading: string;
  /** This page's own address, to come back to after signing in. */
  self: string;
  hrefFor: (saleId: string) => string;
}

const PickSaleFor = ({ heading, self, hrefFor }: Props) => {
  const router = useRouter();
  const { user, isLoading: authLoading } = useAuth();
  const isOrganizer =
    !!user && (!!user.roles?.includes('ORGANIZER') || user.role === 'ORGANIZER' || user.role === 'ADMIN');

  const { data, isError } = useQuery<SaleSummary[]>({
    queryKey: ['organizer-sales', user?.id],
    queryFn: async () => (await api.get('/sales/mine')).data.sales || [],
    enabled: !!user?.id && isOrganizer,
  });

  const open = data?.filter((s) => s.status === 'DRAFT' || s.status === 'PUBLISHED');
  const sales = open && open.length > 0 ? open : data;
  let target: string | null = null;
  if (!authLoading && !user) target = `/login?redirect=${self}`;
  else if (!authLoading && !isOrganizer) target = '/organizer/dashboard';
  else if (open?.length === 1) target = hrefFor(open[0].id);

  useEffect(() => {
    if (target) router.replace(target);
  }, [target, router]);

  return (
    <div className="min-h-screen bg-warm-50 dark:bg-gray-900 px-4 py-10">
      <Head>
        <title>{`${heading} - FindA.Sale`}</title>
      </Head>
      <main className="mx-auto max-w-lg">
        <h1 className="mb-2 text-2xl font-bold text-warm-900 dark:text-gray-100">{heading}</h1>
        {isError ? (
          <p className="text-warm-600 dark:text-gray-400">
            Your sales did not load. <Link href="/organizer/sales" className="underline">Open My Sales</Link>.
          </p>
        ) : target || !sales ? (
          <p role="status" className="text-warm-600 dark:text-gray-400">Loading your sales...</p>
        ) : sales.length === 0 ? (
          <p className="text-warm-600 dark:text-gray-400">
            You have no sales yet. <Link href="/organizer/create-sale" className="underline">Create a sale</Link> first.
          </p>
        ) : (
          <>
            <p className="mb-4 text-warm-600 dark:text-gray-400">Which sale?</p>
            <ul className="space-y-2">
              {sales.map((sale) => (
                <li key={sale.id}>
                  <Link
                    href={hrefFor(sale.id)}
                    className="block break-words rounded-lg border border-warm-200 bg-white p-4 font-medium text-warm-900 hover:border-amber-500 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100"
                  >
                    {sale.title}
                  </Link>
                </li>
              ))}
            </ul>
          </>
        )}
      </main>
    </div>
  );
};

export default PickSaleFor;
