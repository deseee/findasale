/**
 * SaleCoverPhotoManager
 *
 * Organizer-facing component for the photos of a sale on edit-sale:
 * - Upload a new cover photo
 * - View current cover photo (if set)
 * - Remove the cover photo (the next photo of the sale becomes the cover)
 * - View and remove the other photos of the sale, from create-sale
 * - Max 5MB file size
 *
 * Simpler than ItemPhotoManager — uploads only the first photo (no reordering). Every change is saved at once, on top of the
 * photos the sale has by then (lib/salePhotos.ts).
 */

import React, { useState, useRef } from 'react';
import api from '../lib/api';
import { getThumbnailUrl } from '../lib/imageUtils';
import { changeCover, removePhoto } from '../lib/salePhotos';

/** The touch target is 44px, around a smaller circle. With a mouse it shows on hover; a phone has no hover, so it always shows there. */
const RemoveButton: React.FC<{ label: string; disabled: boolean; onClick: () => void }> = ({ label, disabled, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="group/remove absolute top-0 right-0 w-11 h-11 flex items-center justify-center can-hover:opacity-0 can-hover:group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-50 transition-opacity"
    aria-label={label}
  >
    <span aria-hidden="true" className="w-8 h-8 rounded-full bg-red-600 group-hover/remove:bg-red-700 text-white flex items-center justify-center text-lg font-bold leading-none shadow">
      ×
    </span>
  </button>
);

interface SaleCoverPhotoManagerProps {
  saleId: string;
  /** The photos of the sale. The first one is the cover. */
  photoUrls: string[];
  onPhotosChange: (photoUrls: string[]) => void;
}

const SaleCoverPhotoManager: React.FC<SaleCoverPhotoManagerProps> = ({
  saleId,
  photoUrls,
  onPhotosChange,
}) => {
  const photoUrl: string | undefined = photoUrls[0];
  const others = photoUrls.slice(1);
  const [uploading, setUploading] = useState(false);
  // One change at a time: each one is made to the photos the sale has at that moment.
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const MAX_FILE_SIZE_MB = 5;
  const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

  const handleUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;

    const file = files[0];

    // Client-side file size validation
    if (file.size > MAX_FILE_SIZE_BYTES) {
      setError(`Photo must be under ${MAX_FILE_SIZE_MB}MB. ${file.name} is too large.`);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    setUploading(true);
    setError('');
    try {
      // Step 1: Upload to Cloudinary via the existing upload endpoint
      const formData = new FormData();
      formData.append('photo', file);
      const uploadRes = await api.post('/upload/item-photo', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      const url: string = uploadRes.data.url;

      // Step 2: The cover is the first of the sale's photos
      onPhotosChange(await changeCover(api, saleId, photoUrl, url));
    } catch (err: any) {
      const serverMsg = err?.response?.data?.error || err?.response?.data?.message;
      setError(serverMsg ? `Upload failed: ${serverMsg}` : 'Upload failed. Please try again.');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemove = async (url: string) => {
    setError('');
    setRemoving(true);
    try {
      onPhotosChange(await removePhoto(api, saleId, url));
    } catch {
      setError('Failed to remove photo. Please try again.');
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <label className="block text-sm font-medium text-warm-700 dark:text-gray-300">
          Sale Cover Photo
        </label>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading || removing}
          className="text-sm bg-amber-600 hover:bg-amber-700 text-white font-semibold px-3 py-1.5 rounded-lg disabled:opacity-50 transition-colors"
        >
          {uploading ? 'Uploading…' : (photoUrl ? 'Change Photo' : '+ Upload Photo')}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => handleUpload(e.target.files)}
        />
      </div>

      {error && (
        <p className="text-red-500 text-sm mb-3">{error}</p>
      )}

      {photoUrl ? (
        <div className="relative group rounded-lg overflow-hidden border border-warm-200 dark:border-gray-600 max-w-sm">
          <img
            src={getThumbnailUrl(photoUrl) || photoUrl}
            alt="Sale cover photo"
            className="w-full aspect-video object-cover"
            loading="lazy"
            referrerPolicy="no-referrer"
          />
          <RemoveButton label="Remove cover photo" disabled={uploading || removing} onClick={() => handleRemove(photoUrl)} />
        </div>
      ) : (
        <div
          role="button"
          tabIndex={0}
          className="border-2 border-dashed border-warm-300 dark:border-gray-600 rounded-lg p-8 text-center cursor-pointer hover:border-amber-400 dark:hover:border-amber-500 transition-colors max-w-sm"
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => e.key === 'Enter' && fileInputRef.current?.click()}
        >
          <p className="text-warm-600 dark:text-gray-400 text-sm">Click to upload a cover photo</p>
          <p className="text-xs text-warm-600 dark:text-gray-400 mt-1">JPG, PNG, WebP • Max 5MB</p>
        </div>
      )}

      <p className="text-xs text-warm-600 dark:text-gray-400 mt-2">
        This photo is displayed as the sale thumbnail on shopping pages and search results.
        {others.length > 0 && ` The sale's ${others.length === 1 ? 'other photo stays' : `${others.length} other photos stay`} when you change it. Without a cover, the next one is used.`}
      </p>

      {others.length > 0 && (
        <div className="mt-4 max-w-sm">
          <h3 className="text-sm font-medium text-warm-700 dark:text-gray-300 mb-2">Other photos</h3>
          <ul className="grid grid-cols-3 gap-2">
            {others.map((url, i) => (
              <li key={url} className="relative group rounded-lg overflow-hidden border border-warm-200 dark:border-gray-600">
                <img
                  src={getThumbnailUrl(url) || url}
                  alt={`Sale photo ${i + 2}`}
                  className="w-full aspect-square object-cover"
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
                <RemoveButton label={`Remove photo ${i + 2}`} disabled={uploading || removing} onClick={() => handleRemove(url)} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
};

export default SaleCoverPhotoManager;
