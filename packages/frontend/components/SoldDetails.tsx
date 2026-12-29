/**
 * Where, when and for how much an item sold: one line per sale, each with a small inline edit.
 * Used by the Add Items list and the Inventory cards. Sales paid through FindA.Sale cannot be edited (the payment is the
 * record), so they show no Edit.
 */
import React, { useState } from 'react';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { useToast } from './ToastContext';
import {
  PICKABLE_CHANNELS, SalePatch, buildSalePatch, channelLabel, priceSourceText, saleChannelText, saleFormOf, canSplitSale, soldDateText, soldDayInput, soldPriceHint, soldPriceText, soldSummaryText, putBackText, undoneText,
  type ItemSaleRow, type ItemSoldInfo,
} from '../lib/soldDetails';

interface SoldDetailsProps {
  itemId: string;
  info: ItemSoldInfo;
  /** Item.price, named as the asking price when the sold price is not known. */
  askingPrice?: number | null;
  stockTotal?: number | null;
  className?: string;
}

const FIELD = 'w-full px-2 py-1.5 border border-warm-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-warm-900 dark:text-warm-100 rounded text-sm focus:ring-1 focus:ring-amber-500';
const QUIET_BUTTON = 'px-3 py-1.5 rounded border border-warm-300 dark:border-gray-600 text-sm text-warm-700 dark:text-warm-200 hover:bg-warm-100 dark:hover:bg-gray-700 disabled:opacity-50';
const MAIN_BUTTON = 'px-3 py-1.5 rounded bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold disabled:opacity-50';
const LINK_BUTTON = 'py-1 font-semibold text-amber-700 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200 underline underline-offset-2';

function refreshSoldLists(queryClient: QueryClient) {
  queryClient.invalidateQueries({ queryKey: ['items'] });
  queryClient.invalidateQueries({ queryKey: ['item-inventory'] });
  queryClient.invalidateQueries({ queryKey: ['off-platform-sales-log'] });
}
const LABEL = 'block text-xs font-medium text-warm-700 dark:text-warm-300 mb-1';

/** A returned copy that is broken or did not come back: out of stock for good, and not counted as a sale. */
function KeepOffButton({ itemId, sale }: { itemId: string; sale: ItemSaleRow }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const keepOff = useMutation({
    mutationFn: async () => (await api.post(`/items/${itemId}/sales/keep-off`, { key: sale.key })).data,
    onSuccess: () => {
      showToast('This copy stays off sale.', 'success');
      refreshSoldLists(queryClient);
    },
    onError: (err: any) => showToast(err?.response?.data?.message || 'Could not save this. Try again.', 'error'),
  });
  return (
    <button type="button" onClick={() => keepOff.mutate()} disabled={keepOff.isPending} className={`${LINK_BUTTON} disabled:opacity-50`}>
      {keepOff.isPending ? 'Saving...' : 'Not for sale'}
    </button>
  );
}

/** Asks before a sale that did not happen is taken off and its copy goes back on sale. */
function PutBackPrompt({ itemId, sale, onDone }: { itemId: string; sale: ItemSaleRow; onDone: () => void }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const putBack = useMutation({
    mutationFn: async () => (await api.delete(`/items/${itemId}/sales`, { data: { key: sale.key } })).data,
    onSuccess: () => {
      showToast(sale.canceled ? 'The copy is back in stock.' : 'Sale taken off. The copy is back in stock.', 'success');
      refreshSoldLists(queryClient);
      onDone();
    },
    onError: (err: any) => setError(err?.response?.data?.message || 'Could not take this sale off. Try again.'),
  });
  return (
    <div role="group" aria-label="Put this copy back on sale" className="mt-2 p-3 rounded-lg border border-warm-200 dark:border-gray-600 bg-warm-50 dark:bg-gray-900">
      <p className="text-sm text-warm-900 dark:text-warm-100">
        {sale.canceled
          ? 'Do you have this copy, and is it good to sell? It goes back in stock and your live listings are updated.'
          : 'Take this sale off the list and put the copy back in stock? Your live listings are updated too.'}
      </p>
      {error && <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{error}</p>}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" onClick={onDone} disabled={putBack.isPending} className={QUIET_BUTTON}>{sale.canceled ? 'Not yet' : 'Keep the sale'}</button>
        <button type="button" onClick={() => { setError(null); putBack.mutate(); }} disabled={putBack.isPending} className={MAIN_BUTTON}>
          {putBack.isPending ? 'Putting back...' : 'Put back on sale'}
        </button>
      </div>
    </div>
  );
}

