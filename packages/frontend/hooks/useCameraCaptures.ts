/**
 * The photos taken with the in-page camera, on Add Items, the review page and the item editor. What happens to a photo
 * is decided in lib/cameraCaptures.ts; this connects it to the server, the page and the person check.
 */
import { useEffect, useReducer, useRef } from 'react';
import * as Sentry from '@sentry/nextjs';
import api, { postWithRetry } from '../lib/api';
import { CameraCaptures, CapturesIo, ItemShots, Shot } from '../lib/cameraCaptures';
import { makeCapturedItem } from '../lib/makeCapturedItem';
import { takeBackPhoto } from '../lib/personCheck/takeBack';
import { uploadErrorMessage } from '../lib/uploadErrorMessage';
import { useToast } from '../components/ToastContext';
import { useLeaveWarning } from './useLeaveWarning';
import type { PersonCheck } from './usePersonCheck';

const FORM = { headers: { 'Content-Type': 'multipart/form-data' } };

export interface CameraCapturesOptions {
  saleId: string | null | undefined;
  personCheck: PersonCheck;
  /** Left out: photos go up as they were taken, and nothing is asked about the lighting. */
  prepare?: CapturesIo['prepare'];
  canAsk?: () => boolean;
  isAddingTo?: (item: ItemShots) => boolean;
  onItemMade?: (item: ItemShots, shot: Shot) => void;
  onPhotoAdded: (item: ItemShots, shot: Shot) => void;
  /** Retake took a saved photo off its item. */
  onPhotoRemoved: (itemId: string, url: string, key: string) => void;
  /** Retake deleted the item, because the photo was all there was to it. */
  onItemDeleted?: (itemId: string) => void;
  /** An item that should have been deleted along with its photo could not be. */
  onDeleteFailed?: (itemId: string, photoUrl: string | null, err: any) => void;
  /** What to do next after a Retake. `itemId` is the item the photo was taken off, or null. */
  retakeHint?: (itemId: string | null) => string;
}

