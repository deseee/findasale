import Head from 'next/head';

/**
 * Shown by the city pages while the backend or its geocoder cannot answer. They send it with a 503 and no-store, so it
 * is never cached and never counts as "no sales here".
 */
export default function CityPageUnavailable({ cityName, cityState }: { cityName: string; cityState: string }) {
  return (
    <>
      <Head>
        <title>{`Sales in ${cityName}, ${cityState} | FindA.Sale`}</title>
        <meta name="robots" content="noindex, follow" />
      </Head>
      <main className="min-h-screen bg-white dark:bg-slate-900 flex items-center justify-center px-4">
        <div className="max-w-md text-center py-24">
          <h1 className="text-2xl font-semibold text-warm-900 dark:text-warm-100 mb-3">Temporarily unavailable</h1>
          <p className="text-warm-600 dark:text-warm-400">
            We couldn&apos;t load sales in {cityName}, {cityState} right now. Please try again shortly.
          </p>
        </div>
      </main>
    </>
  );
}
