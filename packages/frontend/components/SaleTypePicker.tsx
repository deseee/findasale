/**
 * Step 1 of create-sale: the tiles for the kind of sale, the closest fit inside the chosen tile, and the charity box.
 *
 * Two radio groups. The second one is in the chosen tile but beside its radio, not in it: a screen reader reads nothing
 * inside a radio. Each group is one tab stop, the arrow keys move and pick, Space or Enter picks. A click anywhere on a tile
 * picks it too.
 * Tested in lib/__tests__/saleTypePicker.test.ts.
 */
import React from 'react';
import type { SaleSubtypeOption } from '../lib/sale-subtypes';
import type { SaleTypeKey } from '../lib/saleTypeChoice';

export interface SaleTypeTile {
  key: SaleTypeKey;
  label: string;
  desc: string;
  icon: string;
  subs: SaleSubtypeOption[];
  hasCharityToggle: boolean;
}

type Color = 'surface' | 'surfaceElevated' | 'border' | 'borderStrong' | 'text' | 'textDim' | 'textFaint' | 'accent' | 'accentSoft' | 'accentInk' | 'chipBg';

interface Props {
  tiles: SaleTypeTile[];
  c: Record<Color, string>;
  saleType: string;
  saleSubtype: string;
  isCharitySale: boolean;
  onType: (type: SaleTypeKey) => void;
  onSubtype: (value: string) => void;
  onCharity: (on: boolean) => void;
}

const FOCUS_RING = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-600 dark:focus-visible:outline-amber-400';

const tileId = (key: string) => `sale-type-${key}`;
const subtypeId = (value: string) => `sale-subtype-${value}`;

/** Which one of `count` radios a key goes to from number `index`, or null when the key does nothing here. */
export function radioForKey(key: string, index: number, count: number): number | null {
  if (key === ' ' || key === 'Enter') return index;
  if (key === 'ArrowDown' || key === 'ArrowRight') return (index + 1) % count;
  if (key === 'ArrowUp' || key === 'ArrowLeft') return (index - 1 + count) % count;
  return null;
}

/** What makes an element one radio of a group. `ids` are the element ids of the whole group, in order. */
function radioProps(ids: string[], index: number, checkedIndex: number, pick: (index: number) => void) {
  return {
    id: ids[index],
    role: 'radio',
    'aria-checked': index === checkedIndex,
    // With nothing picked yet, Tab goes to the first one.
    tabIndex: index === Math.max(checkedIndex, 0) ? 0 : -1,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const next = radioForKey(e.key, index, ids.length);
      if (next === null) return;
      e.preventDefault(); // the page would scroll
      pick(next);
      e.currentTarget.ownerDocument.getElementById(ids[next])?.focus();
    },
  } as const;
}

