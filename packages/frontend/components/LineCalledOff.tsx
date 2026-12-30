/**
 * What a shopper sees who is in the line of a sale that was deleted or cancelled: the sale is off, their place, and Leave.
 * On the sale's own page it stands in place of "Sale not found". The page is gone after a reload (visitors go to the
 * city page), so LineCalledOffNotice in the site layout shows the same thing at the top of whatever page they are on.
 */
import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useAuth } from './AuthContext';
import { useLinePlace } from '../hooks/useLinePlace';
import { isCalledOff, linePlaces, type LineState } from '../lib/linePlace';

interface CardProps {
  state: LineState;
  leaving: boolean;
  onLeave: () => void;
}

export const LineCalledOffCard: React.FC<CardProps> = ({ state, leaving, onLeave }) => (
  <section
    aria-label="Virtual line"
    className="w-full rounded-xl border border-amber-400 dark:border-amber-500 bg-amber-50 dark:bg-amber-900/30 p-4 flex flex-col sm:flex-row sm:items-center gap-3 text-left"
  >
    <div className="flex-1 min-w-0 text-amber-900 dark:text-amber-100" role="status">
      <p className="font-semibold break-words">
        {state.saleTitle ? `${state.saleTitle} was called off` : 'This sale was called off'}
      </p>
      <p className="text-sm">
        {state.position ? `You are #${state.position} in its line, but the line is over and nobody` : 'Its line is over and nobody'}{' '}
        will be called.{' '}
        <Link href="/" className="underline font-medium">
          Find another sale
        </Link>
      </p>
    </div>
    <button
      type="button"
      onClick={onLeave}
      disabled={leaving}
      className="w-full sm:w-auto min-h-[44px] px-4 rounded-lg border border-amber-700 dark:border-amber-400 text-amber-900 dark:text-amber-100 text-sm font-semibold hover:bg-amber-100 dark:hover:bg-amber-900/60 disabled:opacity-50"
    >
      {leaving ? 'Leaving…' : 'Leave Line'}
    </button>
  </section>
);

/** Whoever was reading further down the page would otherwise be left looking at an empty part of the one that took its place. */
const ScrollIntoView: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.scrollIntoView?.({ block: 'center' }), []);
  return <div ref={box}>{children}</div>;
};

/** The page that says a sale was called off, for anyone who is not in its line (or has just left it). */
export const SaleCalledOffPage: React.FC<{ heading?: string; text?: string }> = ({
  heading = 'This sale was called off',
  text = 'The organizer took it down, so it will not take place.',
}) => (
  <div className="min-h-screen flex items-center justify-center bg-warm-50 dark:bg-gray-900 px-4">
    <ScrollIntoView>
      <div className="text-center" role="status">
        <h1 className="text-3xl font-bold text-warm-900 dark:text-gray-100 mb-2">{heading}</h1>
        <p className="text-warm-600 dark:text-gray-400 mb-6">{text}</p>
        <Link href="/" className="text-amber-700 dark:text-amber-400 hover:underline font-medium">
          Find another sale
        </Link>
      </div>
    </ScrollIntoView>
  </div>
);

/** On the page of a sale that can't be found: the card for someone in its line, `children` for everyone else. */
export const LineOfMissingSale: React.FC<{ saleId: string; userId: string; children: React.ReactElement }> = ({
  saleId,
  userId,
  children,
}) => {
  const { data, isPending, leave } = useLinePlace(saleId, userId);
  if (isPending) return <div className="min-h-screen bg-warm-50 dark:bg-gray-900" aria-busy="true" />;
  if (data && isCalledOff(data)) {
    return (
      <div className="min-h-screen bg-warm-50 dark:bg-gray-900">
        <div className="max-w-2xl mx-auto px-4 py-12">
          <ScrollIntoView>
            <LineCalledOffCard state={data} leaving={leave.isPending} onLeave={() => leave.mutate()} />
          </ScrollIntoView>
        </div>
      </div>
    );
  }
  if (leave.isSuccess) return <SaleCalledOffPage heading="You left the line" text="This sale was called off." />;
  if (data?.saleDeleted) return <SaleCalledOffPage />;
  return children;
};

const NoticeForSale: React.FC<{ saleId: string; userId: string }> = ({ saleId, userId }) => {
  const { data, leave } = useLinePlace(saleId, userId, 60000);
  if (!data || !isCalledOff(data)) return null;
  return (
    <div className="max-w-4xl mx-auto px-4 pt-4">
      <LineCalledOffCard state={data} leaving={leave.isPending} onLeave={() => leave.mutate()} />
    </div>
  );
};

/** For the site layout. Asks the server only about lines this browser stands in, so for nearly everyone about none. */
const LineCalledOffNotice: React.FC = () => {
  const { user } = useAuth();
  const router = useRouter();
  const [saleIds, setSaleIds] = useState<string[]>([]);
  const userId = user?.id;

  useEffect(() => {
    setSaleIds(userId ? linePlaces(userId) : []);
  }, [userId, router.asPath]);

  if (!userId) return null;
  // The sale's own page says it itself
  const here = router.pathname === '/sales/[id]' ? router.query.id : null;
  return (
    <>
      {saleIds.filter((saleId) => saleId !== here).map((saleId) => (
        <NoticeForSale key={saleId} saleId={saleId} userId={userId} />
      ))}
    </>
  );
};

export default LineCalledOffNotice;
