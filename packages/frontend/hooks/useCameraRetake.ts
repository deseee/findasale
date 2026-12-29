/**
 * "Retake" for the in-page camera on an existing item (item editor and review page): takes one photo back off
 * the item it was added to. These cameras only ever add to an item that exists, so the item itself is never deleted.
 */
import { useMemo, useRef } from 'react';
import api from '../lib/api';
import { useToast } from '../components/ToastContext';
import { PhotoLedger, takeBackPhoto } from '../lib/personCheck/takeBack';
import type { PersonCheck } from './usePersonCheck';

export function useCameraRetake(personCheck: PersonCheck, onRemoved: (itemId: string, url: string) => void) {
  const { showToast } = useToast();
  const ledger = useRef(new PhotoLedger());
  const latest = useRef({ onRemoved, showToast });
  latest.current = { onRemoved, showToast };
  const { forget } = personCheck;

  return useMemo(
    () => ({
      start: (key: string, itemId: string) => ledger.current.start(key, itemId),
      uploaded: (key: string, itemId: string, url: string) => {
        ledger.current.settle(key, { itemId, url, madeItem: false });
      },
      /** Call when the upload is finished either way; a photo that did not make it is not asked about. */
      over: (key: string) => {
        if (ledger.current.settle(key, null)) forget(key);
      },
      retake: async (key: string) => {
        const photo = await ledger.current.whereIs(key);
        if (!photo) return;
        try {
          const done = await takeBackPhoto(api, photo.itemId, photo.url, () => false);
          if (done.do === 'nothing') return;
          latest.current.onRemoved(photo.itemId, photo.url);
          latest.current.showToast('Photo removed.', 'success');
        } catch (err: any) {
          latest.current.showToast(
            err?.response?.data?.message || "That photo couldn't be removed. You can delete it from the item's photos.",
            'error'
          );
        }
      },
    }),
    [forget]
  );
}
