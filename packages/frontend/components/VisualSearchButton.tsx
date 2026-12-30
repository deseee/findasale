/**
 * The search bar with photo search: a camera button inside the text field, and under the bar the chosen photo while it is
 * looked at, with its results, or what went wrong. The server limits it (backend routes/search.ts, POST /search/visual):
 * a daily allowance for signed-out visitors and the shared monthly ceiling, each with its own message shown here.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, Loader2 } from 'lucide-react';
import api from '../lib/api';
import { onForgetAnswers } from '../lib/sessionAnswers';
import { PHOTO_SEARCH_DOWN, photoProblem, photoSearchError, photoWasRead } from '../lib/photoSearch';

interface VisualSearchButtonProps {
  onResults: (data: { detectedLabels: string[]; results: any[] }) => void;
  onClear: () => void;
  /** The search by words, tab and filters. When it changes, the photo goes, with its results. */
  wordSearch: string;
  /** The text field. It needs room on its right for the camera button (pr-14). */
  children: React.ReactNode;
  /** The Search button beside it. */
  submit: React.ReactNode;
}

const VisualSearchButton: React.FC<VisualSearchButtonProps> = ({ onResults, onClear, wordSearch, children, submit }) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const latest = useRef(0); // only the photo chosen last is shown
  const [isLoading, setIsLoading] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reset = useCallback(() => {
    latest.current += 1;
    setIsLoading(false);
    setPreviewUrl(null);
    setError(null);
  }, []);
  // The photo goes with the results when someone else is here (hooks/usePhotoResults.ts)
  useEffect(() => onForgetAnswers(reset), [reset]);
  const searched = useRef(wordSearch);
  useEffect(() => {
    if (searched.current === wordSearch) return;
    searched.current = wordSearch;
    reset();
    onClear();
  }, [wordSearch, reset, onClear]);
  useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = ''; // so the same photo can be chosen again
    if (!file) return;

    reset();
    onClear();
    const problem = photoProblem(file);
    if (problem) {
      setError(problem);
      return;
    }
    const mine = latest.current;
    setPreviewUrl(URL.createObjectURL(file));
    setIsLoading(true);
    try {
      const formData = new FormData();
      formData.append('photo', file);
      const response = await api.post('/search/visual', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        _showRateLimit429Toast: false, // the answer says more than "wait 60 seconds"
      } as any);
      if (mine !== latest.current) return;
      if (photoWasRead(response.data)) onResults(response.data);
      else setError(PHOTO_SEARCH_DOWN);
    } catch (err) {
      if (mine === latest.current) setError(photoSearchError(err));
    } finally {
      if (mine === latest.current) setIsLoading(false);
    }
  };

  return (
    <>
      <div className="flex gap-2">
        <div className="relative flex-1 min-w-0">
          {children}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isLoading}
            aria-label="Search by photo"
            title="Search by photo"
            aria-busy={isLoading}
            className="absolute inset-y-0 right-1 my-auto flex h-11 w-11 items-center justify-center rounded-lg text-warm-600 dark:text-warm-300 hover:bg-warm-100 hover:text-amber-700 dark:hover:bg-gray-700 dark:hover:text-amber-300 disabled:cursor-wait transition-colors"
          >
            {isLoading ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /> : <Camera className="h-5 w-5" aria-hidden="true" />}
          </button>
          <input ref={fileInputRef} type="file" accept="image/*" onChange={handleFileSelect} className="hidden" tabIndex={-1} aria-hidden="true" />
        </div>
        {submit}
      </div>

      {previewUrl && (
        <div className="mt-3 flex items-center gap-3 rounded-xl border border-warm-300 dark:border-gray-600 bg-white dark:bg-gray-800 p-3">
          <img src={previewUrl} alt="The photo you chose" className="h-14 w-14 flex-shrink-0 rounded-lg object-cover" />
          <p role="status" className="min-w-0 flex-1 text-sm text-warm-900 dark:text-warm-100">
            {isLoading ? 'Looking for items like this…' : error ? 'This photo could not be searched.' : 'Results for your photo'}
          </p>
          <button
            type="button"
            onClick={() => {
              reset();
              onClear();
            }}
            className="min-h-[44px] flex-shrink-0 px-3 text-sm font-semibold text-amber-700 dark:text-amber-300 hover:underline"
          >
            Clear
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-3 rounded-xl border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/30 p-3 text-sm text-red-800 dark:text-red-200">
          {error}
        </p>
      )}
    </>
  );
};

export default VisualSearchButton;