function SaleEditForm({ itemId, sale, askingPrice, onDone }: { itemId: string; sale: ItemSaleRow; askingPrice?: number | null; onDone: () => void }) {
  const { showToast } = useToast();
  const queryClient = useQueryClient();
  const [form, setForm] = useState(() => saleFormOf(sale));
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async (patch: SalePatch) => (await api.patch(`/items/${itemId}/sales`, patch)).data,
    onSuccess: () => {
      showToast('Sale details saved', 'success');
      refreshSoldLists(queryClient);
      onDone();
    },
    onError: (err: any) => setError(err?.response?.data?.message || 'Could not save the sale details. Try again.'),
  });

  const split = canSplitSale(sale);
  const about = Number(form.copies) || sale.quantity;
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const change = buildSalePatch(sale, form);
    if (!change) return onDone();
    if ('error' in change) return setError(change.error);
    setError(null);
    save.mutate(change.patch);
  };

  return (
    <form onSubmit={submit} className="mt-2 p-3 rounded-lg border border-warm-200 dark:border-gray-600 bg-warm-50 dark:bg-gray-900">
      <div className={`grid grid-cols-1 gap-3 ${split ? 'sm:grid-cols-4' : 'sm:grid-cols-3'}`}>
        {split && (
          <label>
            <span className={LABEL}>{`How many of the ${sale.quantity}`}</span>
            <input type="number" inputMode="numeric" step="1" min="1" max={sale.quantity} value={form.copies} onChange={(e) => setForm({ ...form, copies: e.target.value })} className={FIELD} />
          </label>
        )}
        <label>
          <span className={LABEL}>Marketplace</span>
          <select value={form.channel} onChange={(e) => setForm({ ...form, channel: e.target.value })} className={FIELD}>
            <option value="">{sale.channel === 'OFF_PLATFORM' ? channelLabel('OFF_PLATFORM') : 'Not recorded'}</option>
            {PICKABLE_CHANNELS.map((c) => (
              <option key={c} value={c}>{channelLabel(c)}</option>
            ))}
          </select>
        </label>
        <label>
          <span className={LABEL}>Sold date</span>
          <input type="date" value={form.day} max={soldDayInput(new Date().toISOString())} onChange={(e) => setForm({ ...form, day: e.target.value })} className={`${FIELD} dark:[color-scheme:dark]`} />
        </label>
        <label>
          <span className={LABEL}>{about > 1 ? `Sold price for all ${about} ($)` : 'Sold price ($)'}</span>
          <input type="number" inputMode="decimal" step="0.01" min="0" placeholder={soldPriceHint(sale, askingPrice)} value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} className={FIELD} />
        </label>
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{error}</p>}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" onClick={onDone} disabled={save.isPending} className={QUIET_BUTTON}>
          Cancel
        </button>
        <button type="submit" disabled={save.isPending} className={MAIN_BUTTON}>
          {save.isPending ? 'Saving...' : 'Save'}
        </button>
      </div>
    </form>
  );
}

const SoldDetails: React.FC<SoldDetailsProps> = ({ itemId, info, askingPrice, stockTotal, className = '' }) => {
  const [editing, setEditing] = useState<string | null>(null);
  const [puttingBack, setPuttingBack] = useState<string | null>(null);
  const summary = soldSummaryText(info, stockTotal);
  // The list row and the inventory card open the item when clicked or on Enter; nothing in here should.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <div className={`text-xs text-warm-700 dark:text-warm-300 ${className}`} onClick={stop} onKeyDown={stop} data-testid="sold-details">
      {summary && <p className="mb-1 font-semibold">{summary}</p>}
      <ul className="space-y-1">
        {info.sales.map((sale) => (
          <li key={sale.key}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span className="font-semibold text-warm-900 dark:text-warm-100">{saleChannelText(sale)}</span>
              {sale.quantity > 1 && <span>{sale.quantity} copies</span>}
              <span>{soldDateText(sale)}</span>
              {sale.canceled ? (
                <span className="font-semibold text-red-700 dark:text-red-300">{undoneText(sale)}</span>
              ) : (
                <span>
                  {soldPriceText(sale, askingPrice)}
                  {priceSourceText(sale) && <span className="text-warm-500 dark:text-warm-400"> ({priceSourceText(sale)})</span>}
                </span>
              )}
              {sale.editable && !sale.canceled && editing !== sale.key && (
                <button
                  type="button"
                  onClick={() => { setPuttingBack(null); setEditing(sale.key); }}
                  aria-label="Edit where, when and for how much it sold"
                  className={LINK_BUTTON}
                >
                  Edit
                </button>
              )}
              {sale.editable && sale.quantity === 1 && puttingBack !== sale.key && (
                <button type="button" onClick={() => { setEditing(null); setPuttingBack(sale.key); }} className={LINK_BUTTON}>
                  {sale.canceled ? 'Put back on sale' : "Didn't sell"}
                </button>
              )}
              {sale.undone && !sale.undone.notForSale && <KeepOffButton itemId={itemId} sale={sale} />}
            </div>
            {sale.undone?.note && <p>The buyer wrote: &ldquo;{sale.undone.note}&rdquo;</p>}
            {editing === sale.key && <SaleEditForm itemId={itemId} sale={sale} askingPrice={askingPrice} onDone={() => setEditing(null)} />}
            {puttingBack === sale.key && <PutBackPrompt itemId={itemId} sale={sale} onDone={() => setPuttingBack(null)} />}
          </li>
        ))}
        {info.putBack?.map((b) => <li key={b.key}>{putBackText(b)}</li>)}
      </ul>
    </div>
  );
};

export default SoldDetails;
