/**
 * PreviewModal — Phase 3B item review overlay
 *
 * Full-screen overlay (mobile) / centered modal (desktop)
 * Shows large photo + AI tags with inline editing
 *
 * Fields: Title, Category, Condition, Description (truncated/expandable), Price (grayed)
 * Each field has pencil icon to edit inline
 *
 * Calls onSave with organizer edits when Done Reviewing is clicked
 * Saves via PATCH /api/items/:id
 */

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { useToast } from '../ToastContext';
import api from '../../lib/api';
import { CATEGORIES, CONDITIONS, CONDITION_LABELS } from '../../lib/itemConstants';
import VoiceTagButton from '../VoiceTagButton';

export interface PreviewModalProps {
  isOpen: boolean;
  item: {
    id: string;
    thumbnailUrl?: string;
    draftStatus: string;
    title?: string;
    category?: string;
    condition?: string;
    description?: string;
    aiErrorLog?: object;
    aiError?: string;
    aiConfidence?: number;
    price?: number;
  };
  onClose: () => void;
  onSave: (edits: {
    title?: string;
    category?: string;
    condition?: string;
    description?: string;
  }) => Promise<void>;
  // May be async: the modal closes only if it resolves, and stays open if it rejects.
  onDelete: (itemId: string) => void | Promise<void>;
  /** Says what Delete deletes: the item, with photos of it that are not uploaded yet, or only a photo. */
  deleteQuestion?: string;
  onRetake: (itemId: string) => void;
  // Re-run Smart tagging on this item's already-stored photos (no re-upload).
  // Optional so existing PreviewModal call sites (e.g. the quality
  // retake flow) that don't wire this up keep working unchanged.
  onReanalyze?: (itemId: string) => void;
  // Sends a photo that failed to upload again. Given only while the parent still holds that photo.
  onRetryUpload?: () => void;
  /** The photo that failed may be saved already, so it is not for trying again: the page asks about it. */
  maybeSaved?: boolean;
  // Parent (owns rapidItems state) tracks in-flight re-analyze per item and
  // passes the current item's loading state down.
  reanalyzing?: boolean;
  // Parent-tracked error message for the most recent re-analyze attempt on
  // this item, shown inline in the error banner below.
  reanalyzeError?: string | null;
}

