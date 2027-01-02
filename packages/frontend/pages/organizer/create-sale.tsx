/**
 * Create Sale — 5-Step Wizard
 *
 * Redesigned from a long-scroll form to a linear 5-step stepper.
 * All existing API submission logic, validation, and field shapes are preserved.
 *
 * Step 1 — Sale type + name
 * Step 2 — Dates & location (Online Only toggle wired to isOnlineOnly schema field)
 * Step 3 — Photos
 * Step 4 — Details (type-progressive)
 * Step 5 — Review + publish
 *
 * Design tokens: Session 3 handoff (wizard.jsx / fs-shared.jsx)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/router';
import api from '../../lib/api';
import { useAuth } from '../../components/AuthContext';
import { useToast } from '../../components/ToastContext';
import Tooltip from '../../components/Tooltip';
import AddressAutocomplete from '../../components/AddressAutocomplete';
import SaleDayHoursFields, { TIME_PAIR } from '../../components/SaleDayHoursFields';
import SaleTypePicker, { type SaleTypeTile } from '../../components/SaleTypePicker';
import SaleNameHint from '../../components/SaleNameHint';
import PublishWithoutItemsDialog from '../../components/PublishWithoutItemsDialog';
import StorefrontPlanNotice from '../../components/StorefrontPlanNotice';
import { storefrontRefusal, type StorefrontRefusal } from '../../lib/storefrontPlan';
import { isEmptySalePublishError, publishSaleStatus } from '../../lib/publishSale';
import { nextPlanUp } from '../../lib/salesLimit';
import { pinFor, settleAddress, type PlacedAddress } from '../../lib/typedAddress';
import { OLD_PIN_KEPT, saveSale } from '../../lib/saveSale';
import { NO_PHOTOS, parseStoredPhotos, photosChanged, photosSentBefore, savePhotoChanges, seenPhotos, type SalePhotos } from '../../lib/salePhotos';
import { describeSaleDates, describeSaleDays, firstSaleDateProblem, localDateString, moveOutInstant, parseLocalDate, saleDateProblems, saleDatesToSave, saleDayRows, shownSaleDateProblems, withSameHoursEachDay, type SaleHoursFields } from '../../lib/saleDateForm';
import { draftSale, finishDraft, forgetDraft, forgetDraftSale, forgetOthersDrafts, forgetPhotosSent, getOwnSale, isFinishedAs, keepDraftInTab, newDraftKey, photosSentFor, readDraft, rememberDraftSale, rememberPhotosSent, saveDraft as storeDraft, saveDraftPhotos, saveDraftSale, type DraftSale } from '../../lib/saleDraft';
import { undeliverableEmailMessage } from '../../lib/undeliverableEmail';
import LocationSelector from '../../components/LocationSelector';
import { useOrganizerTier } from '../../hooks/useOrganizerTier';
import Head from 'next/head';
import Link from 'next/link';
import { getSubtypesFor } from '../../lib/sale-subtypes';
import { SALE_TYPES, switchSaleType, type PickedSubtypes, type SaleTypeKey } from '../../lib/saleTypeChoice';
import { withBoothVenue, withoutBoothVenue, type BeforeBooth, type BoothHub } from '../../lib/boothVenue';
import { AUCTION_BUYER_PREMIUM_LABEL } from '../../lib/platformFees'; // platform-set auction buyer premium — not organizer-configurable
import { loginPath } from '../../lib/loginArrival';

// ─────────────────────────────────────────────────────────────────────────────
// DESIGN TOKENS (from fs-shared.jsx Session 3)
// ─────────────────────────────────────────────────────────────────────────────

const DARK = {
  bg: '#0B0F17',
  surface: '#121826',
  surfaceElevated: '#19202F',
  border: 'rgba(255,255,255,0.08)',
  borderStrong: 'rgba(255,255,255,0.14)',
  text: '#F2F0EA',
  textDim: 'rgba(242,240,234,0.62)',
  textFaint: 'rgba(242,240,234,0.4)', // 3.4:1, for buttons that are off. Text to read is textDim: 5.6:1 or more
  accent: '#E97C4D',
  accentSoft: 'rgba(233,124,77,0.14)',
  accentInk: '#0B0F17',
  success: '#7BB07B',
  warn: '#E0A85B',
  error: '#FF9B8F', // 8.7:1 on surface
  chipBg: 'rgba(255,255,255,0.06)',
  mapGround: 'linear-gradient(135deg, #19202F 0%, #263044 100%)', // text on it: 11:1 or more
};

const LIGHT = {
  bg: '#F4EFE7',
  surface: '#FBF8F2',
  surfaceElevated: '#FFFFFF',
  border: 'rgba(20,18,14,0.10)',
  borderStrong: 'rgba(20,18,14,0.18)',
  text: '#1A1814',
  textDim: 'rgba(26,24,20,0.62)',
  textFaint: 'rgba(26,24,20,0.4)', // 2.5:1, for buttons that are off. Text to read is textDim: 4.5:1 or more
  accent: '#C2410C', // brand CTA orange (2026-10-23, Patrick-approved): accentInk #FBF8F2 on it = 4.89:1, white = 5.18:1 (WCAG AA). Was #B34A22, then #C8552B.
  accentSoft: 'rgba(194,65,12,0.10)',
  accentInk: '#FBF8F2',
  success: '#3E6E53', // sage-600: 5.1:1 on bg. Was #3F7A4B, 4.48
  warn: '#9A3412', // amber-700: 6.4:1 on bg. Was #A87420, 3.5 to 4.0
  error: '#B42318', // 6.2:1 on surface
  chipBg: 'rgba(20,18,14,0.05)',
  mapGround: 'linear-gradient(135deg, #e8e2d6 0%, #d6cfc0 100%)', // text on it: 11:1 or more
};

// ─────────────────────────────────────────────────────────────────────────────
// TYPE DEFINITIONS
// ─────────────────────────────────────────────────────────────────────────────

// ADR vendor-booth-sale-onboarding-gate (2026-09-25): shape returned by
// GET /api/vendor-booth/my-booths (vendorBoothController.ts listMyVendorBooths), narrowed to
// the fields this wizard actually needs. Mirrors MyVendorBoothsCard.tsx's MyVendorBooth type.
interface VendorBoothOption {
  id: string;
  vendorName: string;
  hub?: (BoothHub & { id: string; name: string }) | null;
}

interface WizardFormData extends SaleHoursFields {
  draftKey: string; // which form this is (lib/saleDraft.ts)
  // Step 1
  saleType: SaleTypeKey | '';
  saleSubtype: string;
  pickedSubtypes: PickedSubtypes;
  // ADR vendor-booth-sale-onboarding-gate (2026-09-25): which of the user's own claimed
  // vendor booths a BOOTH-type sale is for. Null for every other saleType. Auto-filled
  // silently when the user has exactly one claimed booth; otherwise picked via Step1's
  // required dropdown once 2+ booths exist.
  vendorBoothId: string | null;
  // vendor-booth-hub-autofill-adr (2026-09-25) / S-stale-draft-blocks-autofill fix: which
  // booth id the hub auto-fill has already completed for, persisted into the draft (not
  // just in memory) so a restored localStorage draft can tell "address the organizer
  // actually confirmed" apart from "stale leftover from an abandoned attempt". Null means
  // the auto-fill has never completed for the booth currently in vendorBoothId, so any
  // existing address/city/state/zip is untrusted and safe to overwrite fresh from the hub.
  hubAutoFillAppliedForBoothId: string | null;
  beforeBooth: BeforeBooth | null; // what the mall's address and hours replaced
  title: string;
  description: string;
  isCharitySale: boolean;
  // Step 2: the dates and hours are those of SaleHoursFields
  address: string;
  city: string;
  state: string;
  zip: string;
  // The address whose map position is known (a picked suggestion or the booth's hub). It is only the sale's position while
  // the address, city, state and ZIP are still exactly these (pinFor); any other address is looked up by the server.
  placed: PlacedAddress | null;
  isOnlineOnly: boolean; // Maps to Sale.isOnlineOnly schema field
  entranceNote: string;
  entranceLat: number | null;
  entranceLng: number | null;
  // Step 3 — photos handled separately (SalePhotos, lib/salePhotos.ts)
  // Step 4
  tags: string[];
  customTagInput: string;
  notes: string;
  // Auction extras
  biddingType: string;
  // Flea market extras
  vendorCount: string;
  isRecurring: boolean;
  // Retail
  retailAutoRenewDays: number;
  locationId: string | null;
  // Feature #411: Dorm Dash Phase 2
  dormBuilding: string;
  moveOutDate: string; // date string YYYY-MM-DD
}

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

const WIZARD_STEPS = [
  { n: 1, key: 'type', label: 'Sale type & name' },
  { n: 2, key: 'where', label: 'Dates & location' },
  { n: 3, key: 'photos', label: 'Photos' },
  { n: 4, key: 'details', label: 'Details' },
  { n: 5, key: 'review', label: 'Review & publish' },
];

const SALE_TYPE_TILES: SaleTypeTile[] = [
  {
    key: 'ESTATE',
    label: SALE_TYPES.ESTATE,
    desc: 'A whole-house sale, often after a downsize or a passing.',
    icon: '🏠',
    subs: getSubtypesFor('ESTATE'),
    hasCharityToggle: true,
  },
  {
    key: 'YARD',
    label: SALE_TYPES.YARD,
    desc: 'A weekend sale at your home. Stuff you no longer need.',
    icon: '🏷️',
    subs: getSubtypesFor('YARD'),
    hasCharityToggle: false,
  },
  {
    key: 'AUCTION',
    label: SALE_TYPES.AUCTION,
    desc: 'Bidding event. Live, online, or storage unit lots.',
    icon: '🔨',
    subs: getSubtypesFor('AUCTION'),
    hasCharityToggle: false,
  },
  {
    key: 'FLEA_MARKET',
    label: SALE_TYPES.FLEA_MARKET,
    desc: 'Recurring vendor market or temporary pop-up event.',
    icon: '🛍️',
    subs: getSubtypesFor('FLEA_MARKET'),
    hasCharityToggle: false,
  },
  {
    key: 'DORM_DASH',
    label: SALE_TYPES.DORM_DASH,
    desc: 'College move-out sale. Organize by room or area.',
    icon: '🎓',
    subs: getSubtypesFor('DORM_DASH'),
    hasCharityToggle: false,
  },
  {
    key: 'RETAIL',
    label: SALE_TYPES.RETAIL,
    desc: 'An always-on shop. No start or end date, just keep adding items.',
    icon: '🏪',
    subs: getSubtypesFor('RETAIL'),
    hasCharityToggle: false,
  },
  {
    key: 'BOOTH',
    label: SALE_TYPES.BOOTH,
    desc: 'You operate a booth at someone else\'s mall or market.',
    icon: '🎪',
    subs: getSubtypesFor('BOOTH'),
    hasCharityToggle: false,
  },
];

const TITLE_SUGGESTIONS: Record<SaleTypeKey, string[]> = {
  ESTATE: ['Smith Family Estate Sale', 'Walden Estate · Main St', '3-Day Estate Sale'],
  YARD: ['Weekend Yard Sale', 'Spring Yard Sale', 'Moving Sale. All Must Go'],
  AUCTION: ['Walden Estate Auction', 'Antiques & Collectibles Auction', 'Live Auction Event'],
  FLEA_MARKET: ['Riverside Flea Market', 'Monthly Pop-Up Market', 'Vintage Vendor Market'],
  RETAIL: ['Antique & Vintage Shop', 'Estate Finds Store', 'Consignment Boutique'],
  DORM_DASH: ['Room 204 Move-Out Sale', 'End-of-Semester Dorm Dash', 'College Move-Out. Everything Must Go'],
  BOOTH: ['Weekend Pop-Up at Riverside Market', 'My Booth Sale', 'Vendor Booth Clearance'],
};

/**
 * Another kind of sale. A suggested name goes with the old kind, a name the organizer typed stays: the arrow keys pass
 * through several kinds on the way to the right one. So does the closest fit picked before, and the address and hours from
 * before a vendor booth got those of its mall. Picking the same kind again changes nothing.
 */
function pickSaleType(form: WizardFormData, saleType: SaleTypeKey): WizardFormData {
  if (form.saleType === saleType) return form;
  const suggested = Object.values(TITLE_SUGGESTIONS).some(names => names.includes(form.title));
  const left = form.saleType === 'BOOTH' ? withoutBoothVenue(form) : form;
  return { ...left, ...switchSaleType(form, saleType), title: suggested ? '' : form.title };
}

const TAG_OPTIONS = [
  'Furniture', 'Jewelry', 'Vintage', 'Tools', 'Clothing',
  'Books', 'Collectibles', 'Kitchen', 'Mid-century', 'Toys',
  'Records', 'Art',
];

const DEFAULT_FORM: Omit<WizardFormData, 'draftKey'> = {
  saleType: '',
  saleSubtype: '',
  pickedSubtypes: {},
  vendorBoothId: null,
  hubAutoFillAppliedForBoothId: null,
  beforeBooth: null,
  title: '',
  description: '',
  isCharitySale: false,
  startDate: '',
  endDate: '',
  startTime: '09:00',
  endTime: '15:00',
  sameHoursEachDay: true,
  dayHours: [],
  address: '',
  city: '',
  state: '',
  zip: '',
  placed: null,
  isOnlineOnly: false,
  entranceNote: '',
  entranceLat: null,
  entranceLng: null,
  tags: [],
  customTagInput: '',
  notes: '',
  biddingType: 'Timed online',
  vendorCount: '',
  isRecurring: false,
  retailAutoRenewDays: 30,
  locationId: null,
  dormBuilding: '',
  moveOutDate: '',
};

const newForm = (): WizardFormData => ({ ...DEFAULT_FORM, draftKey: newDraftKey() });

/** What the copy in this browser holds of the wizard. */
const draftContent = (form: WizardFormData, photos: SalePhotos): string => JSON.stringify([form, photos]);

/** What is sent to the server for this form. */
function salePayload(f: WizardFormData, photoUrls: string[]) {
  const isRetail = f.saleType === 'RETAIL';
  const { entranceLat, entranceLng } = f;
  const settled = settleAddress(f);
  const { address, city, state, zip } = 'problem' in settled ? f : settled;
  // null is sent too: it tells the server to drop the position of an address saved before and look this one up.
  const pin = pinFor(f, f.placed);

  // Text the organizer emptied goes as empty: left out, the draft saved before would keep it.
  return {
    title: f.title,
    description: f.description,
    saleType: f.saleType,
    // A storefront is always open: its dates are placeholders and it has no days with hours.
    ...(isRetail
      ? {
          startDate: new Date().toISOString(),
          endDate: new Date(Date.now() + f.retailAutoRenewDays * 24 * 60 * 60 * 1000).toISOString(),
          saleDays: null,
        }
      : saleDatesToSave(f, {})),
    // Always all four, also when empty: a part left out would keep what the saved draft had.
    address, city, state, zip,
    lat: pin?.lat ?? null,
    lng: pin?.lng ?? null,
    photoUrls,
    tags: f.tags,
    notes: f.notes,
    locationId: f.locationId, // null takes it off a draft saved before
    entranceNote: f.entranceNote,
    ...(entranceLat !== null ? { entranceLat } : {}),
    ...(entranceLng !== null ? { entranceLng } : {}),
    retailAutoRenewDays: f.retailAutoRenewDays,
    isOnlineOnly: f.isOnlineOnly,
    saleSubtype: f.saleSubtype || undefined,
    isCharitySale: f.isCharitySale && !!SALE_TYPE_TILES.find(t => t.key === f.saleType)?.hasCharityToggle, // its box is gone for the other kinds
    // ADR vendor-booth-sale-onboarding-gate (2026-09-25)
    ...(f.saleType === 'BOOTH' && f.vendorBoothId ? { vendorBoothId: f.vendorBoothId } : {}),
    // Feature #411: Dorm Dash Phase 2
    ...(f.saleType === 'DORM_DASH' ? { dormBuilding: f.dormBuilding || null, moveOutDate: moveOutInstant(f.moveOutDate) } : {}),
    status: 'DRAFT',
  };
}

/** The same for two forms that make the same sale (savedAs in lib/saleDraft.ts). The dates of a storefront are only "now". */
const payloadContent = ({ startDate, endDate, ...rest }: ReturnType<typeof salePayload>): string =>
  JSON.stringify(rest.saleType === 'RETAIL' ? rest : { startDate, endDate, ...rest });

// ─────────────────────────────────────────────────────────────────────────────
// SHARED PRIMITIVES
// ─────────────────────────────────────────────────────────────────────────────

