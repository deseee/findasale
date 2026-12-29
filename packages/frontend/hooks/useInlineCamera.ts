/**
 * The camera that opens over the review page and the item editor. It only ever adds photos to an item that exists.
 */
import { useEffect, useRef, useState } from 'react';
import type { RapidItem } from '../components/RapidCapture';
import type { CameraPhoto } from '../lib/cameraCaptures';
import { useCameraCaptures } from './useCameraCaptures';
import type { PersonCheck } from './usePersonCheck';

interface InlineCameraOptions {
  saleId: string | null | undefined;
  personCheck: PersonCheck;
  /** The item on the server has other photos than before. */
  onPhotosChanged: () => void;
}

export function useInlineCamera({ saleId, personCheck, onPhotosChanged }: InlineCameraOptions) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<RapidItem[]>([]);
  const opened = useRef(0);

  const changePhotos = (itemId: string | null, change: (urls: string[]) => string[]) => {
    setItems((prev) => prev.map((i) => (i.id === itemId ? { ...i, photoUrls: change(i.photoUrls || []) } : i)));
    onPhotosChanged();
  };
  const { captures, retake } = useCameraCaptures({
    saleId,
    personCheck,
    onPhotoAdded: (item, shot) => changePhotos(item.itemId, (urls) => [...urls, shot.url!]),
    onPhotoRemoved: (itemId, url) => changePhotos(itemId, (urls) => urls.filter((u) => u !== url)),
  });

  // Intercept mobile swipe-back so it closes the camera instead of navigating away
  useEffect(() => {
    if (!open) return;
    const closedByBack = { current: false };
    window.history.pushState({ inlineCameraOpen: true }, '');
    const handlePopState = () => {
      closedByBack.current = true;
      setOpen(false);
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (!closedByBack.current) window.history.back();
    };
  }, [open]);

  return {
    captures,
    retake,
    open,
    setOpen,
    /** What the camera shows at the bottom: the item, and its photos that are not saved yet. */
    strip: captures.strip(items) as RapidItem[],
    start: (item: { id: string; title?: string; photoUrls?: string[] }) => {
      opened.current += 1;
      setItems([
        {
          id: item.id,
          thumbnailUrl: item.photoUrls?.[0],
          draftStatus: 'PENDING_REVIEW',
          title: item.title,
          photoUrls: item.photoUrls || [],
        },
      ]);
      setOpen(true);
    },
    add: (itemId: string, photo: CameraPhoto) => void captures.add([photo], itemId),
    /** Saves the photos and closes the camera when they are done. After a Retake it stays open for the new shot. */
    save: async (itemId: string, photos: CameraPhoto[]) => {
      const session = opened.current;
      const { shots } = captures.add(photos, itemId);
      await Promise.all(shots.map((s) => s.decided));
      if (session === opened.current && !shots.some((s) => s.askedBack)) setOpen(false);
    },
    /** A tap on a photo in the strip. A failed one goes up again; if that can't help, the page has the way out. */
    tapUnsent: (id: string) => {
      if (id.startsWith('temp-') && captures.failed(id) && captures.retry() === 0) setOpen(false);
    },
  };
}