export default function SaleTypePicker({ tiles, c, saleType, saleSubtype, isCharitySale, onType, onSubtype, onCharity }: Props) {
  const openIndex = tiles.findIndex((t) => t.key === saleType);
  const tileIds = tiles.map((t) => tileId(t.key));
  return (
    <div
      role="radiogroup"
      aria-label="What kind of sale"
      aria-required="true"
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
        gap: 14, marginBottom: 28,
      }}
    >
      {tiles.map((tile, i) => {
        const isOpen = i === openIndex;
        const subIds = tile.subs.map((s) => subtypeId(s.value));
        const subIndex = tile.subs.findIndex((s) => s.value === saleSubtype);
        return (
          <div
            key={tile.key}
            onClick={() => onType(tile.key)}
            style={{
              background: isOpen ? c.surface : c.surfaceElevated,
              border: `1.5px solid ${isOpen ? c.accent : c.border}`,
              borderRadius: 14, padding: 20,
              cursor: 'pointer',
              boxShadow: isOpen ? `0 0 0 3px ${c.accentSoft}` : 'none',
              transition: 'all 0.15s',
            }}
          >
            <div
              {...radioProps(tileIds, i, openIndex, (n) => onType(tiles[n].key))}
              aria-labelledby={`${tileIds[i]}-label`}
              aria-describedby={`${tileIds[i]}-desc`}
              className={`rounded-lg focus-visible:outline-offset-8 ${FOCUS_RING}`}
              style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}
            >
              <div aria-hidden="true" style={{
                width: 44, height: 44, borderRadius: 10, fontSize: 20,
                background: isOpen ? c.accent : c.chipBg,
                color: isOpen ? c.accentInk : c.text,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                flexShrink: 0,
              }}>{tile.icon}</div>
              <div style={{ flex: 1 }}>
                <div id={`${tileIds[i]}-label`} style={{
                  fontFamily: '"Inter Tight", "Inter", sans-serif',
                  fontSize: 17, fontWeight: 600, letterSpacing: '-0.01em',
                  color: c.text,
                }}>{tile.label}</div>
                <div id={`${tileIds[i]}-desc`} style={{ marginTop: 3, fontSize: 13, color: c.textDim, lineHeight: 1.4, fontFamily: 'Inter, sans-serif' }}>
                  {tile.desc}
                </div>
              </div>
              <div aria-hidden="true" style={{
                width: 22, height: 22, borderRadius: 999, flexShrink: 0,
                border: `2px solid ${isOpen ? c.accent : c.borderStrong}`,
                background: isOpen ? c.accent : 'transparent',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: c.accentInk,
              }}>
                {isOpen && <span style={{ fontSize: 12 }}>✓</span>}
              </div>
            </div>

            {isOpen && tile.subs.length > 1 && (
              <div style={{
                marginTop: 14, paddingTop: 14,
                borderTop: `1px solid ${c.border}`,
                display: 'flex', flexDirection: 'column', gap: 6,
              }}>
                <div
                  role="radiogroup"
                  aria-labelledby={`${tileIds[i]}-fit`}
                  style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                >
                  <div id={`${tileIds[i]}-fit`} style={{
                    fontFamily: '"JetBrains Mono", monospace',
                    fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase',
                    color: c.textFaint, marginBottom: 2,
                  }}>Pick the closest fit</div>
                  {tile.subs.map((s, n) => {
                    const picked = n === subIndex;
                    return (
                      <div
                        key={s.value}
                        {...radioProps(subIds, n, subIndex, (next) => onSubtype(tile.subs[next].value))}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSubtype(s.value);
                        }}
                        className={`focus-visible:outline-offset-2 ${FOCUS_RING}`}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 10,
                          padding: '9px 12px', borderRadius: 8,
                          background: picked ? c.chipBg : 'transparent',
                          border: `1px solid ${picked ? c.borderStrong : c.border}`,
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{
                          width: 16, height: 16, borderRadius: 999,
                          border: `2px solid ${picked ? c.accent : c.borderStrong}`,
                          background: picked ? c.accent : 'transparent',
                          flexShrink: 0,
                        }} />
                        <span style={{
                          fontSize: 13.5, color: c.text,
                          fontWeight: picked ? 500 : 400,
                          fontFamily: 'Inter, sans-serif',
                        }}>{s.label}</span>
                      </div>
                    );
                  })}
                </div>

                {tile.hasCharityToggle && (
                  <div
                    role="checkbox"
                    aria-checked={isCharitySale}
                    aria-label="This is a benefit or charity sale"
                    tabIndex={0}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCharity(!isCharitySale);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== ' ') return;
                      e.preventDefault();
                      onCharity(!isCharitySale);
                    }}
                    className={`focus-visible:outline-offset-2 ${FOCUS_RING}`}
                    style={{
                      marginTop: 2,
                      display: 'flex', alignItems: 'center', gap: 10,
                      padding: '9px 12px', borderRadius: 8,
                      background: isCharitySale ? c.accentSoft : 'transparent',
                      border: `1px dashed ${isCharitySale ? c.accent : c.borderStrong}`,
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{
                      width: 16, height: 16, borderRadius: 4,
                      border: `2px solid ${c.accent}`,
                      background: isCharitySale ? c.accent : 'transparent',
                      flexShrink: 0,
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}>
                      {isCharitySale && <span style={{ fontSize: 9, color: c.accentInk }}>✓</span>}
                    </div>
                    <span style={{ fontSize: 13, color: c.text, fontFamily: 'Inter, sans-serif' }}>
                      ♥ This is a benefit or charity sale
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
