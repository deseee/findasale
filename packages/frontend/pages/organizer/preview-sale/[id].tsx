/**
 * A draft the way shoppers will see it, for its owner. The sale's own address has no page before it is published: that one is
 * built once and served to everyone, so a draft must never be in it (getStaticProps in pages/sales/[id].tsx).
 * Nothing of the sale is in this page as it leaves the server. The browser asks the API for it with the owner's sign-in, and
 * anybody else gets the same 404 there as for a sale that doesn't exist.
 */
import { useEffect } from 'react';
import Head from 'next/head';
import { useRouter } from 'next/router';
import { useAuth } from '../../../components/AuthContext';
import SaleDetailPage from '../../sales/[id]';

export default function PreviewSalePage() {
  const router = useRouter();
  const { user, isLoading } = useAuth();

  useEffect(() => {
    if (router.isReady && !isLoading && !user) void router.replace(`/login?redirect=${encodeURIComponent(router.asPath)}`);
  }, [router, isLoading, user]);

  return (
    <>
      <Head>
        <title>Sale preview | FindA.Sale</title>
        <meta name="robots" content="noindex" />
      </Head>
      {user ? <SaleDetailPage preview noindex /> : <p className="min-h-screen p-8 text-center text-warm-900 dark:text-gray-100">Loading...</p>}
    </>
  );
}
