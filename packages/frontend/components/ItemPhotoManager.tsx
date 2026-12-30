/**
 * ItemPhotoManager (Phase 16: Advanced photo pipeline)
 *
 * Organizer-facing component for managing photos on an item:
 * - Upload new photos (via /api/upload/item-photo → /api/items/:id/photos)
 * - Remove individual photos
 * - Reorder photos (first = cover photo shown on item cards)
 */

import React, { useState, useRef, useEffect } from 'react';
import api from '../lib/api';
import { getThumbnailUrl } from '../lib/imageUtils';
import { inTurn, removePhotoPath } from '../lib/personCheck/takeBack';

interface ItemPhotoManagerProps {
  itemId: string;
  initialPhotos: string[];
  onPhotosChange?: (photos: string[]) => void;
  /** Replaces the default "+ Add Photos" button in the header when provided */
  headerActions?: React.ReactNode;
}

const ItemPhotoManager: React.FC<ItemPhotoManagerProps> = ({
  itemId,
  initialPhotos,
  onPhotosChange,
  headerActions,
}) => {
  const [photos, setPhotos] = useState<string[]>(initialPhotos);
  const [uploading, setUploading] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  // Sync local photos state when parent updates initialPhotos (e.g. after inline camera save + query refetch)
  const initialPhotosKey = initialPhotos.join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setPhotos(initialPhotos); }, [initialPhotosKey]);

  // Close lightbox on Escape
  useEffect(() => {
    if (!lightboxUrl) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setLightboxUrl(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxUrl]);
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const syncPhotos = (newPhotos: string[]) => {
    setPhotos(newPhotos);
    onPhotosChange?.(newPhotos);
  };

  const MAX_FILE_SIZE_MB = 5;
  const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

  const handleUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;

    // Client-side file size validation
    const oversized = Array.from(files).filter((f) => f.size > MAX_FILE_SIZE_BYTES);
    if (oversized.length > 0) {
      setError(`Photos must be under ${MAX_FILE_SIZE_MB}MB. ${oversized.map((f) => f.name).join(', ')} ${oversized.length === 1 ? 'is' : 'are'} too large.`);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setUploading(true);
    setError('');
    try {
      let currentPhotos = photos;
      for (const file of Array.from(files)) {
        // Step 1: Upload to Cloudinary via the existing upload endpoint
        const formData = new FormData();
        // Field name must match upload.single('photo') on POST /api/upload/item-photo.
        // 'image' caused Multer "Unexpected field" error: backend expects 'photo'.
        formData.append('photo', file);
        const uploadRes = await api.post('/upload/item-photo', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        const url: string = uploadRes.data.url;

        // Step 2: Append URL to the item's photoUrls array
        const addRes = await inTurn(itemId, () => api.post(`/items/${itemId}/photos`, { url }));
        currentPhotos = addRes.data.photoUrls;
      }
      syncPhotos(currentPhotos);
    } catch (err: any) {
      const serverMsg = err?.response?.data?.error || err?.response?.data?.message;
      setError(serverMsg ? `Upload failed: ${serverMsg}` : 'Upload failed. Please try again.');
    } finally {
      setUploading(false);
      // Reset file input so the same file can be re-uploaded if needed
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDelete = async (index: number) => {
    const url = photos[index];
    setError('');
    try {
      const res = await inTurn(itemId, () => api.delete(removePhotoPath(itemId, index, url)));
      syncPhotos(res.data.photoUrls);
    } catch {
      setError('Failed to remove photo. Please try again.');
    }
  };

  const handleMove = async (index: number, direction: 'prev' | 'next') => {
    const swapIdx = direction === 'prev' ? index - 1 : index + 1;
    if (swapIdx < 0 || swapIdx >= photos.length) return;
    setError('');
    try {
      const newPhotos = [...photos];
      [newPhotos[index], newPhotos[swapIdx]] = [newPhotos[swapIdx], newPhotos[index]];
      const res = await inTurn(itemId, () => api.patch(`/items/${itemId}/photos/reorder`, { photoUrls: newPhotos }));
      syncPhotos(res.data.photoUrls);
    } catch {
      setError('Failed to reorder photos. Please try again.');
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <label className="block text-sm font-medium text-warm-700 dark:text-warm-200">
          Photos <span className="text-warm-600 dark:text-warm-300 font-normal">({photos.length})</span>
        </label>
        {headerActions ?? (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="text-sm bg-amber-600 hover:bg-amber-700 text-white font-semibold px-3 py-1.5 rounded-lg disabled:opacity-50 transition-colors"
          >
            {uploading ? 'Uploading\u2026' : '+ Add Photos'}
          </button>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => handleUpload(e.target.files)}
        />
      </div>

      {error && (
        <p className="text-red-700 dark:text-red-300 text-sm mb-3">{error}</p>
      )}

      {photos.length === 0 ? (
        <div
          role="button"
          tabIndex={0}
          className="border-2 border-dashed border-warm-300 rounded-lg p-8 text-center cursor-pointer hover:border-amber-400 transition-colors"
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => e.key === 'Enter' && fileInputRef.current?.click()}
        >
          <p className="text-warm-600 dark:text-warm-300 text-sm">No photos yet. Click to upload</p>
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-3">
          {photos.map((url, i) => (
            <div key={`${url}-${i}`} className="relative group rounded-lg overflow-hidden border border-warm-200">
              <img
                src={getThumbnailUrl(url) || url}
                alt={`Item photo ${i + 1}`}
                className="w-full aspect-square object-cover cursor-zoom-in"
                loading="lazy"
                onClick={() => setLightboxUrl(url)}
                onError={(e) => {
                  // Fallback to raw URL if transform failed (Cloudinary only)
                  const img = e.target as HTMLImageElement;
                  if (img.src !== url) img.src = url;
                }}
              />

              {/* Cover badge on first photo */}
              {i === 0 && (
                <span className="absolute top-1 left-1 bg-amber-600 text-white text-xs px-1.5 py-0.5 rounded font-semibold pointer-events-none">
                  Cover
                </span>
              )}

              {/* Delete button: top-right, always visible on mobile */}
              <button
                type="button"
                onClick={() => handleDelete(i)}
                className="absolute top-1 right-1 bg-red-500 hover:bg-red-600 text-white rounded-full w-6 h-6 flex items-center justify-center text-sm font-bold opacity-80 hover:opacity-100 transition-opacity"
                aria-label={`Remove photo ${i + 1}`}
              >
                ×
              </button>

              {/* Reorder arrows: bottom, always visible on mobile */}
              <div className="absolute bottom-1 left-1/2 -translate-x-1/2 flex gap-1 opacity-80 hover:opacity-100 transition-opacity">
                {i > 0 && (
                  <button
                    type="button"
                    onClick={() => handleMove(i, 'prev')}
                    className="bg-black/60 hover:bg-black/80 text-white rounded w-6 h-6 flex items-center justify-center text-xs focus:opacity-100"
                    aria-label="Move photo left"
                  >
                    ←
                  </button>
                )}
                {i < photos.length - 1 && (
                  <button
                    type="button"
                    onClick={() => handleMove(i, 'next')}
                    className="bg-black/60 hover:bg-black/80 text-white rounded w-6 h-6 flex items-center justify-center text-xs focus:opacity-100"
                    aria-label="Move photo right"
                  >
                    →
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <p className="text-xs text-warm-600 dark:text-warm-300 mt-2">
        First photo is the cover shown on item cards. Tap × to delete, ← → to reorder.
      </p>

      {/* Lightbox overlay */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setLightboxUrl(null)}
        >
          <button
            type="button"
            onClick={() => setLightboxUrl(null)}
            className="absolute top-4 right-4 text-white bg-black/50 hover:bg-black/80 rounded-full w-9 h-9 flex items-center justify-center text-xl font-bold transition-colors"
            aria-label="Close photo"
          >
            ×
          </button>
          <img
            src={lightboxUrl}
            alt="Full size photo"
            className="max-w-full max-h-full object-contain rounded-lg shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
};

export default ItemPhotoManager;