export function useCameraCaptures(options: CameraCapturesOptions) {
  const { showToast } = useToast();
  const [, changed] = useReducer((n: number) => n + 1, 0);
  const latest = useRef({ ...options, showToast });
  latest.current = { ...options, showToast };

  const made = useRef<CameraCaptures | null>(null);
  const captures = (made.current ??= new CameraCaptures(
    {
      prepare: async (photo, cover) =>
        latest.current.prepare ? latest.current.prepare(photo, cover) : { blob: photo, enhanced: false, tier: 1 },
      canAsk: () => latest.current.canAsk?.() ?? false,
      isAddingTo: (item) => latest.current.isAddingTo?.(item) ?? false,
      makeItem: async (shot, item) => {
        const fd = new FormData();
        fd.append('image', shot.blob!, 'rapidfire.jpg');
        fd.append('saleId', latest.current.saleId as string);
        fd.append('captureId', shot.id);
        fd.append('autoEnhanced', shot.enhanced ? 'true' : 'false');
        if (item.consignorId) fd.append('consignorId', item.consignorId);
        return makeCapturedItem(
          (path, form) => api.post(path, form, FORM),
          (path, form) => postWithRetry(path, form, FORM),
          fd
        );
      },
      upload: async (shot) => {
        const fd = new FormData();
        fd.append('photos', shot.blob!, 'capture.jpg');
        if (latest.current.saleId) fd.append('saleId', latest.current.saleId);
        const url = (await postWithRetry('/upload/sale-photos', fd, FORM)).data?.urls?.[0];
        if (!url) throw new Error('Upload failed');
        return url;
      },
      addToItem: async (itemId, url, maybeThere) => {
        const isThere = async () => ((await api.get(`/items/${itemId}/edit`)).data?.photoUrls ?? []).includes(url);
        if (maybeThere && (await isThere())) return;
        await postWithRetry(`/items/${itemId}/photos`, { url }, undefined, undefined, undefined, isThere);
      },
      findMade: async (shot) => {
        try {
          const sent = { saleId: latest.current.saleId, captureId: shot.id };
          const { data } = await api.post('/upload/rapidfire/take-back', sent);
          return data?.itemId ? data : null;
        } catch (err: any) {
          // An older server. It has no item with a captureId either.
          if (err?.response?.status === 404) return null;
          throw err;
        }
      },
      takeBack: (itemId, url, mayDelete) => takeBackPhoto(api, itemId, url, mayDelete),
      deleteItem: async (itemId, photoUrl) => {
        try {
          await api.delete(`/items/${itemId}`);
        } catch (err: any) {
          if (err?.response?.status !== 404) latest.current.onDeleteFailed?.(itemId, photoUrl ?? null, err);
        }
      },
      explain: uploadErrorMessage,
    },
    {
      changed,
      itemMade: (item, shot) => latest.current.onItemMade?.(item, shot),
      photoAdded: (item, shot) => latest.current.onPhotoAdded(item, shot),
      photoGone: (key) => latest.current.personCheck.forget(key),
      failed: (shots, reason, kept) => {
        const end = /[.!?]$/.test(reason) ? '' : '.';
        const one = shots.length === 1;
        // One that may be saved already is not for trying again: the page asks about it (components/UnsentPhotos).
        const how = made.current?.failed(shots[0].id)?.stopped ? ' until then.' : ': tap ⚠ or Try again.';
        latest.current.showToast(
          shots.every((s) => s.full)
            ? `${reason}${end} ${one ? 'The photo was' : `${shots.length} photos were`} not added.`
            : `Photo failed: ${reason}${kept ? `${end} ${one ? 'It is' : 'They are'} kept${how}` : ''}`,
          'error'
        );
      },
      error: (err: any, shot, item) => {
        // Sentry has the session replay and the real error; the toast alone says too little to find a cause.
        console.error('[camera] Photo upload failed:', err);
        Sentry.captureException(err, {
          tags: { feature: 'rapidfire-upload' },
          extra: {
            status: err?.response?.status,
            responseData: err?.response?.data,
            hasResponse: !!err?.response,
            captureId: shot.id,
            itemId: item.itemId,
          },
        });
      },
      itemWasDeleted: (count) =>
        latest.current.showToast(
          `That item was deleted, so ${count === 1 ? 'its photo was' : `${count} photos of it were`} not added.`,
          'info'
        ),
      leftBehind: () =>
        latest.current.showToast(
          "We couldn't check whether a photo you removed had been saved. Look for it in your items.",
          'error'
        ),
    }
  ));

  // Leaving the page is the last chance for photos that failed. Uploads carry on after the page is gone.
  useEffect(() => {
    captures.comeBack();
    const online = () => void captures.cleanUp();
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('online', online);
      captures.leave();
    };
  }, [captures]);
  useLeaveWarning(() => captures.busy());

  const retake = async (key: string) => {
    const hint = (itemId: string | null) => latest.current.retakeHint?.(itemId) ?? '';
    try {
      const done = await captures.retake(key);
      if (!done || done.do === 'nothing') return;
      if (done.do === 'stopped') {
        const later = done.later ? ' If it was saved already, it comes off as soon as you have a signal.' : '';
        latest.current.showToast(`Photo removed.${later || hint(null)}`, 'success');
        return;
      }
      if (done.do === 'deleteItem') latest.current.onItemDeleted?.(done.itemId);
      else latest.current.onPhotoRemoved(done.itemId, done.url, key);
      latest.current.showToast(`Photo removed.${hint(done.do === 'removePhoto' ? done.itemId : null)}`, 'success');
    } catch (err: any) {
      latest.current.showToast(
        err?.response?.data?.message || "That photo couldn't be removed. Open the item to delete it.",
        'error'
      );
    }
  };

  return { captures, retake };
}
