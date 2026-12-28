import React, { useState } from 'react';
import { useRouter } from 'next/router';
import { Trash2, Copy, Clock } from 'lucide-react';
import { getThumbnailUrl } from '../lib/imageUtils';
import SoldDetails from './SoldDetails';
import { hasSales, type ItemSoldInfo } from '../lib/soldDetails';

interface InventoryItemCardProps {
  id: string;
  title: string;
  category?: string;
  condition?: string;
  price?: number;
  photoUrls: string[];
  status: string;
  onPull?: () => void;
  onDelete?: () => void;
  onViewHistory?: () => void;
  isLoading?: boolean;
  priceBeforeMarkdown?: number;
  markdownApplied?: boolean;
  isSelected?: boolean;
  onToggleSelect?: () => void;
  stockTotal?: number | null;
  soldInfo?: ItemSoldInfo | null;
}

/**
 * Decode HTML entities to render raw text without escaped characters
 * Handles: &amp; &lt; &gt; &quot; &#39;
 */
const decodeHtmlEntities = (str: string): string => {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
};

const statusColors: Record<string, { bg: string; text: string }> = {
  AVAILABLE: { bg: 'bg-green-100 dark:bg-green-900', text: 'text-green-800 dark:text-green-200' },
  IN_SALE: { bg: 'bg-amber-100 dark:bg-amber-900', text: 'text-amber-800 dark:text-amber-200' },
  SOLD: { bg: 'bg-gray-100 dark:bg-gray-700', text: 'text-gray-800 dark:text-gray-200' },
};

/**
 * InventoryItemCard — Display an inventory item with actions
 * Feature #25: Item Inventory (Consignment Rack)
 */
const InventoryItemCard: React.FC<InventoryItemCardProps> = ({
  id,
  title,
  category,
  condition,
  price,
  photoUrls,
  status,
  onPull,
  onDelete,
  onViewHistory,
  isLoading = false,
  priceBeforeMarkdown,
  markdownApplied,
  isSelected = false,
  onToggleSelect,
  stockTotal,
  soldInfo,
}) => {
  const router = useRouter();
  const [showActions, setShowActions] = useState(false);
  const colors = statusColors[status] || statusColors.AVAILABLE;
  const primaryPhotoUrl = photoUrls?.[0];
  const photoUrl = primaryPhotoUrl ? getThumbnailUrl(primaryPhotoUrl) : '/placeholder-item.png';
  const decodedCategory = category ? decodeHtmlEntities(category) : undefined;

  const handleCardClick = () => {
    router.push(`/organizer/edit-item/${id}`);
  };

  return (
    <div
      className={`relative bg-white dark:bg-slate-800 rounded-lg shadow hover:shadow-lg transition-all overflow-hidden cursor-pointer ${
        isSelected ? 'ring-2 ring-blue-500 dark:ring-blue-400' : ''
      }`}
      onMouseEnter={() => setShowActions(true)}
      onMouseLeave={() => setShowActions(false)}
      onClick={handleCardClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          handleCardClick();
        }
      }}
    >
      {/* Photo */}
      <div className="relative w-full h-32 bg-gray-200 dark:bg-gray-700 overflow-hidden">
        {onToggleSelect && (
          <input
            type="checkbox"
            checked={isSelected}
            onChange={(e) => {
              e.stopPropagation();
              onToggleSelect?.();
            }}
            onClick={(e) => e.stopPropagation()}
            className="absolute top-2 left-2 w-5 h-5 cursor-pointer z-10"
          />
        )}
        <img
          key={photoUrl}
          src={photoUrl}
          alt={title}
          loading="eager"
          className="w-full h-full object-cover"
        />
        {/* Status badge */}
        <div className={`absolute top-2 right-2 px-2 py-1 rounded text-xs font-semibold ${colors.bg} ${colors.text}`}>
          {status === 'SOLD' && !hasSales({ status, soldInfo }) ? 'NOT ON SALE' : status}
        </div>
      </div>

      {/* Content */}
      <div className="p-4">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">{title}</h3>

        {/* Meta */}
        <div className="mt-2 flex flex-wrap gap-2">
          {decodedCategory && (
            <span className="text-xs bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300 px-2 py-1 rounded">
              {decodedCategory}
            </span>
          )}
          {condition && (
            <span className="text-xs bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300 px-2 py-1 rounded">
              {condition}
            </span>
          )}
        </div>

        {soldInfo && <SoldDetails itemId={id} info={soldInfo} askingPrice={price} stockTotal={stockTotal} className="mt-3" />}

        {/* Price: the asking price, so a sold item shows its sale above instead */}
        {price && status !== 'SOLD' && (
          <div className="mt-3 flex items-center gap-2">
            {/* 2026-10-29: only a live markdown shows was/now (a manual price or a "Keep out of automatic markdowns" save clears it) */}
            {markdownApplied !== false && priceBeforeMarkdown && priceBeforeMarkdown > price ? (
              <>
                <span className="text-sm line-through text-gray-400 dark:text-gray-500">
                  ${priceBeforeMarkdown.toFixed(2)}
                </span>
                <span className="text-lg font-bold text-green-600 dark:text-green-400">
                  ${price.toFixed(2)}
                </span>
              </>
            ) : (
              <div className="text-lg font-bold text-gray-900 dark:text-gray-100">
                ${price.toFixed(2)}
              </div>
            )}
          </div>
        )}

        {/* Action buttons */}
        <div className={`mt-4 flex gap-2 transition-opacity ${showActions || isLoading ? 'opacity-100' : 'md:opacity-0'}`}>
          {status === 'AVAILABLE' && onPull && (
            <button
              onClick={(e) => { e.stopPropagation(); onPull?.(); }}
              disabled={isLoading}
              className="flex-1 flex items-center justify-center gap-1 bg-[#8FB897] hover:bg-[#7BA380] text-white text-xs font-semibold py-2 rounded transition-colors disabled:opacity-50"
            >
              <Copy size={14} />
              Pull to Sale
            </button>
          )}

          <button
            onClick={(e) => { e.stopPropagation(); onViewHistory?.(); }}
            disabled={isLoading}
            className="p-2 hover:bg-gray-100 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400 rounded transition-colors disabled:opacity-50"
            title="View price history"
            aria-label="View price history"
          >
            <Clock size={16} />
          </button>

          {onDelete && <button
            onClick={(e) => { e.stopPropagation(); onDelete(); }}
            disabled={isLoading}
            className="p-2 hover:bg-red-100 dark:hover:bg-red-900 text-red-600 dark:text-red-400 rounded transition-colors disabled:opacity-50"
            title="Remove from inventory"
            aria-label="Remove item from inventory"
          >
            <Trash2 size={16} />
          </button>}
        </div>
      </div>
    </div>
  );
};

export default InventoryItemCard;