function useIsDark(): boolean {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const check = () => setDark(document.documentElement.classList.contains('dark'));
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

interface ToggleSwitchProps {
  on: boolean;
  onToggle: () => void;
  accent: string;
  borderStrong: string;
  /** What it switches, for a screen reader: the text beside it isn't tied to it. */
  label: string;
}
function ToggleSwitch({ on, onToggle, accent, borderStrong, label }: ToggleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onToggle}
      style={{
        width: 36, height: 20, borderRadius: 999,
        background: on ? accent : borderStrong,
        padding: 2, flexShrink: 0,
        display: 'flex', justifyContent: on ? 'flex-end' : 'flex-start',
        border: 'none', cursor: 'pointer', transition: 'background 0.18s',
      }}
    >
      <div style={{ width: 16, height: 16, borderRadius: 999, background: '#fff' }} />
    </button>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SIDEBAR (desktop step indicator)
// ─────────────────────────────────────────────────────────────────────────────

interface SidebarProps {
  current: number;
  c: typeof LIGHT;
  lastSaved: Date | null;
  /** True once a DRAFT sale exists on the server for this wizard (see serverSale in the page). */
  savedToAccount: boolean;
}
function WizardSidebar({ current, c, lastSaved, savedToAccount }: SidebarProps) {
  const secondsAgo = lastSaved
    ? Math.max(0, Math.floor((Date.now() - lastSaved.getTime()) / 1000))
    : null;
  const agoLabel = secondsAgo === null
    ? null
    : lastSaved!.getTime() === 0
    ? 'Saved earlier'
    : secondsAgo < 60
    ? 'Last saved just now'
    : secondsAgo < 3600
    ? `Last saved ${Math.floor(secondsAgo / 60)}m ago`
    : `Last saved ${lastSaved!.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  // One truthful status at a time (2026-10-13): the old box said "Auto-saved" and "Not yet saved" together.
  const saveStatus = savedToAccount
    ? {
        heading: '✓ Saved as draft',
        body: "This sale is saved to your account as a draft. Shoppers can't see it until you publish.",
      }
    : lastSaved
    ? {
        heading: '✓ Saved on this device',
        body: `${agoLabel}. Come back on this device and your draft will be here.`,
      }
    : {
        heading: 'Not saved yet',
        body: 'We save your progress on this device as you move between steps.',
      };

  return (
    <aside style={{
      width: 240, padding: '28px 20px',
      borderRight: `1px solid ${c.border}`,
      background: c.surface, flexShrink: 0,
      display: 'flex', flexDirection: 'column',
      minHeight: '100vh',
    }}>
      <div style={{
        fontFamily: '"Inter Tight", "Inter", sans-serif',
        fontWeight: 700, fontSize: 16, marginBottom: 4,
        color: c.text,
      }}>
        Find<span style={{ color: c.accent }}>A</span>.Sale
        <span style={{
          marginLeft: 8,
          fontFamily: '"JetBrains Mono", monospace',
          fontSize: 9, letterSpacing: '0.08em',
          color: c.textDim, padding: '2px 6px',
          border: `1px solid ${c.border}`, borderRadius: 4,
        }}>ORG</span>
      </div>
      <div style={{ fontSize: 11, color: c.textDim, marginBottom: 28, fontFamily: 'Inter, sans-serif' }}>
        New Sale · Draft
      </div>

      <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div style={{
          position: 'absolute', left: 11, top: 14, bottom: 14, width: 2,
          background: c.border,
        }} />
        {WIZARD_STEPS.map(s => {
          const done = s.n < current;
          const active = s.n === current;
          return (
            <div key={s.n} style={{
              display: 'flex', alignItems: 'center', gap: 12,
              padding: '8px 0', position: 'relative', zIndex: 1,
            }}>
              <div style={{
                width: 24, height: 24, borderRadius: 999, flexShrink: 0,
                background: done ? c.success : (active ? c.accent : c.surfaceElevated),
                color: done || active ? c.accentInk : c.textDim,
                border: done || active ? 'none' : `1.5px solid ${c.borderStrong}`,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontFamily: '"JetBrains Mono", monospace', fontSize: 11, fontWeight: 600,
              }}>
                {done ? '✓' : s.n}
              </div>
              <span style={{
                fontSize: 13, fontFamily: 'Inter, sans-serif',
                color: active ? c.text : c.textDim,
                fontWeight: active ? 500 : 400,
              }}>{s.label}</span>
            </div>
          );
        })}
      </div>

      <div style={{ flex: 1 }} />

      <div style={{
        marginTop: 24, padding: 14, borderRadius: 10,
        background: c.chipBg, fontSize: 12, color: c.textDim, lineHeight: 1.5,
        fontFamily: 'Inter, sans-serif',
      }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 6,
          color: c.text, fontWeight: 500, fontSize: 12, marginBottom: 4,
        }}>
          {saveStatus.heading}
        </div>
        {saveStatus.body}
      </div>
    </aside>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MOBILE STEP BAR
// ─────────────────────────────────────────────────────────────────────────────

function MobileStepBar({ current, c }: { current: number; c: typeof LIGHT }) {
  const step = WIZARD_STEPS.find(s => s.n === current) || WIZARD_STEPS[0];
  const pct = Math.round(((current - 1) / (WIZARD_STEPS.length - 1)) * 100);
  return (
    <div style={{
      padding: '12px 16px 0',
      background: c.surface,
      borderBottom: `1px solid ${c.border}`,
    }}>
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        marginBottom: 8, fontFamily: 'Inter, sans-serif',
      }}>
        <span style={{ fontSize: 12, color: c.textDim }}>
          Step {current} of {WIZARD_STEPS.length}
        </span>
        <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>{step.label}</span>
      </div>
      <div style={{
        height: 3, borderRadius: 999, background: c.chipBg, overflow: 'hidden', marginBottom: 12,
      }}>
        <div style={{ width: `${pct}%`, height: '100%', background: c.accent, transition: 'width 0.3s' }} />
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// WIZARD HEADER
// ─────────────────────────────────────────────────────────────────────────────

function WizardHeader({ eyebrow, title, sub, c }: {
  eyebrow?: string; title: string; sub?: string; c: typeof LIGHT;
}) {
  return (
    <div style={{ marginBottom: 28 }}>
      {eyebrow && (
        <div style={{
          fontFamily: '"JetBrains Mono", monospace',
          fontSize: 11, letterSpacing: '0.1em', textTransform: 'uppercase',
          color: c.accent, marginBottom: 10,
        }}>{eyebrow}</div>
      )}
      <h1 style={{
        fontFamily: '"Inter Tight", "Inter", sans-serif',
        fontSize: 'clamp(24px, 4vw, 32px)', fontWeight: 600,
        letterSpacing: '-0.025em', margin: 0, lineHeight: 1.1,
        color: c.text,
      }}>{title}</h1>
      {sub && (
        <p style={{
          margin: '10px 0 0', fontSize: 14, color: c.textDim,
          lineHeight: 1.55, maxWidth: 580, fontFamily: 'Inter, sans-serif',
        }}>{sub}</p>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// WIZARD FOOTER
// ─────────────────────────────────────────────────────────────────────────────

interface FooterProps {
  c: typeof LIGHT;
  onBack?: () => void;
  onNext: () => void;
  onSaveDraft: () => void;
  nextLabel?: string;
  backLabel?: string;
  warn?: string;
  nextDisabled?: boolean;
  /** True while "Save draft & exit" is saving the sale to the account. */
  saveDraftBusy?: boolean;
}
function WizardFooter({ c, onBack, onNext, onSaveDraft, nextLabel = 'Continue', backLabel = 'Back', warn, nextDisabled, saveDraftBusy = false }: FooterProps) {
  return (
    // Sticky via classes (not inline) so it can clear the fixed 56px mobile bottom tab bar (same offsets as the item form action bar).
    // On a phone the buttons are one row at any width: "Save draft & exit" goes on two lines when there is no room. The
    // warning has a row of its own above them.
    <div className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom,0px))] md:bottom-0 z-30 grid grid-cols-[minmax(0,1fr)_auto] sm:flex sm:justify-between items-center gap-3 px-4 sm:px-6 py-3 sm:py-4" style={{
      borderTop: `1px solid ${c.border}`,
      background: c.bg,
    }}>
      <button
        type="button"
        onClick={onSaveDraft}
        disabled={saveDraftBusy}
        style={{
          fontSize: 13, color: c.textDim, cursor: saveDraftBusy ? 'wait' : 'pointer',
          background: 'none', border: 'none', padding: '6px 0', minHeight: 44,
          fontFamily: 'Inter, sans-serif', textAlign: 'left', lineHeight: 1.3,
        }}
      >
        {saveDraftBusy ? 'Saving…' : <>💾 Save draft &amp; exit</>}
      </button>
      {warn && (
        <span className="col-span-2 row-start-1 sm:ml-auto" style={{
          fontSize: 12, color: c.warn,
          fontFamily: 'Inter, sans-serif',
        }}>⚠ {warn}</span>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, whiteSpace: 'nowrap' }}>
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            style={{
              padding: '9px 16px', borderRadius: 8, minHeight: 44,
              background: 'transparent', color: c.text,
              border: `1px solid ${c.borderStrong}`,
              fontWeight: 500, fontSize: 13, cursor: 'pointer',
              fontFamily: 'Inter, sans-serif',
            }}
          >{backLabel}</button>
        )}
        <button
          type="button"
          onClick={onNext}
          disabled={nextDisabled}
          style={{
            padding: '11px 20px', borderRadius: 8, minHeight: 44,
            background: nextDisabled ? c.chipBg : c.accent,
            color: nextDisabled ? c.textFaint : c.accentInk,
            border: 'none', fontWeight: 600, fontSize: 14,
            cursor: nextDisabled ? 'not-allowed' : 'pointer',
            fontFamily: 'Inter, sans-serif',
            display: 'flex', alignItems: 'center', gap: 6,
          }}
        >{nextLabel} →</button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 1 — Sale type + name
// ─────────────────────────────────────────────────────────────────────────────

interface Step1Props {
  c: typeof LIGHT;
  form: WizardFormData;
  setForm: React.Dispatch<React.SetStateAction<WizardFormData>>;
  // ADR vendor-booth-sale-onboarding-gate (2026-09-25): null = not fetched yet (or saleType
  // isn't BOOTH). Owned by CreateSalePage so the same fetch also drives validateStep/publish.
  vendorBooths: VendorBoothOption[] | null;
  vendorBoothsLoading: boolean;
  /** The check itself failed, so we do not know how many booths they have (not the same as zero). */
  vendorBoothsError: boolean;
  onRetryVendorBooths: () => void;
}
function Step1({ c, form, setForm, vendorBooths, vendorBoothsLoading, vendorBoothsError, onRetryVendorBooths }: Step1Props) {
  const [showDescription, setShowDescription] = useState(!!form.description);

  const selectedTile = SALE_TYPE_TILES.find(t => t.key === form.saleType);

  // ADR vendor-booth-sale-onboarding-gate (2026-09-25)
  const showBoothOnboarding = form.saleType === 'BOOTH' && !vendorBoothsLoading && vendorBooths !== null && vendorBooths.length === 0;
  const showBoothPicker = form.saleType === 'BOOTH' && !vendorBoothsLoading && vendorBooths !== null && vendorBooths.length > 1;
  const showBoothError = form.saleType === 'BOOTH' && vendorBoothsError;
  const showBoothChecking = form.saleType === 'BOOTH' && !vendorBoothsError && (vendorBoothsLoading || vendorBooths === null);

  return (
    <div style={{ padding: '0 0 24px' }}>
      <WizardHeader
        eyebrow="Step 1 of 5"
        title="What kind of sale are you putting on?"
        sub="A sale is the event: what kind, when, and where. You'll add the things you're selling right after."
        c={c}
      />

      {/* Guided first-sale flow (2026-10-12): a sale is the event, items come next. */}
      <ol
        aria-label="How it works"
        style={{
          listStyle: 'none', margin: '0 0 20px', padding: 0,
          display: 'flex', flexWrap: 'wrap', gap: 8,
          fontFamily: 'Inter, sans-serif',
        }}
      >
        {['Set up the sale', 'Add your items', 'Shoppers browse and buy'].map((label, i) => (
          <li
            key={label}
            style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '8px 12px', borderRadius: 999,
              background: c.chipBg, border: `1px solid ${c.border}`,
              fontSize: 13, color: c.text,
            }}
          >
            <span
              aria-hidden="true"
              style={{
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                width: 20, height: 20, borderRadius: 999,
                background: i === 0 ? c.accent : c.surfaceElevated,
                color: i === 0 ? c.accentInk : c.textDim,
                border: i === 0 ? 'none' : `1px solid ${c.border}`,
                fontSize: 11, fontWeight: 600,
              }}
            >{i + 1}</span>
            <span><span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>{i + 1}. </span>{label}</span>
          </li>
        ))}
      </ol>

      <SaleTypePicker
        tiles={SALE_TYPE_TILES}
        c={c}
        saleType={form.saleType}
        saleSubtype={form.saleSubtype}
        isCharitySale={form.isCharitySale}
        onType={(type) => setForm(f => pickSaleType(f, type))}
        onSubtype={(saleSubtype) => setForm(f => ({ ...f, saleSubtype }))}
        onCharity={(isCharitySale) => setForm(f => ({ ...f, isCharitySale }))}
      />

      {showBoothOnboarding ? (
        <div style={{
          padding: 24, marginBottom: 20,
          background: c.surface, border: `1.5px dashed ${c.borderStrong}`, borderRadius: 14,
        }}>
          <div style={{
            fontFamily: '"Inter Tight", "Inter", sans-serif',
            fontSize: 16, fontWeight: 600, color: c.text, marginBottom: 8,
          }}>You'll need a vendor booth first</div>
          <p style={{ fontSize: 13.5, color: c.textDim, lineHeight: 1.5, fontFamily: 'Inter, sans-serif', margin: 0 }}>
            You need a vendor booth before you can create this kind of sale. If a mall or
            market sent you a booth invite link, open it to claim your booth. Otherwise, ask
            the hub organizer to set one up for you.
          </p>
        </div>
      ) : (
        <>
      {/* Info note about online-only */}
      <div style={{
        marginBottom: 20, padding: '11px 14px', borderRadius: 8,
        background: c.surface, border: `1px solid ${c.border}`,
        fontSize: 12.5, color: c.textDim, fontFamily: 'Inter, sans-serif',
        display: 'flex', alignItems: 'center', gap: 8,
      }}>
        ℹ Online-only sales? Set that on the next step, "No physical address. Items ship to buyers".
      </div>

      {showBoothChecking && (
        <div
          role="status"
          style={{
            marginBottom: 20, padding: 20,
            background: c.surface, border: `1.5px dashed ${c.borderStrong}`, borderRadius: 14,
            fontSize: 13.5, color: c.textDim, fontFamily: 'Inter, sans-serif',
          }}
        >
          Checking your vendor booths...
        </div>
      )}

      {showBoothError && (
        <div
          role="alert"
          style={{
            marginBottom: 20, padding: 20,
            background: c.surface, border: `1.5px solid ${c.warn}`, borderRadius: 14,
            fontFamily: 'Inter, sans-serif',
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 600, color: c.text, marginBottom: 6 }}>
            Couldn't check your vendor booths
          </div>
          <p style={{ fontSize: 13.5, color: c.textDim, lineHeight: 1.5, margin: '0 0 12px' }}>
            Something went wrong on our side or with your connection. Try again to keep going.
          </p>
          <button
            type="button"
            onClick={onRetryVendorBooths}
            style={{
              minHeight: 44, padding: '10px 18px', borderRadius: 8,
              background: c.accent, color: c.accentInk, border: 'none',
              fontWeight: 600, fontSize: 14, cursor: 'pointer', fontFamily: 'Inter, sans-serif',
            }}
          >
            Try again
          </button>
        </div>
      )}

      {showBoothPicker && (
        <div style={{
          marginBottom: 20, padding: 20,
          background: c.surface, border: `1.5px solid ${c.accent}`, borderRadius: 14,
        }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: 'Inter, sans-serif' }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>
              Which vendor booth is this sale for?{' '}
              <span style={{ fontSize: 11, color: c.textDim, fontWeight: 400 }}>Required: you operate more than one</span>
            </span>
            <select
              value={form.vendorBoothId ?? ''}
              onChange={e => setForm(f => ({ ...f, vendorBoothId: e.target.value || null }))}
              required
              style={{
                padding: '11px 14px', borderRadius: 8,
                background: c.surfaceElevated,
                border: `1.5px solid ${form.vendorBoothId ? c.border : c.warn}`,
                fontSize: 14, color: c.text, fontFamily: 'Inter, sans-serif',
              }}
            >
              <option value="" disabled>Choose a booth…</option>
              {(vendorBooths ?? []).map(b => (
                <option key={b.id} value={b.id}>
                  {b.vendorName}{b.hub?.name ? ` (${b.hub.name})` : ''}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {/* Title section */}
      <div style={{
        padding: 24,
        background: c.surface, border: `1px solid ${c.border}`, borderRadius: 14,
      }}>
        <div style={{
          fontFamily: '"JetBrains Mono", monospace',
          fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase',
          color: c.textDim, marginBottom: 14,
        }}>Name your sale</div>

        <label style={{
          display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12,
          fontFamily: 'Inter, sans-serif',
        }}>
          <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>
            Sale name
          </span>
          <input
            type="text"
            value={form.title}
            onChange={e => setForm(f => ({ ...f, title: e.target.value }))}
            placeholder={selectedTile ? `e.g., ${TITLE_SUGGESTIONS[selectedTile.key][0]}` : 'e.g., Saturday Moving Sale on Elm St'}
            aria-describedby="sale-name-helper sale-name-hint"
            required
            style={{
              padding: '11px 14px', borderRadius: 8,
              background: c.surfaceElevated,
              border: `1.5px solid ${c.accent}`,
              fontSize: 14, color: c.text, fontFamily: 'Inter, sans-serif',
            }}
          />
        </label>
        <p id="sale-name-helper" style={{ margin: '-4px 0 12px', fontSize: 12, color: c.textDim, fontFamily: 'Inter, sans-serif' }}>
          Name the event, not an item. Shoppers see this on the map and in search.
        </p>

        <SaleNameHint
          id="sale-name-hint"
          value={form.title}
          suggestion={selectedTile ? TITLE_SUGGESTIONS[selectedTile.key][0] : undefined}
          onUseSuggestion={(name) => setForm(f => ({ ...f, title: name }))}
          c={c}
        />

        {/* Suggestions */}
        {selectedTile && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 14 }}>
            <span style={{
              fontSize: 10.5, color: c.textDim, alignSelf: 'center',
              fontFamily: '"JetBrains Mono", monospace', letterSpacing: '0.05em',
              marginRight: 4, textTransform: 'uppercase',
            }}>Suggestions</span>
            {TITLE_SUGGESTIONS[selectedTile.key].map(s => (
              <button
                key={s}
                type="button"
                onClick={() => setForm(f => ({ ...f, title: s }))}
                style={{
                  padding: '6px 12px', borderRadius: 999,
                  background: c.chipBg, color: c.text,
                  border: '1px solid transparent',
                  fontSize: 12.5, cursor: 'pointer', fontFamily: 'Inter, sans-serif',
                }}
              >{s}</button>
            ))}
          </div>
        )}

        {/* Description expander */}
        {!showDescription ? (
          <button
            type="button"
            onClick={() => setShowDescription(true)}
            style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '11px 14px', background: c.surfaceElevated,
              border: `1px dashed ${c.border}`, borderRadius: 8,
              color: c.textDim, fontSize: 13.5, cursor: 'pointer',
              fontFamily: 'Inter, sans-serif', width: '100%',
            }}
          >
            + Add a description for shoppers (optional)
          </button>
        ) : (
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: 'Inter, sans-serif' }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>
              Description <span style={{ fontSize: 11, color: c.textDim, fontWeight: 400 }}>Optional</span>
            </span>
            <textarea
              value={form.description}
              onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
              placeholder="Tell shoppers what to expect. Highlights, specialty items, condition of goods."
              rows={3}
              style={{
                padding: '11px 14px', borderRadius: 8,
                background: c.surfaceElevated,
                border: `1.5px solid ${c.border}`,
                fontSize: 14, color: c.text, fontFamily: 'Inter, sans-serif',
                resize: 'vertical',
              }}
            />
          </label>
        )}
      </div>
        </>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 2 — Dates & location
// ─────────────────────────────────────────────────────────────────────────────

interface Step2Props {
  c: typeof LIGHT;
  form: WizardFormData;
  setForm: React.Dispatch<React.SetStateAction<WizardFormData>>;
  validationErrors: Record<string, string>;
  setValidationErrors: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  // 2026-09-25 (vendor-booth-hub-autofill-adr): needed so Step2 can show the selected
  // booth's hub hoursText/address as a read-only hint. CI fix (S-create-sale-ci-fail,
  // 2026-09-25): this was referenced here without ever being added to Step2Props/the
  // Step2 call site -- only Step1Props had it -- so `vendorBooths` was simply undefined
  // in Step2's scope. tsc caught it in CI (not locally, per this session's known broken
  // local typescript symlink) as TS2304 at the three usage sites below.
  vendorBooths: VendorBoothOption[] | null;
}
function Step2({ c, form, setForm, validationErrors, setValidationErrors, vendorBooths }: Step2Props) {
  const [showEntrance, setShowEntrance] = useState(!!(form.entranceNote));

  const isRetail = form.saleType === 'RETAIL';

  const dateProblems = saleDateProblems(form);
  const validateDates = () => setValidationErrors({ ...dateProblems });
  const shownProblems = shownSaleDateProblems(validationErrors, dateProblems);

  const inputStyle: React.CSSProperties = {
    padding: '11px 14px', borderRadius: 8, width: '100%', minWidth: 0, boxSizing: 'border-box',
    background: c.surfaceElevated, border: `1.5px solid ${c.border}`,
    fontSize: 14, color: c.text, fontFamily: 'Inter, sans-serif',
  };

  return (
    <div style={{ padding: '0 0 24px' }}>
      <WizardHeader
        eyebrow="Step 2 of 5"
        title="When and where?"
        sub={isRetail ? 'Set your store address. Retail stores stay live automatically.' : 'Pick the day(s) you\'ll be open and the address shoppers should drive to.'}
        c={c}
      />

      {/* Online Only toggle */}
      <div style={{
        marginBottom: 20, padding: '14px 18px',
        background: form.isOnlineOnly ? c.accentSoft : c.surface,
        border: `1px solid ${form.isOnlineOnly ? c.accent : c.border}`,
        borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16,
      }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 500, color: c.text, fontFamily: 'Inter, sans-serif' }}>
            Online Only. No physical address
          </div>
          <div style={{ fontSize: 12, color: c.textDim, marginTop: 2, fontFamily: 'Inter, sans-serif' }}>
            Items ship to buyers. Address section hides.
          </div>
        </div>
        <ToggleSwitch
          on={form.isOnlineOnly}
          onToggle={() => setForm(f => ({ ...f, isOnlineOnly: !f.isOnlineOnly }))}
          accent={c.accent}
          borderStrong={c.borderStrong}
          label="Online only, no physical address"
        />
      </div>

      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))',
        gap: 20,
      }}>
        {/* DATES panel */}
        {!isRetail && (
          <div style={{
            background: c.surface, border: `1px solid ${c.border}`,
            borderRadius: 14, padding: 22,
          }}>
            <div style={{
              fontFamily: '"JetBrains Mono", monospace',
              fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase',
              color: c.textDim, marginBottom: 14,
            }}>Dates</div>

            {/* A date box needs about 160px. On a phone two don't fit beside each other, so the end date goes below. */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))', gap: 12, marginBottom: 16 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontFamily: 'Inter, sans-serif' }}>
                <span style={{ fontSize: 12, fontWeight: 500, color: c.text }}>Start date</span>
                <input
                  type="date"
                  value={form.startDate}
                  onChange={e => setForm(f => ({ ...f, startDate: e.target.value }))}
                  onBlur={validateDates}
                  min={localDateString()}
                  required
                  style={{ ...inputStyle }}
                />
                {shownProblems.startDate && (
                  <span role="alert" style={{ fontSize: 11, color: c.error }}>{shownProblems.startDate}</span>
                )}
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontFamily: 'Inter, sans-serif' }}>
                <span style={{ fontSize: 12, fontWeight: 500, color: c.text }}>End date</span>
                <input
                  type="date"
                  value={form.endDate}
                  onChange={e => setForm(f => ({ ...f, endDate: e.target.value }))}
                  onBlur={validateDates}
                  min={form.startDate || localDateString()}
                  required
                  style={{ ...inputStyle }}
                />
                {shownProblems.endDate && (
                  <span role="alert" style={{ fontSize: 11, color: c.error }}>{shownProblems.endDate}</span>
                )}
              </label>
            </div>

            <div style={{
              paddingTop: 16, borderTop: `1px solid ${c.border}`,
            }}>
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12,
              }}>
                <span style={{ fontSize: 13, fontWeight: 500, color: c.text, fontFamily: 'Inter, sans-serif' }}>Hours</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: c.textDim, fontFamily: 'Inter, sans-serif' }}>
                  Same each day
                  <ToggleSwitch
                    on={form.sameHoursEachDay}
                    onToggle={() => {
                      setForm(f => withSameHoursEachDay(f, !f.sameHoursEachDay));
                      setValidationErrors({});
                    }}
                    accent={c.accent}
                    borderStrong={c.borderStrong}
                    label="Same hours each day"
                  />
                </div>
              </div>
              {!form.sameHoursEachDay ? (
                <SaleDayHoursFields
                  rows={saleDayRows(form)}
                  hasDates={!!form.startDate && form.endDate >= form.startDate}
                  onChange={dayHours => setForm(f => ({ ...f, dayHours }))}
                  onBlur={validateDates}
                  problem={shownProblems.hours}
                  input={{ style: { ...inputStyle, fontFamily: '"JetBrains Mono", monospace' } }}
                />
              ) : (
              <div style={TIME_PAIR}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontFamily: 'Inter, sans-serif' }}>
                  <span style={{ fontSize: 11.5, color: c.textDim }}>Open</span>
                  <input
                    type="time"
                    value={form.startTime}
                    onChange={e => setForm(f => ({ ...f, startTime: e.target.value, dayHours: [] }))}
                    onBlur={validateDates}
                    style={{ ...inputStyle, fontFamily: '"JetBrains Mono", monospace' }}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontFamily: 'Inter, sans-serif' }}>
                  <span style={{ fontSize: 11.5, color: c.textDim }}>Close</span>
                  <input
                    type="time"
                    value={form.endTime}
                    onChange={e => setForm(f => ({ ...f, endTime: e.target.value, dayHours: [] }))}
                    onBlur={validateDates}
                    style={{ ...inputStyle, fontFamily: '"JetBrains Mono", monospace' }}
                  />
                </label>
              </div>
              )}
              {form.sameHoursEachDay && shownProblems.hours && (
                <p role="alert" style={{ fontSize: 11, color: c.error, marginTop: 8, fontFamily: 'Inter, sans-serif' }}>
                  {shownProblems.hours}
                </p>
              )}
              <p style={{ fontSize: 11, color: c.textDim, marginTop: 8, fontFamily: 'Inter, sans-serif' }}>
                Times are in your local timezone.
              </p>
              {/* vendor-booth-hub-autofill-adr (2026-09-25): hoursText is freeform text the
                  hub owner typed (e.g. "Sat-Sun 9am-4pm") -- shown as a hint only, never
                  parsed into startTime/endTime. A wrong auto-parsed time would silently
                  publish incorrect public hours with no visible sign it was guessed. */}
              {form.saleType === 'BOOTH' && vendorBooths?.find(b => b.id === form.vendorBoothId)?.hub?.hoursText && (
                <p style={{ fontSize: 11, color: c.textDim, marginTop: 6, fontFamily: 'Inter, sans-serif' }}>
                  Venue hours on file: {vendorBooths.find(b => b.id === form.vendorBoothId)!.hub!.hoursText}
                </p>
              )}
            </div>
          </div>
        )}

        {/* LOCATION panel */}
        {!form.isOnlineOnly && (
          <div style={{
            background: c.surface, border: `1px solid ${c.border}`,
            borderRadius: 14, padding: 22,
          }}>
            <div style={{
              fontFamily: '"JetBrains Mono", monospace',
              fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase',
              color: c.textDim, marginBottom: 14,
            }}>Location</div>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14, fontFamily: 'Inter, sans-serif' }}>
              <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>
                Sale address{' '}
                <Tooltip content="Your exact address is shown to shoppers after the sale is published. It's used to show your sale on the map." />
              </span>
              <AddressAutocomplete
                id="address"
                name="address"
                value={form.address}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setForm(f => ({ ...f, address: e.target.value }))
                }
                onSuggestionSelected={(suggestion: {
                  address: string; city: string; state: string; zip: string; lat: number; lng: number;
                }) => {
                  setForm(f => ({
                    ...f,
                    address: suggestion.address,
                    city: suggestion.city,
                    state: suggestion.state,
                    zip: suggestion.zip,
                    placed: suggestion,
                  }));
                }}
                placeholder="123 Main St"
                required
              />
            </label>

            <div className="grid grid-cols-2 min-[360px]:grid-cols-[minmax(0,1fr)_80px_80px]" style={{ gap: 10, marginBottom: 16 }}>
              <label className="col-span-2 min-[360px]:col-span-1" style={{ display: 'flex', flexDirection: 'column', gap: 5, fontFamily: 'Inter, sans-serif' }}>
                <span style={{ fontSize: 11.5, color: c.textDim }}>City</span>
                <input
                  type="text"
                  value={form.city}
                  onChange={e => setForm(f => ({ ...f, city: e.target.value }))}
                  required
                  style={inputStyle}
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontFamily: 'Inter, sans-serif' }}>
                <span style={{ fontSize: 11.5, color: c.textDim }}>State</span>
                <input
                  type="text"
                  value={form.state}
                  onChange={e => setForm(f => ({ ...f, state: e.target.value }))}
                  maxLength={2}
                  required
                  style={inputStyle}
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontFamily: 'Inter, sans-serif' }}>
                <span style={{ fontSize: 11.5, color: c.textDim }}>ZIP</span>
                <input
                  type="text"
                  value={form.zip}
                  onChange={e => setForm(f => ({ ...f, zip: e.target.value }))}
                  required
                  style={inputStyle}
                />
              </label>
            </div>

            {/* vendor-booth-hub-autofill-adr (2026-09-25): the hub only stores one
                formatted address line (no separate city/state/zip on older hubs saved
                before 2026-09-25) -- when that's the case, show the raw line so the
                organizer can copy city/state/zip by eye instead of guessing/re-typing the
                whole address from memory. Next fills them in from a line that is complete. */}
            {form.saleType === 'BOOTH' && !form.city && (() => {
              const hub = vendorBooths?.find(b => b.id === form.vendorBoothId)?.hub;
              return hub?.address ? (
                <p style={{ fontSize: 11, color: c.textDim, marginTop: -8, marginBottom: 14, fontFamily: 'Inter, sans-serif' }}>
                  Venue address on file: {hub.address}. Copy the city/state/zip above.
                </p>
              ) : null;
            })()}

            {/* Map pin preview placeholder */}
            {pinFor(form, form.placed) && (
              <div style={{
                height: 120, borderRadius: 10, overflow: 'hidden',
                border: `1px solid ${c.border}`, marginBottom: 14,
                background: c.mapGround,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontSize: 13, color: c.text, fontFamily: 'Inter, sans-serif',
              }}>
                📍 {form.address}
              </div>
            )}

            {/* Entrance / parking */}
            <div style={{
              padding: 14, background: c.surfaceElevated, borderRadius: 10,
              border: `1px solid ${c.border}`,
            }}>
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: showEntrance ? 10 : 0,
              }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 500, color: c.text, fontFamily: 'Inter, sans-serif' }}>
                    Entrance &amp; parking
                  </div>
                  <div style={{ fontSize: 12, color: c.textDim, fontFamily: 'Inter, sans-serif' }}>
                    Optional. Note for shoppers on how to get in.
                  </div>
                </div>
                <ToggleSwitch
                  on={showEntrance}
                  onToggle={() => setShowEntrance(v => !v)}
                  accent={c.accent}
                  borderStrong={c.borderStrong}
                  label="Add an entrance and parking note"
                />
              </div>
              {showEntrance && (
                <textarea
                  value={form.entranceNote}
                  onChange={e => setForm(f => ({ ...f, entranceNote: e.target.value }))}
                  placeholder="Park on Caldwell. Side gate by the magnolia tree."
                  rows={2}
                  maxLength={150}
                  style={{
                    ...inputStyle,
                    resize: 'vertical',
                  }}
                />
              )}
            </div>
          </div>
        )}

        {/* Online Only message */}
        {form.isOnlineOnly && (
          <div style={{
            background: c.surface, border: `1px solid ${c.border}`,
            borderRadius: 14, padding: 22,
            display: 'flex', alignItems: 'center', gap: 16,
          }}>
            <div style={{ fontSize: 36 }}>🚢</div>
            <div>
              <div style={{ fontSize: 15, fontWeight: 600, color: c.text, fontFamily: '"Inter Tight", "Inter", sans-serif' }}>
                Ships nationwide
              </div>
              <div style={{ fontSize: 13, color: c.textDim, marginTop: 4, fontFamily: 'Inter, sans-serif' }}>
                No physical address required. Buyers will see "Ships nationwide" on your sale listing.
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Multi-location selector */}
      <div style={{ marginTop: 16 }}>
        <LocationSelector
          value={form.locationId}
          onChange={(locationId: string | null) => setForm(f => ({ ...f, locationId }))}
          label="Location"
          placeholder="Link to an existing location"
        />
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 3 — Photos
// ─────────────────────────────────────────────────────────────────────────────

interface Step3Props {
  c: typeof LIGHT;
  photoUrls: string[];
  setPhotoUrls: React.Dispatch<React.SetStateAction<string[]>>;
  /** Whether the photos of the draft on the server are here yet. */
  loading: PhotosLoading;
  onRetryLoading: () => void;
}
type PhotosLoading = 'done' | 'busy' | 'failed';
// Bug fix (2026-07-03 follow-up): Vercel's serverless-function proxy that fronts
// /api/* has a hard, non-configurable ~4.5MB request body cap. The prior fix routed this
// step through POST /api/upload/sale-photos correctly, but bundled every selected file
// into ONE multipart request -- a handful of full-resolution iPhone photos (commonly
// 3-8MB each) blows past that combined limit and Vercel rejects the whole request with
// FUNCTION_PAYLOAD_TOO_LARGE (HTTP 413) before it ever reaches our backend. Confirmed via
// direct curl against the live rewrite: a 3MB file returns 403 (reaches Express, auth
// fails as expected for an unauthenticated probe); a 4.5MB+ file returns 413 with a plain
// -text Vercel error page (no JSON body) -- which is why the generic "check your
// connection" fallback message showed regardless of the real cause.
// Fix: (1) downscale every photo client-side via canvas before upload -- mirrors the same
// canvas-resize approach already used in pages/organizer/add-items/[saleId].tsx -- so a
// single file is virtually always well under 1MB; (2) upload one file per request instead
// of bundling the whole batch, matching the one-file-per-call pattern every other working
// upload surface in this app already uses, so the combined-payload ceiling can't recur
// even for photos that don't compress well.
const MAX_UPLOAD_DIMENSION = 1920;
const UPLOAD_JPEG_QUALITY = 0.85;

function resizeImageFile(file: File): Promise<Blob> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      let { width, height } = img;
      if (width > MAX_UPLOAD_DIMENSION || height > MAX_UPLOAD_DIMENSION) {
        const scale = MAX_UPLOAD_DIMENSION / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) { resolve(file); return; }
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob((blob) => resolve(blob || file), 'image/jpeg', UPLOAD_JPEG_QUALITY);
    };
    img.onerror = () => { URL.revokeObjectURL(objectUrl); resolve(file); }; // fall back to original file if decode fails
    img.src = objectUrl;
  });
}

function Step3({ c, photoUrls, setPhotoUrls, loading, onRetryLoading }: Step3Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const { showToast } = useToast();

  const handleFileChange = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const uploads = Array.from(files).slice(0, 20 - photoUrls.length);
      const uploadResults = await Promise.allSettled(
        uploads.map(async (file) => {
          const resized = await resizeImageFile(file);
          const fd = new FormData();
          fd.append('photos', resized, file.name.replace(/\.\w+$/, '.jpg'));
          const res = await api.post('/upload/sale-photos', fd, {
            headers: { 'Content-Type': 'multipart/form-data' },
          });
          const url: string | undefined = res.data?.urls?.[0];
          if (!url) throw new Error('No URL returned');
          return url;
        })
      );

      const urls = uploadResults
        .filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled')
        .map(r => r.value);
      const failedCount = uploadResults.filter(r => r.status === 'rejected').length;

      if (failedCount > 0) {
        showToast(`${failedCount} photo${failedCount !== 1 ? 's' : ''} failed to upload. The rest were added. Try the failed one${failedCount !== 1 ? 's' : ''} again.`, 'error');
      }
      if (urls.length > 0) setPhotoUrls(prev => [...prev, ...urls].slice(0, 20));
    } catch {
      showToast('Photo upload failed. Check your connection and try again.', 'error');
    } finally {
      setUploading(false);
    }
  }, [photoUrls.length, setPhotoUrls]);

  const removePhoto = (idx: number) => {
    setPhotoUrls(prev => prev.filter((_, i) => i !== idx));
  };

  const movePhoto = (from: number, to: number) => {
    if (to < 0 || to >= photoUrls.length) return;
    setPhotoUrls(prev => {
      const arr = [...prev];
      const [item] = arr.splice(from, 1);
      arr.splice(to, 0, item);
      return arr;
    });
  };

  const recommended = 3;
  const count = photoUrls.length;
  const pct = Math.min(count / recommended, 1) * 100;

  return (
    <div style={{ padding: '0 0 24px' }}>
      <WizardHeader
        eyebrow="Step 3 of 5"
        title="Photos of the sale"
        sub="Show shoppers the setting: the house, the driveway, the tables. These are cover photos for the sale. You'll photograph each item after this."
        c={c}
      />

      {/* Counter strip */}
      <div style={{
        marginBottom: 18, display: 'flex', alignItems: 'center', gap: 14,
        padding: '14px 18px', background: c.surface,
        border: `1px solid ${c.border}`, borderRadius: 10,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{
            fontFamily: '"Inter Tight", "Inter", sans-serif',
            fontSize: 22, fontWeight: 600, color: c.text,
          }}>{count}</span>
          <span style={{ fontSize: 12.5, color: c.textDim, fontFamily: 'Inter, sans-serif' }}>
            of {recommended} recommended
          </span>
        </div>
        <div style={{ flex: 1, height: 6, borderRadius: 999, background: c.chipBg, overflow: 'hidden' }}>
          <div style={{
            width: `${pct}%`, height: '100%',
            background: count >= recommended ? c.success : c.accent,
            transition: 'width 0.3s',
          }} />
        </div>
        {count >= recommended && (
          <span style={{
            fontSize: 11.5, color: c.success,
            fontFamily: '"JetBrains Mono", monospace', letterSpacing: '0.03em',
          }}>✓ Above target</span>
        )}
      </div>

      {loading !== 'done' && (
        <p role="status" style={{ fontSize: 13.5, color: c.textDim, margin: '0 0 14px', fontFamily: 'Inter, sans-serif' }}>
          {loading === 'busy' ? 'Loading the photos this draft already has…' : (
            <>
              We couldn&apos;t load the photos this draft already has. They stay on your sale.{' '}
              <button
                type="button"
                onClick={onRetryLoading}
                style={{
                  minHeight: 44, padding: '0 4px', background: 'none', border: 'none', cursor: 'pointer',
                  color: c.text, fontWeight: 600, fontSize: 13.5, textDecoration: 'underline', fontFamily: 'Inter, sans-serif',
                }}
              >
                Try again
              </button>
            </>
          )}
        </p>
      )}

      {/* Photo grid */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))',
        gap: 12, marginBottom: 20,
      }}>
        {photoUrls.map((url, idx) => (
          <div key={url} style={{ position: 'relative', aspectRatio: '1/1' }}>
            <img
              src={url}
              alt={`Photo ${idx + 1}`}
              style={{
                width: '100%', height: '100%', objectFit: 'cover',
                borderRadius: 10, border: `1.5px solid ${idx === 0 ? c.accent : c.border}`,
              }}
            />
            {idx === 0 && (
              <div style={{
                position: 'absolute', top: 8, left: 8,
                padding: '3px 7px', borderRadius: 4,
                background: c.accent, color: c.accentInk,
                fontFamily: '"JetBrains Mono", monospace',
                fontSize: 9.5, letterSpacing: '0.08em', textTransform: 'uppercase', fontWeight: 600,
              }}>Cover</div>
            )}
            <div style={{
              position: 'absolute', bottom: 6, right: 6,
              display: 'flex', gap: 4,
            }}>
              {idx > 0 && (
                <button
                  type="button"
                  onClick={() => movePhoto(idx, idx - 1)}
                  aria-label={`Move photo ${idx + 1} left`}
                  style={{
                    width: 24, height: 24, borderRadius: 6,
                    background: 'rgba(0,0,0,0.55)', color: '#fff',
                    border: 'none', cursor: 'pointer', fontSize: 11,
                  }}
                >←</button>
              )}
              {idx < photoUrls.length - 1 && (
                <button
                  type="button"
                  onClick={() => movePhoto(idx, idx + 1)}
                  aria-label={`Move photo ${idx + 1} right`}
                  style={{
                    width: 24, height: 24, borderRadius: 6,
                    background: 'rgba(0,0,0,0.55)', color: '#fff',
                    border: 'none', cursor: 'pointer', fontSize: 11,
                  }}
                >→</button>
              )}
              <button
                type="button"
                onClick={() => removePhoto(idx)}
                aria-label={`Remove photo ${idx + 1}`}
                style={{
                  width: 24, height: 24, borderRadius: 6,
                  background: 'rgba(180,0,0,0.7)', color: '#fff',
                  border: 'none', cursor: 'pointer', fontSize: 12,
                }}
              >×</button>
            </div>
          </div>
        ))}

        {/* Upload drop zone */}
        {photoUrls.length < 20 && (
          <div
            onClick={() => fileInputRef.current?.click()}
            style={{
              aspectRatio: '1/1', borderRadius: 10,
              border: `1.5px dashed ${c.borderStrong}`,
              background: c.surface,
              display: 'flex', flexDirection: 'column',
              alignItems: 'center', justifyContent: 'center',
              gap: 8, cursor: 'pointer', color: c.textDim,
            }}
          >
            <div style={{
              width: 44, height: 44, borderRadius: 999, background: c.chipBg,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 20,
            }}>
              {uploading ? '⏳' : '📷'}
            </div>
            <div style={{ fontSize: 13, fontWeight: 500, color: c.text, fontFamily: 'Inter, sans-serif' }}>
              {uploading ? 'Uploading…' : 'Add photos'}
            </div>
            <div style={{
              fontSize: 11, color: c.textDim,
              fontFamily: '"JetBrains Mono", monospace',
            }}>JPG · PNG · HEIC · up to 20</div>
          </div>
        )}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        capture="environment"
        onChange={e => handleFileChange(e.target.files)}
        style={{ display: 'none' }}
        aria-label="Upload photos"
      />

      {/* Camera button (mobile primary) */}
      <div style={{ display: 'flex', gap: 10, marginBottom: 20 }}>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          style={{
            flex: 1, padding: '13px', borderRadius: 10,
            background: c.accent, color: c.accentInk,
            border: 'none', fontWeight: 600, fontSize: 15,
            cursor: 'pointer', fontFamily: 'Inter, sans-serif',
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
          }}
        >
          📷 Take / Upload Photo
        </button>
      </div>

      {/* Photo tips */}
      <div style={{
        padding: 18, background: c.accentSoft,
        border: `1px solid ${c.accentSoft}`,
        borderRadius: 10,
      }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10,
          color: c.accent, fontWeight: 500, fontSize: 13, fontFamily: 'Inter, sans-serif',
        }}>
          ✨ Photo tips that move the needle
        </div>
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
          gap: 12,
        }}>
          {[
            // Li, Simchi-Levi, Wu & Zhu, Management Science 69(9), 2023: 11.0% more bookings on average for the one listing
            // that uses its best photo layout, and the cover counts far more than the other photos.
            // https://ideas.repec.org/a/inm/ormnsc/v69y2023i9p5209-5233.html
            { stat: '+11%', text: 'bookings for an Airbnb listing with the best choice and order of photos, one study estimated. The cover counts most, so lead with a sharp, wide room shot.' },
            // EstateSales.org: sales with photos "get double and triple the views than sales without".
            // https://estatesales.org/university/take-good-estate-sale-photos
            { stat: '2 to 3×', text: 'the views for sales with photos over sales without, one estate sale site reports. Show 3+ rooms or sale areas so shoppers know what is there.' },
            { stat: 'One photo', text: 'is enough to start an item. Smart tagging suggests a title and price from it.' },
          ].map((t, i) => (
            <div key={i} style={{ fontSize: 12.5, color: c.textDim, fontFamily: 'Inter, sans-serif' }}>
              <div style={{
                fontFamily: '"Inter Tight", "Inter", sans-serif',
                fontSize: 18, fontWeight: 600, color: c.text, marginBottom: 3,
              }}>{t.stat}</div>
              {t.text}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 4 — Details
// ─────────────────────────────────────────────────────────────────────────────

interface Step4Props {
  c: typeof LIGHT;
  form: WizardFormData;
  setForm: React.Dispatch<React.SetStateAction<WizardFormData>>;
}
function Step4({ c, form, setForm }: Step4Props) {
  const isAuction = form.saleType === 'AUCTION';
  const isFlea = form.saleType === 'FLEA_MARKET';
  const isDormDash = form.saleType === 'DORM_DASH';
  const [customTag, setCustomTag] = useState('');

  const toggleTag = (tag: string) => {
    setForm(f => ({
      ...f,
      tags: f.tags.includes(tag)
        ? f.tags.filter(t => t !== tag)
        : [...f.tags, tag],
    }));
  };

  const addCustomTag = () => {
    const t = customTag.trim();
    if (t && !form.tags.includes(t)) {
      setForm(f => ({ ...f, tags: [...f.tags, t] }));
    }
    setCustomTag('');
  };

  const inputStyle: React.CSSProperties = {
    padding: '11px 14px', borderRadius: 8, width: '100%', boxSizing: 'border-box',
    background: c.surfaceElevated, border: `1.5px solid ${c.border}`,
    fontSize: 14, color: c.text, fontFamily: 'Inter, sans-serif',
  };

  return (
    <div style={{ padding: '0 0 24px' }}>
      <WizardHeader
        eyebrow={isAuction ? 'Step 4 of 5 · auction details' : isFlea ? 'Step 4 of 5 · market details' : isDormDash ? 'Step 4 of 5 · dorm dash' : 'Step 4 of 5'}
        title={isAuction ? 'Bidding, lots, and previews.' : 'What will shoppers find?'}
        sub={isAuction
          ? 'Auction-specific settings. These appear on the public listing and shape how items get added next.'
          : isDormDash
          ? 'Tags help shoppers filter by what they need. Tip: add room tags to your items (e.g. "Room 204", "Study") so shoppers can find what they\'re looking for.'
          : 'Tags help shoppers filter; notes go directly on the public listing. Both are optional but help conversion.'}
        c={c}
      />

      {/* TAGS */}
      <div style={{
        background: c.surface, border: `1px solid ${c.border}`,
        borderRadius: 14, padding: 22, marginBottom: 16,
      }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 8, fontFamily: 'Inter, sans-serif' }}>
          <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>
            Tags. What you'll find{' '}
            <span style={{ fontSize: 11, color: c.textDim, fontWeight: 400 }}>Pick a few or type your own.</span>
          </span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {TAG_OPTIONS.map(tag => (
              <button
                key={tag}
                type="button"
                onClick={() => toggleTag(tag)}
                style={{
                  padding: '7px 12px', borderRadius: 999,
                  background: form.tags.includes(tag) ? c.accentSoft : c.chipBg,
                  color: form.tags.includes(tag) ? c.accent : c.text,
                  border: `1px solid ${form.tags.includes(tag) ? c.accent : 'transparent'}`,
                  fontWeight: form.tags.includes(tag) ? 500 : 400,
                  fontSize: 12.5, cursor: 'pointer', fontFamily: 'Inter, sans-serif',
                }}
              >{tag}</button>
            ))}
            {/* Custom tags */}
            {form.tags.filter(t => !TAG_OPTIONS.includes(t)).map(tag => (
              <button
                key={tag}
                type="button"
                onClick={() => toggleTag(tag)}
                style={{
                  padding: '7px 12px', borderRadius: 999,
                  background: c.accentSoft, color: c.accent,
                  border: `1px solid ${c.accent}`,
                  fontWeight: 500, fontSize: 12.5, cursor: 'pointer',
                  fontFamily: 'Inter, sans-serif',
                }}
              >{tag} ×</button>
            ))}
            {/* Custom tag input */}
            <div style={{ display: 'flex', gap: 0 }}>
              <input
                type="text"
                value={customTag}
                onChange={e => setCustomTag(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addCustomTag(); } }}
                placeholder="+ Add custom"
                style={{
                  padding: '6px 10px', borderRadius: '999px 0 0 999px',
                  background: 'transparent', color: c.textDim,
                  border: `1px dashed ${c.borderStrong}`,
                  fontSize: 12.5, fontFamily: 'Inter, sans-serif',
                  width: 120,
                }}
              />
              <button
                type="button"
                onClick={addCustomTag}
                style={{
                  padding: '6px 10px', borderRadius: '0 999px 999px 0',
                  background: c.chipBg, color: c.text,
                  border: `1px dashed ${c.borderStrong}`, borderLeft: 'none',
                  fontSize: 12.5, cursor: 'pointer', fontFamily: 'Inter, sans-serif',
                }}
              >Add</button>
            </div>
          </div>
        </label>
      </div>

      {/* AUCTION extras */}
      {isAuction && (
        <div style={{
          background: c.surface, border: `1px solid ${c.border}`,
          borderRadius: 14, padding: 22, marginBottom: 16,
          display: 'flex', flexDirection: 'column', gap: 16,
        }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 8, fontFamily: 'Inter, sans-serif' }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>Bidding type</span>
            <div style={{ display: 'flex', gap: 8 }}>
              {['Timed online', 'Live in-person', 'Both'].map(opt => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => setForm(f => ({ ...f, biddingType: opt }))}
                  style={{
                    padding: '8px 14px', borderRadius: 999,
                    background: form.biddingType === opt ? c.accent : c.chipBg,
                    color: form.biddingType === opt ? c.accentInk : c.text,
                    border: 'none', fontSize: 13, cursor: 'pointer',
                    fontWeight: form.biddingType === opt ? 500 : 400,
                    fontFamily: 'Inter, sans-serif',
                  }}
                >{opt}</button>
              ))}
            </div>
          </label>

          {/* BUYER'S PREMIUM INPUT REMOVED (2026-08-17, Patrick-authorized). The premium goes
              into Stripe's application_fee_amount — it is FindA.Sale's revenue, not the
              organizer's — so an organizer-settable 0-50% box let an organizer set the
              platform's own income. It is now locked at the platform rate. The DISCLOSURE to
              shoppers is untouched; only the control is gone. "Cover the buyer's premium"
              (Sale.coversFee) is also untouched and still lets an organizer absorb it. */}
          <div style={{ fontSize: 12, color: c.textDim, maxWidth: 320, lineHeight: 1.5 }}>
            Winning bidders pay a {AUCTION_BUYER_PREMIUM_LABEL} buyer&apos;s premium on top of
            their bid. It is set by FindA.Sale and does not come out of your payout.
          </div>
        </div>
      )}

      {/* FLEA MARKET extras */}
      {isFlea && (
        <div style={{
          background: c.surface, border: `1px solid ${c.border}`,
          borderRadius: 14, padding: 22, marginBottom: 16,
          display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))', gap: 16,
        }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: 'Inter, sans-serif' }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>Approximate vendors</span>
            <input
              type="number"
              min={0}
              value={form.vendorCount}
              onChange={e => setForm(f => ({ ...f, vendorCount: e.target.value }))}
              placeholder="e.g., 40"
              style={inputStyle}
            />
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: 'Inter, sans-serif' }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>Recurring event</span>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 10,
              padding: '11px 14px', background: c.surfaceElevated,
              border: `1px solid ${c.border}`, borderRadius: 8,
            }}>
              <ToggleSwitch
                on={form.isRecurring}
                onToggle={() => setForm(f => ({ ...f, isRecurring: !f.isRecurring }))}
                accent={c.accent}
                borderStrong={c.borderStrong}
                label="Recurring event"
              />
              <span style={{ fontSize: 13, color: c.text }}>
                {form.isRecurring ? 'Recurring event' : 'One-time event'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* DORM DASH extras */}
      {isDormDash && (
        <div style={{
          background: c.surface, border: `1px solid ${c.border}`,
          borderRadius: 14, padding: 22, marginBottom: 16,
          display: 'flex', flexDirection: 'column', gap: 16,
        }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: 'Inter, sans-serif' }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>
              Dorm building{' '}
              <span style={{ fontSize: 11, color: c.textDim, fontWeight: 400 }}>e.g., North Hall, Room 204</span>
            </span>
            <input
              type="text"
              value={form.dormBuilding}
              onChange={e => setForm(f => ({ ...f, dormBuilding: e.target.value }))}
              placeholder="e.g., North Hall"
              maxLength={200}
              style={inputStyle}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: 'Inter, sans-serif' }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>
              Move-out deadline{' '}
              <span style={{ fontSize: 11, color: c.textDim, fontWeight: 400 }}>When you must be out. Shoppers see urgency</span>
            </span>
            <input
              type="date"
              value={form.moveOutDate}
              onChange={e => setForm(f => ({ ...f, moveOutDate: e.target.value }))}
              style={inputStyle}
            />
          </label>
        </div>
      )}

      {/* NOTES */}
      <div style={{
        background: c.surface, border: `1px solid ${c.border}`,
        borderRadius: 14, padding: 22, marginBottom: 16,
      }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: 'Inter, sans-serif' }}>
          <span style={{ fontSize: 13, fontWeight: 500, color: c.text }}>
            Day-of notes for shoppers{' '}
            <span style={{ fontSize: 11, color: c.textDim, fontWeight: 400 }}>Parking, entrance, sale rules. Public.</span>
          </span>
          <textarea
            value={form.notes}
            onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
            placeholder="Park along Caldwell. Side gate is open at 7:30 Friday for early-bird. Cash and Venmo preferred."
            rows={4}
            style={{
              ...inputStyle,
              resize: 'vertical',
            }}
          />
        </label>
      </div>

    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 5 — Review + publish
// ─────────────────────────────────────────────────────────────────────────────

interface Step5Props {
  c: typeof LIGHT;
  form: WizardFormData;
  photoCount: number;
  photosLoading: PhotosLoading;
  onPublish: () => void;
  onSaveDraft: () => void;
  onPreview: () => void;
  onSchedule: () => void;
  isSubmitting: boolean;
  canSchedule: boolean;
  tierLimitError: null | { current: number; tier: string; limit: number; upgradeUrl: string; message: string };
  onDismissTierError: () => void;
  // Bug fix (2026-07-03): Retail Mode (permanent storefront) requires TEAMS tier.
  // Previously a SIMPLE/PRO organizer who picked Storefront on Step 1 hit a dead-end
  // toast on publish with no way forward except starting the whole wizard over.
  retailTierError: null | { message: string; upgradeUrl: string };
  onDismissRetailTierError: () => void;
  onSwitchToFreeType: () => void;
  /** "Publish without items?" is open on top of this step. */
  dialogOpen: boolean;
}
function Step5({
  c, form, photoCount, photosLoading, onPublish, onSaveDraft, onPreview, onSchedule,
  isSubmitting, canSchedule, tierLimitError, onDismissTierError,
  retailTierError, onDismissRetailTierError, onSwitchToFreeType, dialogOpen,
}: Step5Props) {
  const typeLabel = SALE_TYPE_TILES.find(t => t.key === form.saleType)?.label || form.saleType;
  const planUp = nextPlanUp(tierLimitError?.tier);

  // Bug fix (2026-07-03): "Publish options" rail was a hard-coded 2-column CSS grid
  // (minmax(0,1fr) minmax(260px,340px)) with no responsive breakpoint anywhere in this
  // component, forcing a 260px+ second column on iPhone-width viewports (~375-430px) and
  // squeezing/overflowing the layout. Mirrors the existing mobile-detection pattern used
  // in pages/organizer/dashboard.tsx (matchMedia at the 768px md breakpoint).
  const [isMobileView, setIsMobileView] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mediaQuery = window.matchMedia('(max-width: 767px)');
    setIsMobileView(mediaQuery.matches);
    const handler = (e: MediaQueryListEvent) => setIsMobileView(e.matches);
    mediaQuery.addEventListener('change', handler);
    return () => mediaQuery.removeEventListener('change', handler);
  }, []);

  // The storefront panel is at the top of this step, and the buttons that bring it up are at the bottom. Each new one is
  // brought into view once the dialog is gone: that one hands the focus back to "Publish now", in a timeout set before this.
  const storefrontPanelRef = useRef<HTMLDivElement>(null);
  const storefrontPanelShown = useRef<typeof retailTierError>(null);
  useEffect(() => {
    if (!retailTierError || dialogOpen || storefrontPanelShown.current === retailTierError) return;
    const timer = window.setTimeout(() => {
      storefrontPanelShown.current = retailTierError;
      storefrontPanelRef.current?.focus({ preventScroll: true });
      storefrontPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [retailTierError, dialogOpen]);

  const summaryRows = [
    { icon: '🏷️', label: 'Sale type & title', value: `${typeLabel} · ${form.title || '(no title)'}` },
    {
      icon: '📅', label: 'Dates',
      value: form.saleType === 'RETAIL'
        ? 'Retail. Always live'
        : (form.startDate && form.endDate
          ? [describeSaleDates(form), ...describeSaleDays(form)].map(line => <div key={line}>{line}</div>)
          : '(dates not set)'),
    },
    {
      icon: '📍', label: 'Location',
      value: form.isOnlineOnly
        ? 'Ships nationwide'
        : (form.address ? `${form.address}, ${form.city}, ${form.state}` : '(address not set)'),
    },
    { icon: '📷', label: 'Photos', value: photosLoading !== 'done'
      ? (photosLoading === 'busy' ? 'Loading…' : "Couldn't load them. They stay on your sale.")
      : `${photoCount} photo${photoCount !== 1 ? 's' : ''}${photoCount > 0 ? ' · cover set' : ' · none added'}` },
    { icon: '📦', label: 'Items', value: "None yet. You'll add them next." },
    { icon: '✨', label: 'Tags', value: form.tags.length > 0 ? form.tags.join(', ') : 'None' },
    {
      icon: '📝', label: 'Notes',
      value: form.notes ? form.notes.substring(0, 80) + (form.notes.length > 80 ? '…' : '') : 'None',
    },
  ];

  return (
    <div style={{ padding: '0 0 24px' }}>
      <WizardHeader
        eyebrow="Step 5 of 5"
        title="Looks good. Ready to publish?"
        sub="Once you publish, the sale appears on the map, in search, and goes out to your followers. You can edit anything after."
        c={c}
      />

      {/* Retail Mode tier gate — dead-end fix: give the organizer a way forward */}
      {retailTierError && (
        <div
          ref={storefrontPanelRef}
          tabIndex={-1}
          role="group"
          aria-labelledby="storefront-needs-teams"
          style={{
            marginBottom: 20, padding: 18, borderRadius: 12,
            background: '#FFF3CD', border: '1px solid #F5C542',
            fontFamily: 'Inter, sans-serif',
          }}
        >
          <div id="storefront-needs-teams" style={{ fontWeight: 600, fontSize: 15, marginBottom: 6, color: '#856404' }}>
            Storefront requires TEAMS
          </div>
          <p style={{ fontSize: 13, color: '#664D03', marginBottom: 10 }}>
            An always-on Storefront is a TEAMS-tier feature. Upgrade to keep this as a
            Storefront, or switch to Yard Sale and publish immediately, free. One click,
            no re-entering anything.
          </p>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <Link
              href={retailTierError.upgradeUrl}
              style={{
                padding: '8px 16px', borderRadius: 8,
                background: c.accent, color: c.accentInk,
                fontWeight: 600, fontSize: 13, textDecoration: 'none',
              }}
            >Upgrade to TEAMS</Link>
            <button
              type="button"
              onClick={onSwitchToFreeType}
              disabled={isSubmitting}
              style={{
                padding: '8px 16px', borderRadius: 8,
                background: 'transparent', border: '1px solid #856404',
                color: '#856404', cursor: isSubmitting ? 'not-allowed' : 'pointer', fontSize: 13, fontWeight: 600,
                opacity: isSubmitting ? 0.6 : 1,
              }}
            >{isSubmitting ? 'Publishing…' : 'Switch to Yard Sale & publish now →'}</button>
            <button
              type="button"
              onClick={onDismissRetailTierError}
              style={{
                padding: '8px 12px', borderRadius: 8,
                background: 'transparent', border: '1px solid #856404',
                color: '#856404', cursor: 'pointer', fontSize: 13,
              }}
            >Dismiss</button>
          </div>
        </div>
      )}

      {/* Tier limit error */}
      {tierLimitError && (
        <div style={{
          marginBottom: 20, padding: 18, borderRadius: 12,
          background: '#FFF3CD', border: '1px solid #F5C542',
          fontFamily: 'Inter, sans-serif',
        }}>
          <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 6, color: '#856404' }}>
            Concurrent Sales Limit Reached
          </div>
          <p style={{ fontSize: 13, color: '#664D03', marginBottom: 10 }}>
            You&apos;re running <strong>{tierLimitError.current}</strong> active{' '}
            {tierLimitError.current === 1 ? 'sale' : 'sales'}. Your <strong>{tierLimitError.tier}</strong> plan allows{' '}
            <strong>{tierLimitError.limit}</strong> at a time.
            {planUp ? ` ${planUp.sales}` : ' End one to publish this one.'}
          </p>
          <div style={{ display: 'flex', gap: 10 }}>
            {planUp && <Link
              href={tierLimitError.upgradeUrl}
              style={{
                padding: '8px 16px', borderRadius: 8,
                background: c.accent, color: c.accentInk,
                fontWeight: 600, fontSize: 13, textDecoration: 'none',
              }}
            >Upgrade to {planUp.name}</Link>}
            <button
              type="button"
              onClick={onDismissTierError}
              style={{
                padding: '8px 12px', borderRadius: 8,
                background: 'transparent', border: '1px solid #856404',
                color: '#856404', cursor: 'pointer', fontSize: 13,
              }}
            >Dismiss</button>
          </div>
        </div>
      )}

      <div style={{
        display: 'grid',
        gridTemplateColumns: isMobileView ? '1fr' : 'minmax(0, 1fr) minmax(260px, 340px)',
        gap: 24, alignItems: 'start',
      }}>
        {/* Summary card */}
        <div style={{
          background: c.surface, border: `1px solid ${c.border}`,
          borderRadius: 14, padding: '4px 22px 20px',
        }}>
          {summaryRows.map((row, i) => (
            <div
              key={i}
              style={{
                display: 'flex', alignItems: 'flex-start', gap: 12,
                padding: '13px 0',
                borderBottom: i < summaryRows.length - 1 ? `1px solid ${c.border}` : 'none',
              }}
            >
              <div style={{
                width: 32, height: 32, borderRadius: 8, background: c.chipBg,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                flexShrink: 0, fontSize: 14,
              }}>{row.icon}</div>
              <div style={{ flex: 1 }}>
                <div style={{
                  fontSize: 10.5, color: c.textDim,
                  fontFamily: '"JetBrains Mono", monospace',
                  letterSpacing: '0.05em', textTransform: 'uppercase', marginBottom: 3,
                }}>{row.label}</div>
                <div style={{ fontSize: 13.5, color: c.text, fontFamily: 'Inter, sans-serif' }}>{row.value}</div>
              </div>
            </div>
          ))}
        </div>

        {/* Publish rail */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{
            background: c.surfaceElevated, border: `1px solid ${c.border}`,
            borderRadius: 14, padding: 20,
            display: 'flex', flexDirection: 'column', gap: 12,
          }}>
            <div style={{
              fontFamily: '"Inter Tight", "Inter", sans-serif',
              fontSize: 17, fontWeight: 600, color: c.text,
            }}>Publish options</div>

            <p style={{
              margin: 0, fontSize: 12.5, lineHeight: 1.5, color: c.textDim,
              fontFamily: 'Inter, sans-serif',
            }}>
              Next up: add your items. Your sale page shows the dates and place. Items are what shoppers browse and buy.
            </p>

            <button
              type="button"
              onClick={onPublish}
              disabled={isSubmitting}
              style={{
                width: '100%', padding: '14px', borderRadius: 10,
                background: isSubmitting ? c.chipBg : c.accent,
                color: isSubmitting ? c.textFaint : c.accentInk,
                border: 'none', fontWeight: 600, fontSize: 15,
                cursor: isSubmitting ? 'not-allowed' : 'pointer',
                fontFamily: 'Inter, sans-serif',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              }}
            >
              {isSubmitting ? 'Publishing…' : 'Publish now →'}
            </button>

            {/* Schedule (Pro/Teams only) */}
            <div style={{
              padding: 14, borderRadius: 10,
              background: c.surface, border: `1px solid ${c.border}`,
            }}>
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6,
              }}>
                <div style={{
                  fontSize: 13, fontWeight: 500, color: c.text, fontFamily: 'Inter, sans-serif',
                  display: 'flex', alignItems: 'center', gap: 8,
                }}>
                  Schedule
                  <span style={{
                    fontSize: 10, padding: '2px 7px', borderRadius: 999,
                    background: c.chipBg, color: c.textDim,
                    fontFamily: '"JetBrains Mono", monospace', letterSpacing: '0.04em',
                  }}>Pro · Teams</span>
                </div>
              </div>
              <button
                type="button"
                onClick={onSchedule}
                disabled={!canSchedule}
                style={{
                  width: '100%', padding: '10px', borderRadius: 8,
                  background: canSchedule ? c.chipBg : 'transparent',
                  color: canSchedule ? c.text : c.textDim,
                  border: `1px solid ${c.borderStrong}`,
                  fontSize: 13, cursor: canSchedule ? 'pointer' : 'not-allowed',
                  fontFamily: 'Inter, sans-serif',
                }}
              >
                {canSchedule ? 'Pick a date & time to go live' : 'Upgrade to schedule'}
              </button>
            </div>

            <button
              type="button"
              onClick={onSaveDraft}
              style={{
                width: '100%', padding: '11px', borderRadius: 10,
                background: 'transparent', color: c.text,
                border: `1px solid ${c.borderStrong}`,
                fontWeight: 500, fontSize: 13, cursor: 'pointer',
                fontFamily: 'Inter, sans-serif',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              }}
            >
              💾 Save as draft
            </button>
          </div>

          {/* The preview is the page of a saved draft, for its owner only (pages/organizer/preview-sale/[id].tsx), so this
              saves one first. The label says so. */}
          <button
            type="button"
            onClick={onPreview}
            disabled={isSubmitting}
            style={{
              padding: '14px', borderRadius: 10, minHeight: 44,
              background: 'transparent', border: `1px dashed ${c.borderStrong}`,
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              fontSize: 13, fontWeight: 500, color: c.text,
              cursor: isSubmitting ? 'not-allowed' : 'pointer', fontFamily: 'Inter, sans-serif',
            }}
          >
            👁 Save as draft and preview
          </button>

          {photoCount === 0 && (
            <div style={{
              padding: 12, borderRadius: 8,
              background: c.accentSoft, border: `1px solid ${c.accentSoft}`,
              fontSize: 12, color: c.accent, fontFamily: 'Inter, sans-serif',
            }}>
              ⚠ Sales without photos get far fewer views. Consider adding photos before publishing.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SUCCESS STATE
// ─────────────────────────────────────────────────────────────────────────────

interface SuccessStateProps {
  c: typeof LIGHT;
  saleTitle: string;
  saleId: string;
  onAddItems: () => void;
}
function SuccessState({ c, saleTitle, saleId, onAddItems }: SuccessStateProps) {
  // Under 520px the next-step row wraps and the button goes full width (same matchMedia
  // pattern as Step5's mobile detection).
  const [isNarrow, setIsNarrow] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 519px)');
    setIsNarrow(mq.matches);
    const handler = (e: MediaQueryListEvent) => setIsNarrow(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  // The organizer pressed Publish far down a longer page, so the browser would leave them at the footer of this one. A
  // jump and not a glide, so it needs no reduced-motion case. After a tick: the dialog that just closed moves focus too.
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      window.scrollTo(0, 0);
      headingRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div style={{
      minHeight: '100vh', background: c.bg, color: c.text,
      fontFamily: 'Inter, sans-serif', position: 'relative', overflow: 'hidden',
    }}>
      <div style={{
        position: 'absolute', inset: 0,
        background: `radial-gradient(circle at 50% 0%, ${c.accentSoft} 0%, transparent 55%)`,
      }} />
      <div style={{
        position: 'relative', maxWidth: 860, margin: '0 auto',
        padding: '64px 24px 48px',
      }}>
        <div style={{ textAlign: 'center', marginBottom: 36 }}>
          <div style={{
            width: 64, height: 64, margin: '0 auto 20px',
            borderRadius: 999, background: c.success, color: '#fff',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 28,
            boxShadow: `0 0 0 8px ${c.accentSoft}`,
          }}>✓</div>
          <div style={{
            fontFamily: '"JetBrains Mono", monospace',
            fontSize: 11, letterSpacing: '0.12em', textTransform: 'uppercase',
            color: c.success, marginBottom: 10,
          }}>Live now</div>
          <h1 ref={headingRef} tabIndex={-1} style={{
            fontFamily: '"Inter Tight", "Inter", sans-serif',
            fontSize: 'clamp(28px, 5vw, 40px)', fontWeight: 600, overflowWrap: 'anywhere',
            letterSpacing: '-0.025em', margin: 0, lineHeight: 1.1, color: c.text,
          }}>
            {saleTitle || 'Your sale'} is live.
          </h1>
          <p style={{
            fontSize: 15, color: c.textDim, marginTop: 12, lineHeight: 1.55,
            maxWidth: 520, margin: '12px auto 0',
          }}>
            Shoppers can find it on the map. Next, add the things you&apos;re selling so they have something to browse.
          </p>
        </div>

        {/* Next step */}
        <div style={{
          marginTop: 28, padding: 22,
          background: c.accentSoft, border: `1px solid ${c.accentSoft}`,
          borderRadius: 14, display: 'flex', alignItems: 'center', gap: 16,
          flexWrap: 'wrap',
        }}>
          <div style={{
            width: 44, height: 44, borderRadius: 10,
            background: c.accent, color: c.accentInk,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            flexShrink: 0, fontSize: 20,
          }}>🛒</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{
              fontFamily: '"Inter Tight", "Inter", sans-serif',
              fontSize: 17, fontWeight: 600, letterSpacing: '-0.01em', color: c.text,
            }}>Add your first item</div>
            <div style={{ fontSize: 13, color: c.textDim, marginTop: 3 }}>
              Snap one photo and Smart tagging suggests a title and price. Review, save, repeat.
            </div>
          </div>
          <button
            type="button"
            onClick={onAddItems}
            style={{
              padding: '12px 22px', borderRadius: 10,
              background: c.accent, color: c.accentInk,
              border: 'none', fontWeight: 600, fontSize: 14,
              cursor: 'pointer', fontFamily: 'Inter, sans-serif',
              flexShrink: 0, minHeight: 44,
              width: isNarrow ? '100%' : undefined,
            }}
          >Add your first item</button>
        </div>

        <div style={{
          marginTop: 18, display: 'flex', alignItems: 'center', gap: 16,
          justifyContent: 'center', fontSize: 13, color: c.textDim,
        }}>
          <Link href="/organizer/dashboard" style={{ color: c.textDim }}>
            I&apos;ll add items later
          </Link>
          <span>·</span>
          <Link href={`/sales/${saleId}`} style={{ color: c.textDim }}>
            View your sale page
          </Link>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PRO MODAL (first sale free pro)
// ─────────────────────────────────────────────────────────────────────────────

function ProModal({ c, saleId, onClose }: { c: typeof LIGHT; saleId: string; onClose: () => void }) {
  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      zIndex: 50, padding: 16,
    }}>
      <div style={{
        background: c.surfaceElevated, border: `1px solid ${c.border}`,
        borderRadius: 16, maxWidth: 420, width: '100%', padding: 32,
        fontFamily: 'Inter, sans-serif',
      }}>
        <h2 style={{
          fontFamily: '"Inter Tight", "Inter", sans-serif',
          fontSize: 22, fontWeight: 600, marginBottom: 12, color: c.text,
        }}>
          Your first sale is on PRO. On us 🎉
        </h2>
        <p style={{ fontSize: 14, color: c.textDim, marginBottom: 20, lineHeight: 1.6 }}>
          We&apos;ve unlocked PRO features for your first sale. Unlimited item listings, up to 10 photos per item, Smart auto-tagging, and priority placement on FindA.Sale.
        </p>
        <p style={{
          fontSize: 14, color: c.text, marginBottom: 20, lineHeight: 1.6,
          padding: '12px 14px', borderRadius: 10, background: c.accentSoft,
        }}>
          Your sale is live with no items yet. Shoppers can see the dates and place, but there&apos;s nothing to browse until you add the things you&apos;re selling.
        </p>
        <button
          type="button"
          onClick={onClose}
          autoFocus
          style={{
            width: '100%', padding: '14px', borderRadius: 10, minHeight: 44,
            background: c.accent, color: c.accentInk,
            border: 'none', fontWeight: 600, fontSize: 15, cursor: 'pointer',
          }}
        >
          Add your first item
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN PAGE
// ─────────────────────────────────────────────────────────────────────────────

const CreateSalePage: React.FC = () => {
  const router = useRouter();
  const { user, isLoading: authLoading } = useAuth();
  // 2026-10-23: one automatic verification-link resend per page visit on EMAIL_NOT_VERIFIED.
  const verificationResentRef = useRef(false);
  const { canAccess } = useOrganizerTier();
  const { showToast } = useToast();
  const isDark = useIsDark();
  const c = isDark ? DARK : LIGHT;

  const [currentStep, setCurrentStep] = useState(1);
  const [restored] = useState(() => (typeof window === 'undefined' ? null : readDraft()));
  const [form, setForm] = useState<WizardFormData>(() => (restored ? { ...DEFAULT_FORM, ...restored.form } : newForm()));
  // Was the form restored from a local draft on first render? Drives the "Start fresh" notice.
  const [restoredFromDraft, setRestoredFromDraft] = useState(!!restored);
  // The DRAFT sale this form was already saved as, if any. If POST /sales succeeded but the publish failed (tier limit,
  // network, empty-sale 409), a retry updates this sale instead of making another one.
  const [serverSale, setServerSale] = useState<DraftSale | null>(() => (restored ? draftSale(restored.form.draftKey) : null));
  const [saveDraftBusy, setSaveDraftBusy] = useState(false);
  // "Start fresh" notice for a restored draft whose dates already passed: dismissed by either button.
  const [staleDraftDismissed, setStaleDraftDismissed] = useState(false);
  const [photos, setPhotos] = useState<SalePhotos>(() => (restored ? parseStoredPhotos(restored.photos) : NO_PHOTOS));
  const photoUrls = photos.urls;
  const [photoEdits, setPhotoEdits] = useState(0); // changes made by the organizer, not the photos that came from the server
  const setPhotoUrls = useCallback((next: React.SetStateAction<string[]>) => {
    setPhotos(p => ({ ...p, urls: typeof next === 'function' ? next(p.urls) : next }));
    setPhotoEdits(n => n + 1);
  }, []);
  // The form and photos as they were opened, or last saved in this browser. The same again is nothing to save.
  const [openedAs] = useState(() => draftContent(form, photos));
  const keptContent = useRef(openedAs);
  const photosKnownFor = useRef<string | null>(null); // the server sale whose photos `photos.saved` are
  const [photosLoading, setPhotosLoading] = useState<PhotosLoading>('done');
  const [photosAttempt, setPhotosAttempt] = useState(0); // bumped by "Try again"
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});
  const [tierLimitError, setTierLimitError] = useState<null | {
    current: number; tier: string; limit: number; upgradeUrl: string; message: string;
  }>(null);
  const [retailTierError, setRetailTierError] = useState<null | { message: string; upgradeUrl: string }>(null);
  // The same refusal when only the draft is saved. That can be on any step, so it shows above the step.
  const [draftRefusal, setDraftRefusal] = useState<StorefrontRefusal | null>(null);
  const [showProModal, setShowProModal] = useState(false);
  const [publishedSaleId, setPublishedSaleId] = useState<string | null>(null);
  // Epoch 0: saved on this device, time unknown.
  const [lastSaved, setLastSaved] = useState<Date | null>(() => (restored ? new Date(restored.savedAt) : null));
  const [isClient, setIsClient] = useState(false);
  const [published, setPublished] = useState(false);
  // Guided first-sale flow (2026-10-12): a wizard sale always has zero items at publish time,
  // so "Publish now" opens a confirm that offers "Add items first" (save as draft -> add-items).
  const [showPublishDialog, setShowPublishDialog] = useState(false);
  const [publishDialogBusy, setPublishDialogBusy] = useState<'publish' | 'draft' | null>(null);

  // ADR vendor-booth-sale-onboarding-gate (2026-09-25): the user's own claimed vendor
  // booths, fetched lazily the first time 'BOOTH' is selected as the sale type (same
  // GET /api/vendor-booth/my-booths call MyVendorBoothsCard.tsx already makes). null =
  // not fetched yet (or the last check failed: vendorBoothsError); [] = fetched, zero booths
  // (onboarding panel gate).
  const [vendorBooths, setVendorBooths] = useState<VendorBoothOption[] | null>(null);
  const [vendorBoothsLoading, setVendorBoothsLoading] = useState(false);
  const [vendorBoothsError, setVendorBoothsError] = useState(false);
  const [vendorBoothsAttempt, setVendorBoothsAttempt] = useState(0); // bumped by "Try again"

  useEffect(() => {
    if (form.saleType !== 'BOOTH' || vendorBooths !== null || vendorBoothsLoading) return;
    let cancelled = false;
    setVendorBoothsLoading(true);
    setVendorBoothsError(false);
    api.get('/vendor-booth/my-booths')
      .then(response => {
        if (cancelled) return;
        setVendorBooths(Array.isArray(response.data) ? response.data : []);
      })
      .catch(() => {
        if (cancelled) return;
        // Fail closed: vendorBooths stays null, which blocks Next and publish just like zero
        // booths does. It is NOT recorded as zero booths, because that told people who have a
        // booth to go and get one when only the check had failed.
        setVendorBoothsError(true);
      })
      .finally(() => {
        if (!cancelled) setVendorBoothsLoading(false);
      });
    return () => {
      cancelled = true;
      // Switching to another sale type mid-check drops this request, so it can never clear the
      // loading flag itself. Clear it here or switching back to BOOTH would wait forever.
      setVendorBoothsLoading(false);
    };
    // Deliberately NOT depending on vendorBooths/vendorBoothsLoading: this effect's own
    // setVendorBoothsLoading(true) call changes vendorBoothsLoading, and if that were a
    // dependency, React tears this effect down (running the cleanup above, which sets
    // cancelled=true) and rebuilds it on the very next render -- before the in-flight
    // request can resolve. The stale closure's `cancelled` flag then silently discards the
    // real, successful response via the `if (cancelled) return` guards above, and the
    // rebuilt effect's own guard (vendorBoothsLoading is now true) blocks any replacement
    // fetch from starting, so state gets stuck at {vendorBooths: null, vendorBoothsLoading:
    // true} forever, no matter how many times the request actually succeeds server-side.
    // Only form.saleType (or a "Try again" tap, which bumps vendorBoothsAttempt after the last
    // request has settled) should gate when this effect (re)runs; vendorBooths/
    // vendorBoothsLoading are read once per run purely as one-shot guards.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.saleType, vendorBoothsAttempt]);

  // Step 1 is waiting on the booth check (drives the footer label and validateStep).
  const checkingVendorBooths =
    form.saleType === 'BOOTH' && !vendorBoothsError && (vendorBoothsLoading || vendorBooths === null);

  // Auto-select silently when exactly one claimed booth exists.
  useEffect(() => {
    if (form.saleType === 'BOOTH' && vendorBooths && vendorBooths.length === 1 && !form.vendorBoothId) {
      setForm(f => ({ ...f, vendorBoothId: vendorBooths[0].id }));
    }
  }, [form.saleType, vendorBooths, form.vendorBoothId]);

  // Past step 1 the kind of sale is chosen, so a booth sale gets the address and hours of its mall, once (lib/boothVenue.ts).
  // Continue does it itself; this is for a restored draft that goes on to step 2 before the booths are here.
  useEffect(() => {
    if (currentStep > 1) setForm(f => withBoothVenue(f, vendorBooths));
  }, [currentStep, form.saleType, form.vendorBoothId, vendorBooths]);

  useEffect(() => { setIsClient(true); }, []);

  // Auth guard — after all hooks
  useEffect(() => {
    if (!authLoading && (!user || !user.roles?.includes('ORGANIZER'))) {
      router.push(loginPath());
    }
  }, [authLoading, user, router]);

  // 2026-10-23 (first-sale QA): the draft is kept per browser, so on a shared device one account's half-finished sale showed
  // up in another account's wizard. Runs once the signed-in user is known; the page shows its loading state until then.
  const [draftOwnerChecked, setDraftOwnerChecked] = useState(false);
  const draftOwner = useRef<string | null>(null); // whose form this is
  useEffect(() => {
    if (authLoading || !user?.id || draftOwnerChecked) return;
    forgetOthersDrafts(user.id);
    let own = restored;
    if (restored && restored.owner !== user.id) {
      own = readDraft(); // the tab had somebody else's, the browser may still have one of this account
      const ownForm: WizardFormData = own ? { ...DEFAULT_FORM, ...own.form } : newForm();
      const ownPhotos = own ? parseStoredPhotos(own.photos) : NO_PHOTOS;
      setForm(ownForm);
      setPhotos(ownPhotos);
      keptContent.current = draftContent(ownForm, ownPhotos);
      setRestoredFromDraft(!!own);
      setServerSale(own && draftSale(own.form.draftKey));
      setLastSaved(own && new Date(own.savedAt));
    }
    if (own) keepDraftInTab(own);
    draftOwner.current = user.id;
    setDraftOwnerChecked(true);
  }, [authLoading, user?.id, draftOwnerChecked, restored]);

  // The photos of a new sale that was sent to the server without an answer so far. Also written down in the browser, because the
  // page may be loaded again before the next try (rememberPhotosSent in lib/saleDraft.ts).
  const photosSent = useRef<string[]>([]);
  const photosSentEarlier = useCallback(() => [...photosSent.current, ...photosSentFor(form.draftKey)], [form.draftKey]);

  // A draft that is on the server already: its photos.
  const serverSaleId = serverSale?.id;
  useEffect(() => {
    if (!draftOwnerChecked || !serverSaleId || photosKnownFor.current === serverSaleId) return;
    let current = true;
    setPhotosLoading('busy');
    getOwnSale(api, serverSaleId)
      .then(({ data }) => {
        if (!current) return;
        if (data?.status !== 'DRAFT') return setServerSale(null); // published meanwhile: this form doesn't touch it any more
        if (photosKnownFor.current !== serverSaleId) { // else it was saved meanwhile, and this answer is the older one
          photosKnownFor.current = serverSaleId;
          const sent = photosSentEarlier();
          setPhotos(p => seenPhotos(photosSentBefore(p, sent, data?.photoUrls), data?.photoUrls));
        }
        setPhotosLoading('done');
      })
      .catch((error) => {
        if (!current) return;
        if (error?.response?.status !== 404) return setPhotosLoading('failed');
        // The sale was deleted meanwhile. The photos known here go along to the new one.
        forgetDraftSale(form.draftKey, serverSaleId);
        setServerSale(null);
      });
    return () => {
      current = false;
      setPhotosLoading('done');
    };
  }, [draftOwnerChecked, serverSaleId, photosAttempt, form.draftKey, photosSentEarlier]);

  // Set once the sale of this form is on its own. The page can stay open after that (the "is live" screen, the PRO pop-up, the
  // way to add-items), and the autosave would bring the finished form back as the draft of the next sale.
  const wizardDone = useRef(false);

  // Auto-save in this browser: on every step transition, every 30 seconds, when the photos were changed and when the page is left
  const saveDraft = useCallback(() => {
    // Never write (or overwrite) a draft before it is known whose it is, and not under the name of whoever signed in since.
    if (!user?.id || !draftOwnerChecked || draftOwner.current !== user.id || wizardDone.current) return;
    if (isFinishedAs(form.draftKey, () => payloadContent(salePayload(form, photos.urls)))) return; // in another tab
    const now = new Date();
    if (storeDraft({ form: { ...form }, photos: JSON.stringify(photos), savedAt: now.getTime(), owner: user.id })) {
      keptContent.current = draftContent(form, photos);
      setLastSaved(now);
    }
  }, [form, photos, user?.id, draftOwnerChecked]);

  // An uploaded photo can't be typed again, so it doesn't wait for Continue. Counted together with the photos themselves, so
  // this runs once they are in `photos`, also when the upload ends on another step.
  const savedPhotoEdits = useRef(0);
  useEffect(() => {
    if (savedPhotoEdits.current === photoEdits) return;
    savedPhotoEdits.current = photoEdits;
    saveDraft();
  }, [photoEdits, saveDraft]);

  // Nobody asked for these saves, so only what is new: a form nobody touched makes no draft, and a tab left open doesn't replace
  // the later draft of another one.
  const saveIfNew = useCallback(() => {
    if (draftContent(form, photos) !== keptContent.current) saveDraft();
  }, [form, photos, saveDraft]);

  useEffect(() => {
    const id = setInterval(saveIfNew, 30_000);
    return () => clearInterval(id);
  }, [saveIfNew]);

  // A reload, a closed tab, or another app on a phone, which may never come back to this page.
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') saveIfNew(); };
    window.addEventListener('pagehide', saveIfNew);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', saveIfNew);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [saveIfNew]);

  // A link to another page of the site, or Back: the browser says nothing then, the page is only taken off the screen.
  const saveOnLeaving = useRef(saveIfNew);
  useEffect(() => { saveOnLeaving.current = saveIfNew; }, [saveIfNew]);
  useEffect(() => () => saveOnLeaving.current(), []);

  // Is a restored draft out of date? Any set start or end date before today counts.
  const restoredDraftIsStale = (() => {
    if (!restoredFromDraft) return false;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const past = (d: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d) && parseLocalDate(d) < today;
    return past(form.startDate) || past(form.endDate);
  })();
  const showStaleDraftNotice = restoredDraftIsStale && !staleDraftDismissed;

  const handleStartFresh = () => {
    forgetDraft(form.draftKey);
    setRestoredFromDraft(false);
    const fresh = newForm();
    setForm(fresh);
    setPhotos(NO_PHOTOS);
    keptContent.current = draftContent(fresh, NO_PHOTOS);
    setDraftRefusal(null);
    setServerSale(null);
    setLastSaved(null);
    setValidationErrors({});
    setTierLimitError(null);
    setRetailTierError(null);
    setStaleDraftDismissed(true);
    setCurrentStep(1);
    if (typeof window !== 'undefined') window.scrollTo(0, 0);
    showToast('Started a new sale.', 'success');
  };

  // An address needs its city and state, or nobody ever finds it on the map. A full address typed in the address line is
  // spread over the empty boxes. False (with a message) when the organizer has to complete or correct it.
  const checkAddress = (f: WizardFormData): boolean => {
    if (f.isOnlineOnly) return true;
    if (!f.address.trim()) {
      if (f.saleType === 'RETAIL') return true;
      showToast('Please enter a sale address.', 'error');
      return false;
    }
    const settled = settleAddress(f);
    if ('problem' in settled) {
      showToast(settled.problem, 'error');
      return false;
    }
    const { address, city, state, zip } = settled;
    setForm(prev => ({ ...prev, address, city, state, zip }));
    return true;
  };

  const validateStep = (step: number): boolean => {
    if (step === 1) {
      if (!form.saleType) {
        showToast('Please choose a sale type.', 'error');
        return false;
      }
      // ADR vendor-booth-sale-onboarding-gate (2026-09-25)
      if (form.saleType === 'BOOTH') {
        if (vendorBoothsError) {
          showToast("Couldn't check your vendor booths. Tap Try again.", 'error');
          return false;
        }
        if (vendorBoothsLoading || vendorBooths === null) {
          showToast('Still checking your vendor booths. Try again in a moment.', 'error');
          return false;
        }
        if (vendorBooths.length === 0) {
          showToast('You need a vendor booth before creating a Vendor Booth sale.', 'error');
          return false;
        }
        if (vendorBooths.length > 1 && !form.vendorBoothId) {
          showToast('Please choose which vendor booth this sale is for.', 'error');
          return false;
        }
      }
      if (!form.title.trim()) {
        showToast('Please enter a sale name.', 'error');
        return false;
      }
    }
    if (step === 2) {
      if (form.saleType !== 'RETAIL') {
        // An online-only sale may leave both dates open. Dates that are filled in have to make sense for every sale.
        if (!form.startDate !== !form.endDate || (!form.isOnlineOnly && !form.startDate)) {
          showToast(form.isOnlineOnly ? 'Please set both dates, or leave both open.' : 'Please set start and end dates.', 'error');
          return false;
        }
        const problems = saleDateProblems(form);
        setValidationErrors({ ...problems });
        const problem = firstSaleDateProblem(problems);
        if (problem) {
          showToast(`Please fix the dates. ${problem}`, 'error');
          return false;
        }
      }
      if (!checkAddress(form)) return false;
    }
    return true;
  };

  const handleNext = () => {
    if (!validateStep(currentStep)) return;
    saveDraft();
    if (currentStep === 1) setForm(f => withBoothVenue(f, vendorBooths));
    setCurrentStep(s => Math.min(s + 1, 5));
    window.scrollTo(0, 0);
  };

  const handleBack = () => {
    saveDraft();
    setCurrentStep(s => Math.max(s - 1, 1));
    window.scrollTo(0, 0);
  };

  // "Save draft & exit" (footer, every step). Bug fix 2026-10-13: this used to write localStorage
  // only and send the organizer to the dashboard, where no sale existed. It now saves the DRAFT
  // sale to the account on the same path as Step 5's "Save as draft", then opens add-items.
  // The local copy is always written first, so a failed save loses nothing.
  const handleSaveDraft = async () => {
    saveDraft();
    if (!form.saleType || !form.title.trim()) {
      showToast('Saved on this device. Choose a sale type and add a name to save it to your account.', 'error');
      setCurrentStep(1);
      window.scrollTo(0, 0);
      return;
    }
    setSaveDraftBusy(true);
    try {
      await handleSaveAsDraft();
    } finally {
      setSaveDraftBusy(false);
    }
  };

  const buildPayload = (f: WizardFormData = form) => salePayload(f, photoUrls);

  const photosAreSaved = (saleId: string, now: string[] | undefined) => {
    photosKnownFor.current = saleId;
    photosSent.current = [];
    forgetPhotosSent(form.draftKey);
    setPhotosLoading('done');
    setPhotos(p => seenPhotos(p, now ?? p.saved));
    // In this browser too, or a photo removed from the sale later would count as added here when the draft is restored.
    if (now) saveDraftPhotos(form.draftKey, { urls: now, saved: now });
  };

  // The location was deleted or belongs to someone else. It can only be picked again on step 2.
  const showLocationRefused = (error: unknown): boolean => {
    const data = (error as { response?: { data?: { code?: string; message?: string } } })?.response?.data;
    if (data?.code !== 'INVALID_LOCATION') return false;
    setForm(f => ({ ...f, locationId: null }));
    setCurrentStep(2);
    window.scrollTo(0, 0);
    showToast(data.message || 'Please choose another location.', 'error');
    return true;
  };

  // Shared publish call — used by both the normal Step5 "Publish now" button and the
  // one-click Retail-Mode-tier-gate recovery path below, so both go through identical
  // success/error handling instead of duplicating it.
  // Creates the DRAFT sale on the server, or updates the one this form was saved as before (duplicate-draft fix, 2026-10-13).
  // Returns the sale id plus the server's current status.
  // A sale that is no longer a draft is never saved over: what is in the form becomes a new one (lib/saleDraft.ts).
  const ensureServerSale = (payload: ReturnType<typeof buildPayload>): Promise<{ id: string; status: string | undefined; record: DraftSale }> => {
    const content = payloadContent(payload);
    return saveDraftSale({
      key: form.draftKey,
      content,
      mine: serverSale,
      statusOf: async (id) => (await getOwnSale(api, id)).data?.status,
      update: async (existing) => {
        // status is never accepted by the sale schema; leave it out of the update. Photos go by themselves, if changed here.
        const { status: _status, photoUrls: _photoUrls, ...updateBody } = payload;
        const { data, oldPinKept } = await saveSale(api, existing.id, { ...updateBody, onlyIfDraft: true });
        const here = photosSentBefore(photos, photosSentEarlier(), data?.photoUrls);
        const savedPhotos = photosChanged(here) ? await savePhotoChanges(api, existing.id, here, data?.photoUrls) : data?.photoUrls;
        photosAreSaved(existing.id, savedPhotos);
        const record: DraftSale = { ...existing, savedAs: content };
        rememberDraftSale(form.draftKey, record, user?.id ?? '');
        setServerSale(record);
        if (oldPinKept) showToast(OLD_PIN_KEPT, 'warning');
        return { id: existing.id, status: data?.status, record };
      },
      again: (sale, status) => ({ id: sale.id, status, record: sale }),
      // Deleted, published just now, or no longer ours. A 403 that says what is missing (a plan for a storefront, a vendor
      // booth) is about the kind of sale, so the draft stays.
      isGone: (error) => {
        const refused = (error as { response?: { status?: number; data?: { code?: string; error?: string } } })?.response;
        return refused?.status === 404 || refused?.data?.code === 'SALE_NOT_DRAFT' || (refused?.status === 403 && !refused.data?.code && !refused.data?.error);
      },
      create: async (idempotencyKey, update) => {
        const { lat, lng, ...withoutPin } = payload; // a new sale has no old position to drop
        photosSent.current = [...photosSent.current, ...payload.photoUrls];
        rememberPhotosSent(form.draftKey, payload.photoUrls, user?.id ?? '');
        const response = await api.post('/sales', { ...(lat === null || lng === null ? withoutPin : payload), idempotencyKey });
        const record: DraftSale = {
          id: response.data.id,
          isFirstSaleFreePro: !!response.data.isFirstSaleFreePro,
          firstSaleUnlocked: !!response.data.achievements?.some(
            (a: { key: string }) => a.key === 'FIRST_SALE_CREATED'
          ),
          savedAs: content,
        };
        // An earlier try did make the sale, and only its answer got lost. What was changed since goes on top of it.
        if (response.data.replay) {
          const { savedAs: _savedAs, ...made } = record;
          rememberDraftSale(form.draftKey, made, user?.id ?? '');
          setServerSale(made);
          return update(made);
        }
        photosAreSaved(record.id, payload.photoUrls);
        rememberDraftSale(form.draftKey, record, user?.id ?? '');
        setServerSale(record);
        return { id: record.id, status: response.data.status, record };
      },
    });
  };

  // The sale is on its own from here: published, or on to add its items.
  const wizardIsDone = (sale: DraftSale) => {
    wizardDone.current = true;
    finishDraft(form.draftKey, sale, user?.id ?? '');
    setServerSale(null);
  };

  const publishSale = async (
    payload: ReturnType<typeof buildPayload>,
    saleTypeForAnalytics: string,
    opts: { allowEmpty?: boolean } = {}
  ) => {
    setIsSubmitting(true);
    setTierLimitError(null);
    setRetailTierError(null);
    setDraftRefusal(null);
    // The draft this attempt saved, if any (verify-to-publish below sends the organizer on to add items).
    let saved: DraftSale | null = null;
    try {
      // createSale always makes a DRAFT (the sale schema never accepts a client status), so
      // publishing is a second call to the tier-gated PATCH /sales/:id/status endpoint
      // (P0 fix 2026-08-08, S1196). If that second call fails, the sale id is remembered and
      // the next attempt updates the same sale instead of creating another draft.
      const { id: saleId, status: currentStatus, record } = await ensureServerSale(payload);
      saved = record;

      // allowEmpty is only passed in after the organizer confirmed in PublishWithoutItemsDialog.
      // publishReadyItems (2026-10-23): a wizard sale normally has no items yet; if a resumed draft already
      // has some, the ready ones go live with it, same default as every other publish path.
      if (currentStatus !== 'PUBLISHED') {
        await publishSaleStatus(saleId, { allowEmpty: opts.allowEmpty === true, publishReadyItems: true });
      }

      setPublishedSaleId(saleId);

      // GA4 #470: sale_created conversion event
      if (typeof window !== 'undefined' && window.gtag) {
        window.gtag('event', 'sale_created', { sale_type: saleTypeForAnalytics.toLowerCase() });
      }

      wizardIsDone(record);

      if (record.isFirstSaleFreePro) {
        setShowProModal(true);
      } else if (record.firstSaleUnlocked) {
        showToast('🚀 Achievement Unlocked: Sale Launcher! +25 XP', 'success');
        setPublished(true);
      } else {
        setPublished(true);
      }
    } catch (error: unknown) {
      if (isEmptySalePublishError(error)) {
        // The server wants the organizer's yes before an empty sale goes live. Ask with the same
        // dialog Step 5 uses; its "Publish, then add items" retries with allowEmpty on the same sale.
        setShowPublishDialog(true);
        return;
      }
      if (showLocationRefused(error)) return;
      const err = error as { response?: { status: number; data: { code?: string; error?: string; message?: string; current?: number; tier?: string; limit?: number; upgradeUrl?: string } } };
      // ADR vendor-booth-sale-onboarding-gate (2026-09-25): belt-and-suspenders for a stale
      // tab that bypassed Step1's frontend gate (e.g. lost its claimed booth between load and
      // publish). Reuses the same onboarding messaging the Step1 panel shows.
      if (err.response?.status === 403 && err.response?.data?.code === 'EMAIL_NOT_VERIFIED' && saved) {
        // Verify to publish (2026-10-23): the sale itself is saved as a draft (creating one no longer needs a
        // verified email), only publishing does. Send a fresh link once, then let them keep going: add items.
        let linkSent = false;
        let undeliverable: string | null = null; // we can't mail that address: say so, a link will never arrive
        if (!verificationResentRef.current && user?.email) {
          verificationResentRef.current = true;
          try {
            await api.post('/auth/resend-verification', { email: user.email });
            linkSent = true;
          } catch (resendErr) {
            verificationResentRef.current = false;
            undeliverable = undeliverableEmailMessage(resendErr);
          }
        }
        if (undeliverable) {
          showToast(`Your sale is saved as a draft. You need to verify your email to publish it. ${undeliverable}`, 'warning');
        } else {
          showToast(
            `Your sale is saved as a draft. Verify your email to publish it${
              linkSent ? `: we just sent a new link to ${user?.email}` : ''
            }. You can add items while you wait.`,
            'info'
          );
        }
        wizardIsDone(saved);
        router.push(`/organizer/add-items/${saved.id}`);
      } else if (err.response?.status === 403 && err.response?.data?.code === 'EMAIL_NOT_VERIFIED') {
        // 2026-10-23: this used to fall through to the generic toast ("Check your inbox for a
        // verification link") with no way to get a new link. Organizers whose first link had
        // expired, or who never saw it, were stuck. Send a fresh link right away (the backend
        // rate-limits this endpoint to 3/hour), once per page visit.
        if (!verificationResentRef.current && user?.email) {
          verificationResentRef.current = true;
          try {
            await api.post('/auth/resend-verification', { email: user.email });
            showToast(`Please verify your email first. We just sent a new verification link to ${user.email}. Check your inbox and spam folder.`, 'error');
          } catch (resendErr) {
            verificationResentRef.current = false;
            showToast(undeliverableEmailMessage(resendErr) ?? (err.response.data.message || 'Please verify your email address before creating a sale.'), 'error');
          }
        } else {
          showToast(`Please verify your email first. We sent a verification link to ${user?.email ?? 'your email'}. Check your inbox and spam folder.`, 'error');
        }
      } else if (
        err.response?.status === 403 &&
        (err.response?.data?.error === 'NO_VENDOR_BOOTH' || err.response?.data?.error === 'INVALID_VENDOR_BOOTH')
      ) {
        showToast(
          err.response.data.message || 'You need a vendor booth before creating a Vendor Booth sale.',
          'error'
        );
      } else if (err.response?.status === 409 && err.response?.data?.code === 'TIER_LIMIT_EXCEEDED') {
        const data = err.response.data;
        setTierLimitError({
          current: data.current ?? 0,
          tier: data.tier ?? '',
          limit: data.limit ?? 0,
          upgradeUrl: data.upgradeUrl ?? '/pricing',
          message: data.message ?? 'Tier limit exceeded',
        });
        showToast(data.message || 'Tier limit exceeded', 'error');
      } else if (err.response?.status === 403 && err.response?.data?.code === 'RETAIL_MODE_REQUIRES_TEAMS') {
        // Bug fix (2026-07-03): this used to fall through to the generic "Failed to
        // create sale" toast with no way forward — organizer had no path to upgrade or
        // pick a different sale type without restarting the wizard.
        const data = err.response.data;
        setRetailTierError({
          message: data.message ?? 'Storefront requires TEAMS tier',
          upgradeUrl: data.upgradeUrl ?? '/pricing',
        });
        showToast('Storefront requires TEAMS. Upgrade to keep it, or switch to Yard Sale.', 'error');
      } else {
        const msg = err.response?.data?.message;
        showToast(msg || 'Failed to create sale', 'error');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePublish = async () => {
    if (!validateStep(currentStep)) return;
    if (!checkAddress(form)) {
      setCurrentStep(2);
      window.scrollTo(0, 0);
      return;
    }
    setShowPublishDialog(true);
  };

  const trackPublishChoice = (choice: 'publish' | 'items_first' | 'cancel') => {
    if (typeof window !== 'undefined' && window.gtag) {
      window.gtag('event', 'publish_without_items_choice', { choice });
    }
  };

  const handleDialogPublish = async () => {
    trackPublishChoice('publish');
    setPublishDialogBusy('publish');
    try {
      // The organizer just said yes to publishing with no items, so the server may skip its empty check.
      await publishSale(buildPayload(), form.saleType, { allowEmpty: true });
    } finally {
      // Success swaps in the success screen / PRO modal; an error closes the dialog so the
      // page's own error panel (tier limit, storefront, booth) is visible.
      setPublishDialogBusy(null);
      setShowPublishDialog(false);
    }
  };

  const handleDialogAddItemsFirst = async () => {
    trackPublishChoice('items_first');
    setPublishDialogBusy('draft');
    try {
      await handleSaveAsDraft();
    } finally {
      setPublishDialogBusy(null);
      setShowPublishDialog(false);
    }
  };

  const handleDialogCancel = () => {
    trackPublishChoice('cancel');
    setShowPublishDialog(false);
  };

  // Bug fix (2026-07-03, revised): Patrick pushed back on the first version of this fix —
  // switching sale type and dropping the organizer back on Step 2 to refill dates before
  // they could publish was still a dead end that would frustrate them, just a slower one.
  // This is now a genuine single click: switch to Estate Sale, fill in the only fields
  // Retail Mode never collects (start/end date — Step 2 already collects address/location
  // regardless of sale type, so that data is already present) with a sensible default
  // (the coming Saturday-Sunday, standard 9am-3pm hours), and publish immediately with
  // that merged form — no navigation, no re-entering anything already filled in.
  const getNextWeekendDates = (): { startDate: string; endDate: string } => {
    const today = new Date();
    const daysUntilSaturday = (6 - today.getDay() + 7) % 7 || 7;
    const start = new Date(today);
    start.setDate(today.getDate() + daysUntilSaturday);
    const end = new Date(start);
    end.setDate(start.getDate() + 1);
    return { startDate: localDateString(start), endDate: localDateString(end) };
  };

  const handleSwitchToFreeType = async () => {
    const defaults = getNextWeekendDates();
    const hours = { startTime: form.startTime || '09:00', endTime: form.endTime || '15:00' };
    // Dates from before the sale became a storefront are kept as a pair, if they still work.
    const keepDates = !!form.startDate && !!form.endDate && !firstSaleDateProblem(saleDateProblems({ ...form, ...hours }));
    const updatedForm: WizardFormData = {
      ...form,
      saleType: 'YARD',
      saleSubtype: 'yard',
      ...(keepDates ? {} : { ...defaults, sameHoursEachDay: true, dayHours: [] }),
      ...hours,
    };
    setForm(updatedForm);
    if (!checkAddress(updatedForm)) {
      setCurrentStep(2);
      return;
    }
    showToast(
      keepDates
        ? 'Switched to Yard Sale. Publishing now…'
        : `Switched to Yard Sale (${describeSaleDates(updatedForm)}. Editable after publish). Publishing now…`,
      'success'
    );
    await publishSale(buildPayload(updatedForm), 'YARD');
  };

  // Saves the sale to the account as a DRAFT (creating it, or updating the one this wizard already
  // created) and opens add-items. Shared by Step 5 "Save as draft", the footer "Save draft & exit"
  // and the dialog's "Add items first". On failure the local draft is kept and an error is shown.
  const handleSaveAsDraft = async (next: 'add-items' | 'preview-sale' = 'add-items') => {
    const toSave = withBoothVenue(form, vendorBooths); // from step 1 too, before Continue filled in the mall
    // Past dates are fine in a draft. An end before the start isn't: the server refuses it too.
    const problem = toSave.saleType === 'RETAIL' ? null : firstSaleDateProblem(saleDateProblems(toSave, { allowPast: true }));
    if (problem) {
      saveDraft();
      setValidationErrors({ ...saleDateProblems(toSave) });
      setCurrentStep(2);
      window.scrollTo(0, 0);
      showToast(`Please fix the dates. ${problem.replace(/\.$/, '')}. Your draft is still saved on this device.`, 'error');
      return;
    }
    setIsSubmitting(true);
    setRetailTierError(null);
    setDraftRefusal(null);
    try {
      const { id, status, record } = await ensureServerSale(buildPayload(toSave));
      wizardIsDone(record);
      showToast(status === 'PUBLISHED' ? 'This sale is already live. Add items next.' : next === 'preview-sale' ? 'Draft saved.' : 'Draft saved. Add items next.', 'success');
      router.push(status !== 'PUBLISHED' && next === 'preview-sale' ? `/organizer/preview-sale/${id}` : `/organizer/add-items/${id}`);
    } catch (error: unknown) {
      saveDraft();
      if (showLocationRefused(error)) return;
      setDraftRefusal(storefrontRefusal(error));
      const err = error as { response?: { data?: { message?: string } } };
      showToast(
        err.response?.data?.message
          ? `${err.response.data.message.replace(/[.\s]+$/, '')}. Your draft is still saved on this device.`
          : "We couldn't save your sale. Your draft is still saved on this device. Check your connection and try again.",
        'error'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const noPhotos = photoUrls.length === 0 && photosLoading === 'done';

  const handleSchedule = () => {
    showToast('Scheduling coming soon on Pro plan.', 'info');
  };

  if (!isClient || authLoading || (!!user?.id && !draftOwnerChecked)) {
    return (
      <div style={{ minHeight: '100vh', background: c.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Inter, sans-serif', color: c.textDim }}>
        Loading…
      </div>
    );
  }

  // Post-publish success screen
  if (published && publishedSaleId) {
    return (
      <>
        <Head><title>Sale Published. FindA.Sale</title></Head>
        {showProModal && (
          <ProModal
            c={c}
            saleId={publishedSaleId}
            onClose={() => {
              setShowProModal(false);
              router.push(`/organizer/add-items/${publishedSaleId}`);
            }}
          />
        )}
        <SuccessState
          c={c}
          saleTitle={form.title}
          saleId={publishedSaleId}
          onAddItems={() => router.push(`/organizer/add-items/${publishedSaleId}`)}
        />
      </>
    );
  }

  return (
    <>
      <Head>
        <title>Create Sale. FindA.Sale</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </Head>

      {showProModal && publishedSaleId && (
        <ProModal
          c={c}
          saleId={publishedSaleId}
          onClose={() => {
            setShowProModal(false);
            router.push(`/organizer/add-items/${publishedSaleId}`);
          }}
        />
      )}

      <PublishWithoutItemsDialog
        isOpen={showPublishDialog}
        onPublish={handleDialogPublish}
        onAddItemsFirst={handleDialogAddItemsFirst}
        onCancel={handleDialogCancel}
        busy={publishDialogBusy}
        addItemsFirstHelper="Your sale stays a draft until you publish it."
        needsVerification={user?.emailVerified === false}
      />

      <div style={{
        minHeight: '100vh', background: c.bg, color: c.text,
        fontFamily: 'Inter, sans-serif',
      }}>
        {/* Mobile step bar */}
        <div className="md:hidden">
          <MobileStepBar current={currentStep} c={c} />
        </div>

        <div style={{ display: 'flex', minHeight: '100vh' }}>
          {/* Desktop sidebar */}
          <div className="hidden md:block">
            <WizardSidebar current={currentStep} c={c} lastSaved={lastSaved} savedToAccount={!!serverSale} />
          </div>

          {/* Main content */}
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
            <main style={{
              flex: 1, padding: '36px 28px 24px',
              maxWidth: 900, width: '100%', margin: '0 auto', boxSizing: 'border-box',
            }}>
              {showStaleDraftNotice && (
                <div
                  role="status"
                  style={{
                    marginBottom: 24, padding: '16px 18px', borderRadius: 12,
                    background: c.accentSoft, border: `1px solid ${c.borderStrong}`,
                    color: c.text, fontFamily: 'Inter, sans-serif',
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 4 }}>
                    This is an older draft
                  </div>
                  <p style={{ margin: 0, fontSize: 14, color: c.textDim, lineHeight: 1.5 }}>
                    {form.title ? `"${form.title}" has` : 'It has'} dates that already passed. Start a new sale, or keep this one and pick new dates.
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 12 }}>
                    <button
                      type="button"
                      onClick={handleStartFresh}
                      style={{
                        minHeight: 44, padding: '10px 18px', borderRadius: 8,
                        background: c.accent, color: c.accentInk, border: 'none',
                        fontWeight: 600, fontSize: 14, cursor: 'pointer', fontFamily: 'Inter, sans-serif',
                      }}
                    >
                      Start fresh
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setStaleDraftDismissed(true);
                        if (currentStep < 2 && form.saleType && form.title.trim()) setCurrentStep(2);
                      }}
                      style={{
                        minHeight: 44, padding: '10px 18px', borderRadius: 8,
                        background: 'transparent', color: c.text, border: `1px solid ${c.borderStrong}`,
                        fontWeight: 500, fontSize: 14, cursor: 'pointer', fontFamily: 'Inter, sans-serif',
                      }}
                    >
                      Keep this draft
                    </button>
                  </div>
                </div>
              )}
              {draftRefusal && form.saleType === 'RETAIL' && (
                <StorefrontPlanNotice refusal={draftRefusal} onDismiss={() => setDraftRefusal(null)} className="mb-6">
                  Upgrade to save this storefront to your account, or pick another sale type on step 1. Your draft is still saved on this device.
                </StorefrontPlanNotice>
              )}
              {currentStep === 1 && (
                <Step1
                  c={c} form={form} setForm={setForm}
                  vendorBooths={vendorBooths}
                  vendorBoothsLoading={vendorBoothsLoading}
                  vendorBoothsError={vendorBoothsError}
                  onRetryVendorBooths={() => setVendorBoothsAttempt(n => n + 1)}
                />
              )}
              {currentStep === 2 && (
                <Step2
                  c={c} form={form} setForm={setForm}
                  validationErrors={validationErrors}
                  setValidationErrors={setValidationErrors}
                  vendorBooths={vendorBooths}
                />
              )}
              {currentStep === 3 && (
                <Step3
                  c={c} photoUrls={photoUrls} setPhotoUrls={setPhotoUrls}
                  loading={photosLoading} onRetryLoading={() => setPhotosAttempt(n => n + 1)}
                />
              )}
              {currentStep === 4 && (
                <Step4 c={c} form={form} setForm={setForm} />
              )}
              {currentStep === 5 && (
                <Step5
                  c={c}
                  form={form}
                  photoCount={photoUrls.length}
                  photosLoading={photosLoading}
                  onPublish={handlePublish}
                  onSaveDraft={() => handleSaveAsDraft()}
                  onPreview={() => handleSaveAsDraft('preview-sale')}
                  onSchedule={handleSchedule}
                  isSubmitting={isSubmitting}
                  canSchedule={canAccess('PRO')}
                  tierLimitError={tierLimitError}
                  onDismissTierError={() => setTierLimitError(null)}
                  retailTierError={retailTierError}
                  onDismissRetailTierError={() => setRetailTierError(null)}
                  onSwitchToFreeType={handleSwitchToFreeType}
                  dialogOpen={showPublishDialog}
                />
              )}
            </main>

            <WizardFooter
              c={c}
              onBack={currentStep > 1 ? handleBack : undefined}
              onNext={currentStep < 5 ? handleNext : handlePublish}
              onSaveDraft={handleSaveDraft}
              saveDraftBusy={saveDraftBusy}
              nextLabel={
                currentStep === 5
                  ? (isSubmitting ? 'Publishing…' : 'Publish now')
                  : currentStep === 3 && noPhotos
                  ? 'Skip photos'
                  : currentStep === 1 && checkingVendorBooths
                  ? 'Checking...'
                  : 'Continue'
              }
              warn={
                currentStep === 3 && noPhotos
                  ? 'Sales without photos get far fewer views'
                  : undefined
              }
              nextDisabled={
                (currentStep === 5 && isSubmitting) ||
                // ADR vendor-booth-sale-onboarding-gate (2026-09-25): mirrors validateStep(1)'s
                // BOOTH checks so the button itself visibly reflects the blocked state, not just
                // the click producing a toast.
                (currentStep === 1 && form.saleType === 'BOOTH' && (
                  vendorBoothsLoading ||
                  vendorBooths === null ||
                  vendorBooths.length === 0 ||
                  (vendorBooths.length > 1 && !form.vendorBoothId)
                ))
              }
            />
          </div>
        </div>
      </div>
    </>
  );
};

export default CreateSalePage;
