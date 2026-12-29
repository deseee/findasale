/**
 * "Retake" for the in-page camera on an existing item (item editor and review page): takes one photo back off
 * the item it was added to. These cameras only ever add to an item that exists, so the item itself is never deleted.
 */
import { useMemo, useRef } from 'react';
import api from '../lib/api';
import { useToast } from '../components/ToastContext';
import { PhotoLedger, takeBackPhoto } from '../lib/personCheck/takeBack';
import { useLeaveWarning } from './useLeaveWarning';
import type { PersonCheck } from './usePersonCheck';

export function useCameraRetake(personCheck: PersonCheck, onRemoved: (itemId: string, url: string) => void) {
  const { showToast } = useToast();
  const ledger = useRef(new PhotoLedger());
  const latest = useRef({ onRemoved, showToast });
  latest.current = { onRemoved, showToast };
  const { forget } = personCheck;
  useLeaveWarning(() => ledger.current.busy());

  return useMemo(
    () => ({
      /** Call for every photo of a batch before the first upload, so Retake knows the ones still waiting their turn. */
      start: (key: string, itemId: string) => ledger.current.start(key, itemId),
      /** Retake was tapped. Check before each step of the upload and stop there. */
      isAskedBack: (key: string) => ledger.current.isAskedBack(key),
      uploaded: (key: string, itemId: string, url: string) => {
        ledger.current.settle(key, { itemId, url, madeItem: false });
      },
      /** Call when the upload is finished either way; a photo that did not make it is not asked about. */
      over: (key: string) => {
        if (ledger.current.settle(key, null)) forget(key);
      },
      retake: async (key: string) => {
        ledger.current.askBack(key);
        const photo = await ledger.current.whereIs(key);
        if (!photo) {
          // Stopped before it reached the item.
          if (ledger.current.isAskedBack(key)) latest.current.showToast('Photo removed.', 'success');
          return;
        }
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