const PreviewModal: React.FC<PreviewModalProps> = ({
  isOpen,
  item,
  onClose,
  onSave,
  onDelete,
  deleteQuestion = 'Delete this item? This cannot be undone.',
  onRetake,
  onReanalyze,
  onRetryUpload,
  maybeSaved = false,
  reanalyzing = false,
  reanalyzeError = null,
}) => {
  const { showToast } = useToast();
  const [edits, setEdits] = useState({
    title: item.title || '',
    category: item.category || '',
    condition: item.condition || '',
    description: item.description || '',
  });
  const [editingField, setEditingField] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [expandDescription, setExpandDescription] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fullItem, setFullItem] = useState<any>(null);
  const [imgFailed, setImgFailed] = useState(false);
  // Bug fix (2026-07-03): tapping a rapidfire thumbnail opens this modal ON TOP of the
  // still-live camera view (RapidCapture stays mounted underneath by design). The Delete
  // button used a native window.confirm(), which is a synchronous, JS-thread-blocking
  // browser dialog -- interrupting a live getUserMedia video stream with one of those is
  // a known trigger for the video element's render loop freezing (particularly on iOS
  // Safari) and not reliably resuming once dismissed, which matches exactly what was
  // reported: camera freezes on delete, only recoverable by exiting the camera entirely
  // (which tears down and re-creates the stream from scratch). Replacing it with a
  // normal React-rendered confirmation avoids ever blocking the main thread with a native
  // dialog while the camera is live.
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Fetch full item data when modal opens to ensure we have AI-analyzed fields
  useEffect(() => {
    if (!isOpen || !item.id || item.id.startsWith('temp-')) {
      setFullItem(null);
      setImgFailed(false);
      return;
    }

    setImgFailed(false);
    setLoading(true);
    api
      .get(`/items/${item.id}`)
      .then((res) => {
        const fetchedItem = res.data;
        setFullItem(fetchedItem);
        // Update edits with fetched data. Empty server fields keep what was already typed
        // (the id can change from temp- to real while the modal is open).
        setEdits((prev) => ({
          title: fetchedItem.title || prev.title,
          category: fetchedItem.category || prev.category,
          condition: fetchedItem.condition || prev.condition,
          description: fetchedItem.description || prev.description,
        }));
      })
      .catch((err) => {
        console.error('Failed to fetch full item data:', err);
        // Fallback to local state data
      })
      .finally(() => {
        setLoading(false);
      });
  }, [isOpen, item.id]);

  if (!isOpen) return null;

  const aiErrored = item.draftStatus === 'DRAFT' && !!(item.aiErrorLog || item.aiError);
  // Bug fix (2026-08-11): true when this item's create-item request never actually
  // succeeded server-side (still showing its local temp- placeholder id -- Sentry
  // FINDASALE-NEXTJS-T/V). Re-analyze/Full Edit/Retake below all target a real item
  // id and either 404 or silently no-op against a temp- id, so they're hidden for
  // this case in favor of the one action that's actually safe: Delete (footer).
  const isUnsavedTemp = item.id.startsWith('temp-');

  const handleSave = async () => {
    if (!edits.title.trim()) {
      showToast('Title is required', 'error');
      return;
    }
    setSaving(true);
    try {
      await onSave(edits);
      showToast('Item saved', 'success');
      onClose();
    } catch (error: any) {
      showToast(error.message || 'Failed to save item', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = () => {
    setShowDeleteConfirm(true);
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    try {
      await onDelete(item.id);
      onClose();
    } catch {
      // The parent already showed the error; keep the item open.
      setShowDeleteConfirm(false);
    } finally {
      setDeleting(false);
    }
  };

  // Closing mid-delete would let a late result act on a different preview.
  const requestClose = () => {
    if (!deleting) onClose();
  };

  const handleVoiceExtraction = (result: {
    name: string;
    tags: string[];
    category: string;
    estimatedPrice?: number;
  }) => {
    // Determine if we should overwrite based on AI confidence
    const confidence = fullItem?.aiConfidence ?? 0.5;
    const shouldOverwrite = confidence < 0.6;

    // Populate title if extracted name is non-empty and we should overwrite
    if (result.name) {
      if (!edits.title || shouldOverwrite) {
        setEdits((prev) => ({ ...prev, title: result.name }));
      }
    }

    // Populate category if valid and non-empty
    if (result.category && CATEGORIES.includes(result.category as typeof CATEGORIES[number])) {
      if (!edits.category || shouldOverwrite) {
        setEdits((prev) => ({ ...prev, category: result.category }));
      }
    }

    // Append tags to description if they exist
    if (result.tags && result.tags.length > 0) {
      const tagsText = result.tags.join(', ');
      const currentDesc = edits.description || '';
      const appendedDesc = currentDesc ? `${currentDesc}, ${tagsText}` : tagsText;
      setEdits((prev) => ({ ...prev, description: appendedDesc }));
    }

    showToast(`Voice extraction complete: ${result.name}`, 'success');
  };

  return (
    <div
      className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-[60] p-4"
      onClick={requestClose}
    >
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-2xl max-h-screen overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="sticky top-0 bg-white dark:bg-gray-800 border-b border-warm-200 dark:border-gray-700 p-4 flex items-center justify-between">
          <h2 className="text-lg font-bold text-warm-900 dark:text-warm-100">Review Item</h2>
          <button
            onClick={requestClose}
            disabled={deleting}
            className="text-warm-600 dark:text-warm-400 hover:text-warm-900 dark:hover:text-warm-100 text-2xl leading-none"
            aria-label="Close modal"
          >
            ✕
          </button>
        </div>

        {/* Error banner */}
        {aiErrored && (
          <div className="bg-red-50 dark:bg-red-950/30 border-b border-red-200 dark:border-red-900 p-4 text-sm text-red-700 dark:text-red-400">
            {item.aiError || 'Analysis failed. Please review and fill in details manually.'}
            {isUnsavedTemp && maybeSaved ? (
              <p className="mt-2 text-xs text-red-800 dark:text-red-300">
                The photo is kept on this page. Close the camera to see your items and say whether it is there.
              </p>
            ) : isUnsavedTemp && onRetryUpload ? (
              <div className="mt-2">
                <p className="text-xs text-red-800 dark:text-red-300">
                  The photo is kept on this page. Try again when you have a signal.
                </p>
                <button
                  onClick={onRetryUpload}
                  className="mt-3 min-h-[44px] px-4 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-medium transition-colors"
                >
                  Try again
                </button>
              </div>
            ) : isUnsavedTemp ? (
              // This item was never actually created server-side -- Re-analyze/Full Edit/
              // Retake all target a real item id and don't work against a temp- placeholder.
              // Delete (in the footer below) is the one action that's actually safe here --
              // it just removes this local placeholder, no server item exists to delete.
              <p className="mt-2 text-xs text-red-800 dark:text-red-300">
                This photo isn't saved. Use Delete below to remove it.
              </p>
            ) : (
              <div className="flex flex-wrap items-center gap-3 mt-2">
                <button
                  onClick={() => onReanalyze?.(item.id)}
                  disabled={reanalyzing || !(fullItem?.photoUrls?.length || item.thumbnailUrl)}
                  className="text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300 font-medium underline disabled:opacity-50 disabled:no-underline disabled:cursor-not-allowed"
                >
                  {reanalyzing ? 'Re-analyzing…' : 'Re-analyze'}
                </button>
                <Link
                  href={`/organizer/edit-item/${item.id}`}
                  className="text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300 font-medium underline"
                >
                  Full Edit
                </Link>
                <button
                  onClick={() => onRetake(item.id)}
                  className="text-red-600 dark:text-red-400 hover:text-red-800 dark:hover:text-red-300 font-medium underline"
                >
                  Retake photo
                </button>
              </div>
            )}
            {reanalyzeError && (
              <p className="mt-2 text-xs text-red-800 dark:text-red-300">{reanalyzeError}</p>
            )}
          </div>
        )}

        {/* Content */}
        <div className="p-6 space-y-6">
          {/* Photo */}
          {(fullItem?.photoUrls?.[0] || item.thumbnailUrl) && (
            <div className="flex justify-center">
              {!imgFailed ? (
                <img
                  src={fullItem?.photoUrls?.[0] || item.thumbnailUrl}
                  alt={fullItem?.title || item.title || 'Item'}
                  className="max-h-80 rounded-lg shadow-md object-cover"
                  onError={() => {
                    setImgFailed(true);
                  }}
                />
              ) : (
                <div className="max-h-80 w-80 rounded-lg shadow-md bg-gray-200 dark:bg-gray-700 flex items-center justify-center text-6xl">
                  📷
                </div>
              )}
            </div>
          )}

          {/* Loading state for missing fields */}
          {loading && (
            <div className="flex items-center justify-center gap-2 text-sm text-warm-600 dark:text-warm-400 bg-warm-50 dark:bg-gray-700 rounded-lg p-3">
              <div className="w-4 h-4 border-2 border-warm-400 border-t-warm-600 rounded-full animate-spin" />
              Fetching item details...
            </div>
          )}

          {/* AI Confidence Display */}
          {fullItem && !aiErrored && (
            <div className="bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900 rounded-lg p-4">
              {(() => {
                const confidence = fullItem.aiConfidence || 0.5;
                const percentage = Math.round(confidence * 100);

                if (confidence >= 0.8) {
                  return (
                    <div>
                      <p className="text-sm font-medium text-amber-900 dark:text-amber-100 mb-2">
                        We identified this as a <strong>{edits.title || 'item'}</strong>. Here's what we found. Does this match? Edit anything below.
                      </p>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 bg-amber-200 dark:bg-amber-900/40 rounded-full h-2">
                          <div className="bg-amber-600 dark:bg-amber-400 h-2 rounded-full" style={{ width: `${percentage}%` }} />
                        </div>
                        <span className="text-xs font-semibold text-amber-900 dark:text-amber-100 whitespace-nowrap">{percentage}% confident</span>
                      </div>
                    </div>
                  );
                } else if (confidence >= 0.5) {
                  return (
                    <div>
                      <p className="text-sm font-medium text-amber-900 dark:text-amber-100 mb-2">
                        We think this might be a <strong>{edits.title || 'item'}</strong>, but we're not 100% sure. Please review and confirm or correct the details below.
                      </p>
                      <div className="flex items-center gap-2">
                        <div className="flex-1 bg-amber-200 dark:bg-amber-900/40 rounded-full h-2">
                          <div className="bg-amber-600 dark:bg-amber-400 h-2 rounded-full" style={{ width: `${percentage}%` }} />
                        </div>
                        <span className="text-xs font-semibold text-amber-900 dark:text-amber-100 whitespace-nowrap">{percentage}%. Please confirm</span>
                      </div>
                    </div>
                  );
                } else {
                  return (
                    <div>
                      <p className="text-sm font-medium text-amber-900 dark:text-amber-100 mb-2">
                        We couldn't quite identify this one from the photo. No problem. Just tell us what it is, and we'll fill in what we can.
                      </p>
                      <p className="text-xs text-amber-800 dark:text-amber-200">
                        A clearer photo (or a different angle) might help too, but no pressure.
                      </p>
                    </div>
                  );
                }
              })()}
            </div>
          )}

          {/* Editable fields */}
          <div className="space-y-4">
            {/* Title */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-sm font-medium text-warm-700 dark:text-warm-300">Title *</label>
                <button
                  onClick={() =>
                    setEditingField(editingField === 'title' ? null : 'title')
                  }
                  className="text-amber-600 hover:text-amber-700 text-sm"
                  aria-label="Edit title"
                >
                  ✏️
                </button>
              </div>
              {editingField === 'title' ? (
                <input
                  type="text"
                  value={edits.title}
                  onChange={(e) => setEdits({ ...edits, title: e.target.value })}
                  onBlur={() => setEditingField(null)}
                  autoFocus
                  className="w-full px-3 py-2 border border-amber-400 dark:bg-gray-700 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-amber-500 text-sm"
                />
              ) : (
                <p className="text-warm-900 dark:text-warm-100 font-semibold text-base">
                  {edits.title || 'N/A'}
                </p>
              )}
            </div>

            {/* Category */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-sm font-medium text-warm-700 dark:text-warm-300">Category</label>
                <button
                  onClick={() =>
                    setEditingField(
                      editingField === 'category' ? null : 'category'
                    )
                  }
                  className="text-amber-600 hover:text-amber-700 text-sm"
                  aria-label="Edit category"
                >
                  ✏️
                </button>
              </div>
              {editingField === 'category' ? (
                <select
                  value={edits.category}
                  onChange={(e) =>
                    setEdits({ ...edits, category: e.target.value })
                  }
                  onBlur={() => setEditingField(null)}
                  autoFocus
                  className="w-full px-3 py-2 border border-amber-400 dark:bg-gray-700 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-amber-500 text-sm"
                >
                  <option value="">Select category</option>
                  {CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              ) : (
                <p className="text-warm-700 dark:text-warm-300 text-sm">
                  {edits.category || 'N/A'}
                </p>
              )}
            </div>

            {/* Condition */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-sm font-medium text-warm-700 dark:text-warm-300">Condition</label>
                <button
                  onClick={() =>
                    setEditingField(
                      editingField === 'condition' ? null : 'condition'
                    )
                  }
                  className="text-amber-600 hover:text-amber-700 text-sm"
                  aria-label="Edit condition"
                >
                  ✏️
                </button>
              </div>
              {editingField === 'condition' ? (
                <select
                  value={edits.condition}
                  onChange={(e) =>
                    setEdits({ ...edits, condition: e.target.value })
                  }
                  onBlur={() => setEditingField(null)}
                  autoFocus
                  className="w-full px-3 py-2 border border-amber-400 dark:bg-gray-700 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-amber-500 text-sm"
                >
                  <option value="">Select condition</option>
                  {CONDITIONS.map((cond) => (
                    <option key={cond} value={cond}>
                      {CONDITION_LABELS[cond]}
                    </option>
                  ))}
                </select>
              ) : (
                <p className="text-warm-700 dark:text-warm-300 text-sm">
                  {edits.condition || 'N/A'}
                </p>
              )}
            </div>

            {/* Description */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-sm font-medium text-warm-700 dark:text-warm-300">Description</label>
                <div className="flex items-center gap-2">
                  <VoiceTagButton
                    onExtraction={handleVoiceExtraction}
                    disabled={saving || loading}
                    className="p-1"
                  />
                  <button
                    onClick={() =>
                      setEditingField(
                        editingField === 'description' ? null : 'description'
                      )
                    }
                    className="text-amber-600 hover:text-amber-700 text-sm"
                    aria-label="Edit description"
                  >
                    ✏️
                  </button>
                </div>
              </div>
              {editingField === 'description' ? (
                <textarea
                  value={edits.description}
                  onChange={(e) =>
                    setEdits({ ...edits, description: e.target.value })
                  }
                  onBlur={() => setEditingField(null)}
                  autoFocus
                  rows={4}
                  className="w-full px-3 py-2 border border-amber-400 dark:bg-gray-700 dark:text-warm-100 rounded-lg focus:ring-2 focus:ring-amber-500 text-sm"
                />
              ) : (
                <div>
                  <p className="text-warm-700 dark:text-warm-300 text-sm line-clamp-3">
                    {edits.description || 'N/A'}
                  </p>
                  {edits.description && edits.description.length > 150 && (
                    <button
                      onClick={() => setExpandDescription(!expandDescription)}
                      className="text-amber-600 hover:text-amber-700 text-xs mt-1"
                    >
                      {expandDescription ? 'Show less' : 'Show more'}
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Price (system suggestion, from AI capture analysis) */}
            <div className="bg-warm-50 dark:bg-gray-700 border border-warm-200 dark:border-gray-600 rounded-lg p-3">
              {(() => {
                const suggestedPrice = fullItem?.price ?? item.price;
                return suggestedPrice ? (
                  <p className="text-sm text-warm-700 dark:text-warm-300">
                    Suggested price:{' '}
                    <span className="font-semibold text-warm-900 dark:text-warm-100">
                      {new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(suggestedPrice)}
                    </span>
                  </p>
                ) : (
                  <p className="text-xs text-warm-600 dark:text-warm-400">
                    Price will be set at the review stage before publishing.
                  </p>
                );
              })()}
            </div>
          </div>

          {/* Buttons */}
          {showDeleteConfirm ? (
            <div className="pt-4 border-t border-warm-200 dark:border-gray-700 space-y-3">
              <p className="text-sm text-warm-700 dark:text-warm-300">{deleteQuestion}</p>
              <div className="flex gap-3">
                <button
                  onClick={() => setShowDeleteConfirm(false)}
                  disabled={deleting}
                  className="flex-1 px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg text-warm-700 dark:text-warm-300 hover:bg-warm-50 dark:hover:bg-gray-700 font-medium text-sm"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmDelete}
                  disabled={deleting}
                  className="flex-1 px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium text-sm disabled:opacity-50"
                >
                  {deleting ? 'Deleting...' : 'Delete'}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex gap-3 pt-4 border-t border-warm-200 dark:border-gray-700">
              <button
                onClick={onClose}
                className="px-4 py-2 border border-warm-300 dark:border-gray-600 rounded-lg text-warm-700 dark:text-warm-300 hover:bg-warm-50 dark:hover:bg-gray-700 font-medium text-sm"
              >
                Back
              </button>
              <button
                onClick={handleSave}
                disabled={saving}
                className="flex-1 px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-medium text-sm disabled:opacity-50"
              >
                {saving ? 'Saving...' : 'Done Reviewing'}
              </button>
              <button
                onClick={handleDelete}
                className="px-4 py-2 border border-red-300 dark:border-red-800 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 font-medium text-sm"
              >
                Delete
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default PreviewModal;
