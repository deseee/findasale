import React, { useState, useRef, useCallback, useEffect } from 'react';
import BrightnessIndicator from './camera/BrightnessIndicator';
import { useVoiceInput } from '../hooks/useVoiceInput';
import api from '../lib/api';
import { computeCropRect } from '../lib/cropGeometry';
import { cameraTray } from '../lib/cameraTray';
import { useToast } from './ToastContext';
import PersonNotice from './PersonNotice';
import { SteadyTap } from '../lib/steadyTap';
import { useLeaveWarning } from '../hooks/useLeaveWarning';
import type { PersonCheck } from '../hooks/usePersonCheck';

/**
 * RapidCapture: Phase 14b camera overlay (refactored)
 *
 * Integrated camera experience matching design spec:
 * - Mode toggle (Rapidfire | Regular) built into camera top bar
 * - Carousel of rapidItems with "+" add-to buttons (rapidfire only)
 * - Mode-aware shutter button (amber gradient + ⚡ for rapidfire, deeper + for add-mode)
 * - Corner brackets: faint white, not blue
 * - Adding-to banner between carousel and shutter
 * - Mode hint text below top bar
 * - Gallery thumbnail on left of shutter row
 *
 * Opens fullscreen on mobile, centered modal on desktop (md+).
 */

// Persisted camera settings (Patrick, 2026-08-11): read on mount so the camera opens with
// the same guides/flash/WB/timer/crop-guide selection as last session instead of resetting
// every time. Deliberately excludes zoom, torch, and facingMode -- those are per-session
// device state, not durable preferences. (Zoom silently carrying over between shots was the
// wrong theory ruled out earlier this session for the crop-cutoff bug -- don't reintroduce
// that behavior here via persistence.)
type CropGuideOverlay = 'none' | 'thumbnail' | 'pinterest' | 'tiktok' | 'instagram';

interface RapidCaptureSettings {
  showCornerGuides: boolean;
  showLevelIndicator: boolean;
  showLightingIndicator: boolean;
  flashMode: 'off' | 'on' | 'auto' | 'torch';
  whiteBalance: string;
  timerSeconds: number;
  cropGuideOverlay: CropGuideOverlay;
}

const RAPID_CAPTURE_SETTINGS_KEY = 'findasale.rapidCaptureSettings';

function loadRapidCaptureSettings(): Partial<RapidCaptureSettings> {
  try {
    const raw = localStorage.getItem(RAPID_CAPTURE_SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; // SSR / storage blocked / corrupt JSON -- fall back to defaults
  }
}

function saveRapidCaptureSettings(settings: RapidCaptureSettings): void {
  try {
    localStorage.setItem(RAPID_CAPTURE_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // storage blocked or full -- not critical, silently skip
  }
}

// Reference ratios for the nested crop-guide overlay (2026-08-11). Keep these in sync with
// the real transforms: packages/frontend/lib/imageUtils.ts getThumbnailUrl (w_200,h_200,
// c_fill,g_auto -- 1:1, approximate, g_auto can shift it) and packages/backend/src/
// controllers/socialPostController.ts cropMap (pinterest ar_2:3, tiktok ar_9:16, instagram
// ar_4:5 -- all c_fill with NO g_auto, so these three are exact, not approximate). Numeric
// (width/height) rather than a Tailwind class string -- see computeContainBox below.
const CROP_GUIDE_RATIOS: Record<Exclude<CropGuideOverlay, 'none'>, { ratio: number; label: string }> = {
  thumbnail: { ratio: 1, label: 'Thumbnail crop' },
  pinterest: { ratio: 2 / 3, label: 'Pinterest crop' },
  tiktok: { ratio: 9 / 16, label: 'TikTok crop' },
  instagram: { ratio: 4 / 5, label: 'Instagram crop' },
};

// Bug fix (2026-08-11): the guide box was previously sized with CSS (aspect-ratio + a
// percentage height + max-width/max-height). Confirmed wrong on a real device twice --
// correctly centered after the double-inset fix, but the landscape (4:3) box stayed too
// narrow. Root cause: aspect-ratio combined with an explicit height and a max-width clamp
// does not reliably re-derive height from the clamped width on real mobile browsers (the
// spec behavior here is inconsistent across engines) -- the box quietly kept the too-tall
// height instead of shrinking to match the clamped width, so it read as "not wide enough."
// Replaced with plain, verifiable arithmetic against REAL measured pixel dimensions
// (viewfinderSize, from a ResizeObserver below) instead of trusting CSS to resolve it.
// This single function also replaces the old isLandscape-branching used to position the
// nested crop-guide (Layer 2) inside Layer 1 -- it naturally picks whichever dimension is
// the binding constraint for ANY pair of ratios, so a very tall inner ratio (e.g. TikTok
// 9:16) nested inside a portrait (3:4) Layer 1 is guaranteed to fit without a separate
// max-width/max-height safety clamp.
function computeContainBox(
  containerW: number,
  containerH: number,
  ratio: number, // width / height
  margin = 0
): { width: number; height: number; left: number; top: number } {
  const availW = Math.max(containerW - margin * 2, 0);
  const availH = Math.max(containerH - margin * 2, 0);
  let width = 0;
  let height = 0;
  if (availW > 0 && availH > 0) {
    if (availW / availH > ratio) {
      height = availH;
      width = availH * ratio;
    } else {
      width = availW;
      height = availW / ratio;
    }
  }
  return { width, height, left: (containerW - width) / 2, top: (containerH - height) / 2 };
}

interface CapturedPhoto {
  blob: Blob;
  previewUrl: string;
  timestamp: number;
}

export interface RapidItem {
  id: string;
  thumbnailUrl?: string;
  draftStatus: 'DRAFT' | 'PENDING_REVIEW' | 'PUBLISHED';
  title?: string;
  category?: string;
  aiError?: string;
  photoUrls?: string[];
  autoEnhanced?: boolean;
  pendingPhotoRole?: 'FRONT' | 'BACK_STAMP' | 'DETAIL_DAMAGE' | 'LABEL_BRAND';
}

interface RapidCaptureProps {
  /** Called when user taps "Done" with all captured photos */
  onComplete: (photos: { blob: Blob; previewUrl: string }[]) => void;
  /** Called when the camera closes. Unsaved photos were asked about before. */
  onCancel: () => void;
  /** Max photos allowed (default 20) */
  maxPhotos?: number;
  /** Current capture mode: rapidfire = 1 photo per item, regular = up to 5 per item */
  mode: 'rapidfire' | 'regular';
  /** Called when mode toggle changes */
  onModeChange: (mode: 'rapidfire' | 'regular') => void;
  /** Array of rapid-captured items (rapidfire mode only) */
  rapidItems: RapidItem[];
  /** If set, current item being added to. Triggers add-mode UI. */
  addingToItemId: string | null;
  /** Called when user taps "+" on a rapidItems thumbnail */
  onAddToItem: (itemId: string) => void;
  /** Called when user taps a rapidItems thumbnail to preview it */
  onThumbnailTap: (itemId: string) => void;
  /** Called when user taps Review button: navigate to review page */
  onNavigateToReview: () => void;
  /** Count of items in PENDING_REVIEW state (for Review button badge) */
  readyCount: number;
  /** Called immediately when a photo is captured (before Done). Enables live carousel. */
  onPhotoCapture?: (photo: { blob: Blob; previewUrl: string }) => void;
  /** Called when user deletes a captured photo (regular mode only) */
  onDeletePhoto?: (index: number) => void;
  /** Called when user clicks "Enhance All" button */
  onEnhanceAll?: () => void;
  /** Quality overlay state (Tier 2 or 3 warning): renders overlay inside camera if set */
  qualityOverlay?: {
    /** The photo in question. Another key is another question. */
    key: string;
    tier: 2 | 3;
    onUsePhoto: () => void;
    onRetake: () => void;
    onSkip: () => void;
  } | null;
  /** Looks for people in new photos and holds the notice about them (hooks/usePersonCheck). Omit to go without. */
  personCheck?: PersonCheck;
  /** True when the caller crops photos to 4:3 before uploading (the camera on the Add Items page does). */
  cropsPhotos?: boolean;
  /**
   * "Retake" on a photo that has already left the camera. `previewUrl` is the one it was captured with; the
   * caller takes that photo off its item. Photos still waiting in the regular-mode tray never get here.
   */
  onRetakeCaptured?: (previewUrl: string) => void;
  /** Called when user clicks "Analyze" in regular mode */
  onAnalyze?: (photos: { blob: Blob; previewUrl: string }[]) => void | Promise<void>;
  /** Whether Analyze button is in loading state */
  isAnalyzing?: boolean;
  /**
   * Bug fix (2026-07-03): the parent page renders PreviewModal (thumbnail tap -> item
   * review/delete) as a fixed full-screen overlay ON TOP of this component while it stays
   * mounted underneath -- by design, so the camera doesn't have to restart between shots.
   * Reported symptom: after opening that preview and deleting the item, the camera feed
   * comes back frozen (stuck on the last frame) and only exiting the camera entirely
   * unsticks it. A getUserMedia video element that becomes fully covered by another
   * opaque element can have its decode/paint suspended by the browser (a known behavior,
   * particularly on iOS Safari) and does not reliably resume on its own once uncovered --
   * nothing in this component previously re-called videoRef.play() after that happens.
   * Pass true while something is covering the live feed; false (or omitted) once it's
   * gone -- this re-asserts play() on that transition instead of assuming the browser
   * resumes decoding by itself.
   */
  isObscured?: boolean;
  /**
   * Consignor-scoped capture session (2026-09-25): when set, shows a small persistent
   * banner inside the camera ("Capturing for: X") so the organizer never loses context
   * mid-shoot. The actual consignorId attribution happens server-side in the parent
   * page's upload calls -- this prop is purely a visibility aid inside the overlay.
   */
  consignorLabel?: string | null;
  /** Called when the organizer taps "End" on the in-camera consignor banner. */
  onEndConsignorSession?: () => void;
}

const RapidCapture: React.FC<RapidCaptureProps> = ({
  onComplete,
  onCancel,
  maxPhotos = 20,
  mode,
  onModeChange,
  rapidItems,
  addingToItemId,
  onAddToItem,
  onThumbnailTap,
  onNavigateToReview,
  readyCount,
  onPhotoCapture,
  onDeletePhoto,
  onEnhanceAll,
  qualityOverlay,
  personCheck,
  cropsPhotos = false,
  onRetakeCaptured,
  onAnalyze,
  isAnalyzing = false,
  isObscured = false,
  consignorLabel = null,
  onEndConsignorSession,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const carouselRef = useRef<HTMLDivElement>(null);
  // Real measured viewfinder pixel size (2026-08-11), feeds computeContainBox for the
  // crop-preview guide overlay -- see the ResizeObserver effect and computeContainBox above.
  const viewfinderRef = useRef<HTMLDivElement>(null);
  const [viewfinderSize, setViewfinderSize] = useState({ width: 0, height: 0 });

  const [photos, setPhotos] = useState<CapturedPhoto[]>([]);
  const [cameraReady, setCameraReady] = useState(false);
  const { showToast } = useToast();
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [flashEffect, setFlashEffect] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [coachingBannerDismissed, setCoachingBannerDismissed] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [zoomSupported, setZoomSupported] = useState(false);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number }>({ min: 1, max: 5 });
  const [showZoomHint, setShowZoomHint] = useState(false);
  const [focusRing, setFocusRing] = useState<{ x: number; y: number } | null>(null);
  const zoomHintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusRingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPinchDistance = useRef<number | null>(null);
  const focusRetriggerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [settingsPanelOpen, setSettingsPanelOpen] = useState(false);
  // Persisted settings (2026-08-11) -- read once as initial defaults; see
  // loadRapidCaptureSettings/saveRapidCaptureSettings above and the sync effect below.
  const storedSettings = loadRapidCaptureSettings();
  const [timerSeconds, setTimerSeconds] = useState(storedSettings.timerSeconds ?? 0);
  const [showCornerGuides, setShowCornerGuides] = useState(storedSettings.showCornerGuides ?? true);
  const [showLevelIndicator, setShowLevelIndicator] = useState(storedSettings.showLevelIndicator ?? true);
  const [showLightingIndicator, setShowLightingIndicator] = useState(storedSettings.showLightingIndicator ?? true);
  const [exposureCompensation, setExposureCompensation] = useState(0);
  const [whiteBalance, setWhiteBalance] = useState(storedSettings.whiteBalance ?? 'auto');
  const [flashMode, setFlashMode] = useState<'off' | 'on' | 'auto' | 'torch'>(storedSettings.flashMode ?? 'off');
  const [wbSubOpen, setWbSubOpen] = useState(false);
  // Crop-guide overlay selector (2026-08-11): which reference crop line shows nested inside
  // the real 4:3/3:4 crop boundary. 'thumbnail' matches what shipped earlier this session.
  const [cropGuideOverlay, setCropGuideOverlay] = useState<CropGuideOverlay>(storedSettings.cropGuideOverlay ?? 'thumbnail');
  const [cropGuideSubOpen, setCropGuideSubOpen] = useState(false);
  const [levelAngle, setLevelAngle] = useState(0);
  const [deviceSupportsOrientation, setDeviceSupportsOrientation] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Feature #331: Voice-to-tag state (per-thumbnail mic)
  const [voiceItemId, setVoiceItemId] = useState<string | null>(null);
  const [voiceIndicator, setVoiceIndicator] = useState<{ itemId: string; showing: boolean } | null>(null);

  // Feature #341: Multi-angle role prompts state
  const [showMultiAnglePrompt, setShowMultiAnglePrompt] = useState(false);
  const [pendingPhotoRole, setPendingPhotoRole] = useState<string | null>(null);
  const [firstPhotoTaken, setFirstPhotoTaken] = useState(false);

  // Landscape orientation detection: uses matchMedia for initial state + resize listener
  const [isLandscape, setIsLandscape] = useState(false);

  useEffect(() => {
    // Use window.innerWidth > innerHeight via resize event: fires reliably on all
    // mobile browsers (iOS Safari, Android Chrome) when orientation changes.
    // matchMedia 'change' is less reliable on some mobile WebKit versions.
    const update = () => setIsLandscape(window.innerWidth > window.innerHeight);
    update(); // set on mount

    window.addEventListener('resize', update);
    // Also subscribe to screen.orientation if available (fires before resize on some devices)
    screen.orientation?.addEventListener?.('change', update);

    return () => {
      window.removeEventListener('resize', update);
      screen.orientation?.removeEventListener?.('change', update);
    };
  }, []);

  // Persist settings across sessions (2026-08-11) -- writes on every change to the small
  // set of durable preferences (guides, level/lighting toggles, flash, WB, timer, crop-guide
  // selection). Deliberately excludes zoom/torch/facingMode -- see loadRapidCaptureSettings.
  useEffect(() => {
    saveRapidCaptureSettings({
      showCornerGuides,
      showLevelIndicator,
      showLightingIndicator,
      flashMode,
      whiteBalance,
      timerSeconds,
      cropGuideOverlay,
    });
  }, [showCornerGuides, showLevelIndicator, showLightingIndicator, flashMode, whiteBalance, timerSeconds, cropGuideOverlay]);

  // Track the viewfinder's REAL rendered pixel size (2026-08-11) -- feeds computeContainBox
  // for the crop-preview guide overlay. Fires on mount, on any resize (covers orientation
  // change too, since the row/column layout switch itself resizes this element), and on
  // isLandscape changes as a belt-and-suspenders re-measure in case the observer callback
  // and the React re-render land in different ticks.
  useEffect(() => {
    const el = viewfinderRef.current;
    if (!el) return;
    const measure = () => {
      setViewfinderSize({ width: el.clientWidth, height: el.clientHeight });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      // Very old browser fallback -- window resize still catches orientation changes.
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isLandscape]);

  const isRapidfire = mode === 'rapidfire';
  const inAddMode = addingToItemId !== null;
  const addingItem = inAddMode ? rapidItems.find((i) => i.id === addingToItemId) : null;
  const MAX_REGULAR = 5;

  // Regular mode: always worked out from the photos in the tray, so an update to another item can't change it.
  const tray = cameraTray(photos.length, addingItem?.photoUrls?.length ?? 0, MAX_REGULAR);
  const photosThisItem = tray.total;
  const canSaveTray = !isRapidfire && tray.canSave;
  useLeaveWarning(() => canSaveTray);
  // Set while asking what to do with an unsaved tray; it holds what the organizer was about to do.
  const [leavingTray, setLeavingTray] = useState<{ go: () => void } | null>(null);
  // Going back in the browser takes the camera away without a chance to ask, so the photos are saved then.
  const trayToSave = useRef<() => void>(() => {});
  trayToSave.current = () => {
    if (!canSaveTray || !onAnalyze) return;
    onAnalyze(photos.map(({ blob, previewUrl }) => ({ blob, previewUrl })));
    showToast(photos.length === 1 ? 'Your photo is being saved.' : `Your ${photos.length} photos are being saved.`, 'info');
  };
  useEffect(() => () => trayToSave.current(), []);
  // The next lighting question comes up in the same place, so a double tap must not answer both.
  const lightingTaps = useRef(new SteadyTap()).current;
  lightingTaps.show(qualityOverlay?.key ?? null);

  // Start camera on mount and when facingMode changes
  // Auto-scroll carousel to show newest thumbnail (rightmost) on each capture
  useEffect(() => {
    if (carouselRef.current && rapidItems.length > 0) {
      carouselRef.current.scrollLeft = carouselRef.current.scrollWidth;
    }
  }, [rapidItems.length]);

  // Subscribe to device orientation for live level indicator
  useEffect(() => {
    let mounted = true;

    const handleDeviceOrientation = (event: DeviceOrientationEvent) => {
      if (!mounted) return;
      // gamma is left/right tilt (-90 to +90)
      // For a camera pointing at a subject, gamma is the primary tilt axis
      const gamma = event.gamma ?? 0;
      setLevelAngle(-gamma); // Negate so bar rotates opposite to device tilt
      setDeviceSupportsOrientation(true);
    };

    // Request permission on iOS 13+
    if (typeof (DeviceOrientationEvent as any)?.requestPermission === 'function') {
      (DeviceOrientationEvent as any)
        .requestPermission()
        .then((permission: string) => {
          if (permission === 'granted') {
            window.addEventListener('deviceorientation', handleDeviceOrientation);
          }
        })
        .catch(() => {
          // Permission denied or not available: show static fallback
          setDeviceSupportsOrientation(false);
        });
    } else {
      // Android and older iOS
      window.addEventListener('deviceorientation', handleDeviceOrientation);
      setDeviceSupportsOrientation(true);
    }

    return () => {
      mounted = false;
      window.removeEventListener('deviceorientation', handleDeviceOrientation);
    };
  }, []);

  useEffect(() => {
    let mounted = true;

    const startCamera = async () => {
      // Stop existing stream before switching
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      setCameraReady(false);
      setTorchOn(false);

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: 1920 },
            height: { ideal: 1440 },
          },
          audio: false,
        });

        if (!mounted) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;

        // Check torch support on the video track
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack) {
          const capabilities = videoTrack.getCapabilities?.() as any;
          setTorchSupported(!!capabilities?.torch);

          // Feature 1: Attempt continuous autofocus
          try {
            if (capabilities?.focusMode?.includes?.('continuous')) {
              await videoTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' } as any] });
            }
          } catch {
            // Silently fail: not supported on this device/browser
          }

          // Feature 2: Detect zoom support
          if (capabilities?.zoom) {
            setZoomSupported(true);
            setZoomRange({ min: capabilities.zoom.min ?? 1, max: Math.min(capabilities.zoom.max ?? 5, 5) });
          }
        } else {
          setTorchSupported(false);
        }

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
          setCameraReady(true);
        }
      } catch (err: any) {
        if (!mounted) return;
        if (err.name === 'NotAllowedError') {
          setCameraError('Camera access denied. Please allow camera access in your browser settings.');
        } else if (err.name === 'NotFoundError') {
          setCameraError('No camera found on this device.');
        } else {
          setCameraError('Could not start camera. Try closing other apps using the camera.');
        }
      }
    };

    startCamera();

    return () => {
      mounted = false;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
      if (zoomHintTimer.current) clearTimeout(zoomHintTimer.current);
      if (focusRingTimer.current) clearTimeout(focusRingTimer.current);
      if (focusRetriggerTimer.current) clearTimeout(focusRetriggerTimer.current);
    };
  }, [facingMode]);

  // Bug fix (2026-07-03): re-assert play() when the live feed stops being covered by an
  // external overlay (e.g. PreviewModal closing after thumbnail-tap review/delete). See
  // the isObscured prop doc comment above for the full reasoning. play() is a safe no-op
  // if the video is already playing, so this only matters on the true->false transition
  // where the browser had actually suspended decode.
  useEffect(() => {
    if (isObscured) return;
    if (videoRef.current && streamRef.current) {
      videoRef.current.play().catch(() => {
        // Autoplay can reject if the tab lost focus in the same tick: not fatal, the
        // next user interaction (or the effect re-running) will retry.
      });
    }
  }, [isObscured]);

  // Phase 3: Pre-capture quality check (sample video brightness every 2 seconds)
  // Brightness sampling handled by BrightnessIndicator component

  const checkForPerson = personCheck?.check;

  // Capture a photo from the video stream
  const capturePhoto = useCallback(() => {
    if (!videoRef.current || !canvasRef.current) return;

    const isRegularMode = !isRapidfire;

    if (isRegularMode && tray.full) return;
    if (isRapidfire && photos.length >= maxPhotos) return;

    const video = videoRef.current;
    const canvas = canvasRef.current;

    // Bug fix (2026-08-11, round 4): capture only the region that was actually
    // VISIBLE in the viewfinder (inverse of object-cover), not the full raw
    // sensor frame. Rounds 1-3 all tried to make the on-screen GUIDE match the
    // raw native camera frame's geometry -- round 3 confirmed native sensor
    // resolution/orientation reporting is not reliable enough across devices to
    // reverse-map cleanly (a real capture on Patrick's Pixel 6a came out showing
    // extra content beyond a guide that was proven geometrically correct against
    // the on-screen container). The robust fix is the other direction: make the
    // CAPTURE match the DISPLAY, so composing to the guide is true by
    // construction regardless of what the sensor reports. This also means the
    // photo no longer includes background the photographer never saw or
    // intended to include (the part object-cover was clipping for display).
    let sx = 0,
      sy = 0,
      sw = video.videoWidth,
      sh = video.videoHeight;
    if (
      viewfinderSize.width > 0 &&
      viewfinderSize.height > 0 &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    ) {
      const displayScale = Math.max(
        viewfinderSize.width / video.videoWidth,
        viewfinderSize.height / video.videoHeight
      );
      sw = viewfinderSize.width / displayScale;
      sh = viewfinderSize.height / displayScale;
      sx = (video.videoWidth - sw) / 2;
      sy = (video.videoHeight - sh) / 2;
    }
    // Fallback (viewfinderSize not measured yet): sx/sy/sw/sh above default to
    // the full native frame, same as the pre-round-4 behavior.

    canvas.width = sw;
    canvas.height = sh;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);

    // Flash feedback
    setFlashEffect(true);
    setTimeout(() => setFlashEffect(false), 150);

    // Convert to blob (JPEG, 85% quality)
    canvas.toBlob(
      (blob) => {
        if (!blob) return;

        const photo: CapturedPhoto = {
          blob,
          previewUrl: URL.createObjectURL(blob),
          timestamp: Date.now(),
        };

        // Runs in the background and never holds up the upload below. In regular mode only the first photo is cropped.
        checkForPerson?.(photo.previewUrl, blob, { cropped: cropsPhotos && (isRapidfire || photos.length === 0) });

        // Only call onPhotoCapture in rapidfire mode: regular mode defers to Analyze button
        if (isRapidfire) {
          onPhotoCapture?.(photo);
          
          // Feature #341: Multi-angle prompt disabled (revisit in roadmap)
          if (!firstPhotoTaken) {
            setFirstPhotoTaken(true);
          }
        }

        setPhotos((prev) => [...prev, photo]);
      },
      'image/jpeg',
      0.85
    );
  }, [isRapidfire, photos.length, maxPhotos, tray.full, onPhotoCapture, viewfinderSize.width, viewfinderSize.height, checkForPerson, cropsPhotos]);

  // Delete a captured photo
  const deletePhoto = (index: number) => {
    const removed = photos[index];
    if (!removed) return;
    URL.revokeObjectURL(removed.previewUrl);
    setPhotos((prev) => prev.filter((p) => p !== removed));
    personCheck?.forget(removed.previewUrl);
    setSelectedIndex(null);
  };

  // Photos still in the regular-mode tray are thrown away with it, so there is nothing left to ask about them.
  const forgetTray = () => {
    if (!isRapidfire) photos.forEach((p) => personCheck?.forget(p.previewUrl));
  };

  const handlePersonRetake = (previewUrl: string) => {
    personCheck?.retake(previewUrl);
    const inTray = isRapidfire ? -1 : photos.findIndex((p) => p.previewUrl === previewUrl);
    if (inTray !== -1) deletePhoto(inTray);
    else onRetakeCaptured?.(previewUrl);
  };

  const startPersonCheck = personCheck?.startSession;
  useEffect(() => {
    startPersonCheck?.();
  }, [startPersonCheck]);

  // Feature #331: Handle voice input for a specific item.
  // Routes through POST /items/:id/description/append (Item Description Authoring Contract, 2026-05-12)
  // so voice transcripts append before any auto-generated content instead of overwriting it.
  // Also calls /voice/extract to get structured fields (weight, dims) and passes them
  // to the append endpoint in one request: fills empty fields, never overwrites existing.
  const handleVoiceInput = useCallback(async (itemId: string, transcript: string) => {
    if (!transcript.trim()) {
      return;
    }
    // Defensive: temp- IDs aren't valid server-side. The thumbnail mic is already hidden
    // for them, but guard here too so any future caller path is safe.
    if (itemId.startsWith('temp-')) {
      showToast('Photo still uploading. Try again in a moment.', 'info');
      return;
    }

    try {
      // Extract structured fields from transcript (weight, dims, etc.): best-effort
      let extractedWeight: number | undefined;
      let extractedLength: number | undefined;
      let extractedWidth: number | undefined;
      let extractedHeight: number | undefined;
      let extractedLocationTag: string | undefined;

      try {
        const extractRes = await api.post('/voice/extract', { transcript });
        const extract = extractRes.data;
        if (extract.weightOz && typeof extract.weightOz === 'number') {
          extractedWeight = extract.weightOz;
        }
        if (extract.lengthIn && typeof extract.lengthIn === 'number') extractedLength = extract.lengthIn;
        if (extract.widthIn && typeof extract.widthIn === 'number') extractedWidth = extract.widthIn;
        if (extract.heightIn && typeof extract.heightIn === 'number') extractedHeight = extract.heightIn;
        if (extract.locationTag && typeof extract.locationTag === 'string') {
          extractedLocationTag = extract.locationTag;
        }
      } catch {
        // Extract is best-effort: never block the append on failure
      }

      // Single append call: passes transcript + any extracted dimensions.
      // Backend only writes dimensions if item fields are currently null.
      const appendRes = await api.post(`/items/${itemId}/description/append`, {
        text: transcript,
        source: 'VOICE',
        ...(extractedWeight != null ? { weightOz: extractedWeight } : {}),
        ...(extractedLength != null ? { lengthIn: extractedLength } : {}),
        ...(extractedWidth != null ? { widthIn: extractedWidth } : {}),
        ...(extractedHeight != null ? { heightIn: extractedHeight } : {}),
      });

      // Build summary toast from what actually got persisted
      const filledDims = appendRes.data?.dimensionsFilled as string[] | undefined;
      const parts: string[] = [];
      if (filledDims?.includes('packageWeightOz') && extractedWeight != null) {
        parts.push(`weight ${extractedWeight}oz`);
      }
      if (
        filledDims?.includes('packageLengthIn') &&
        filledDims?.includes('packageWidthIn') &&
        filledDims?.includes('packageHeightIn') &&
        extractedLength != null && extractedWidth != null && extractedHeight != null
      ) {
        parts.push(`dims ${extractedLength}\u00d7${extractedWidth}\u00d7${extractedHeight} in`);
      }
      if (extractedLocationTag) {
        try {
          await api.patch(`/items/${itemId}`, { roomTag: extractedLocationTag });
          parts.push(`room: ${extractedLocationTag}`);
        } catch {
          // best-effort, don't block
        }
      }

      const summary = parts.length > 0 ? `Voice saved: ${parts.join(', ')}` : 'Voice saved.';
      showToast(summary, 'success');

      // Show success indicator on thumbnail
      setVoiceIndicator({ itemId, showing: true });
      setTimeout(() => setVoiceIndicator({ itemId, showing: false }), 2000);
    } catch (error: any) {
      console.error('[RapidCapture] Voice input error:', error);
      const status = error?.response?.status;
      const message = status === 404
        ? 'Item not ready yet. Try again in a moment.'
        : (error?.response?.data?.message || 'Could not save voice note. Try again.');
      showToast(message, 'error');
    }
  }, [showToast]);

  // Feature #341: Handle multi-angle chip selection
  const handleSelectPhotoRole = useCallback((role: string | null) => {
    setPendingPhotoRole(role);
    if (role === null) {
      // Skip: dismiss prompt
      setShowMultiAnglePrompt(false);
    }
    // If a role is selected, keep prompt open so next photo can be captured with that role
    // The prompt will auto-dismiss after the second photo is taken
  }, []);

  // Feature #341: Auto-dismiss prompt after photo 2 in rapidfire
  useEffect(() => {
    if (isRapidfire && showMultiAnglePrompt && photos.length >= 2) {
      setShowMultiAnglePrompt(false);
      setPendingPhotoRole(null);
    }
  }, [isRapidfire, showMultiAnglePrompt, photos.length]);

  // Toggle torch (phone LED flash)
  const toggleTorch = useCallback(async (forceState?: boolean) => {
    if (!streamRef.current) return;
    const videoTrack = streamRef.current.getVideoTracks()[0];
    if (!videoTrack) return;
    const newTorch = forceState !== undefined ? forceState : !torchOn;
    try {
      await videoTrack.applyConstraints({ advanced: [{ torch: newTorch } as any] });
      setTorchOn(newTorch);
    } catch {
      // Silently fail
    }
  }, [torchOn]);

  // Switch front/back camera
  const switchCamera = useCallback(() => {
    setZoomLevel(1);
    setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'));
  }, []);

  // Feature 2: Apply zoom level (hardware or CSS fallback)
  const applyZoom = useCallback(async (newZoom: number) => {
    if (!streamRef.current) return;
    const videoTrack = streamRef.current.getVideoTracks()[0];
    if (!videoTrack) return;
    const clamped = Math.max(zoomRange.min, Math.min(zoomRange.max, newZoom));
    setZoomLevel(clamped);
    // Show zoom hint briefly
    setShowZoomHint(true);
    if (zoomHintTimer.current) clearTimeout(zoomHintTimer.current);
    zoomHintTimer.current = setTimeout(() => setShowZoomHint(false), 1500);
    try {
      if (zoomSupported) {
        await videoTrack.applyConstraints({ advanced: [{ zoom: clamped } as any] });
        // Re-trigger continuous autofocus after zoom settles.
        // On Android (Pixel 6a and similar), applyConstraints({zoom}) drops the
        // active focusMode, leaving the preview permanently blurry until refocused.
        if (focusRetriggerTimer.current) clearTimeout(focusRetriggerTimer.current);
        focusRetriggerTimer.current = setTimeout(async () => {
          try {
            const cap = videoTrack.getCapabilities?.() as any;
            if (cap?.focusMode?.includes?.('continuous')) {
              await videoTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' } as any] });
            }
          } catch { /* unsupported. Ignore */ }
        }, 350);
      } else {
        // CSS digital zoom fallback
        if (videoRef.current) {
          videoRef.current.style.transform = clamped > 1 ? `scale(${clamped})` : '';
        }
      }
    } catch {
      // Silently fail
    }
  }, [zoomRange, zoomSupported]);

  // handleDone removed 2026-05-13 along with the Done button. onComplete prop kept on the
  // interface for callsite stability: callers never need to receive a programmatic completion
  // because both onComplete and onCancel were wired to identical cleanup paths in practice.

  // Photos in the regular-mode tray are lost if this goes ahead, so ask first.
  const askAboutTray = (go: () => void) => {
    if (canSaveTray) setLeavingTray({ go });
    else go();
  };

  const throwTrayAway = () => {
    photos.forEach((p) => URL.revokeObjectURL(p.previewUrl));
    forgetTray();
    setPhotos([]);
    trayToSave.current = () => {};
  };

  // Cancel: stop camera, clean up
  const closeCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
    }
    if (isRapidfire) photos.forEach((p) => URL.revokeObjectURL(p.previewUrl));
    onCancel();
  };
  const handleCancel = () => askAboutTray(closeCamera);

  // Handle mode change: reset all captured photos and counters when switching
  const handleModeChange = (newMode: 'rapidfire' | 'regular') => {
    if (newMode === mode) return;
    askAboutTray(() => {
      // Revoke blob URLs for any photos captured in the outgoing mode
      if (isRapidfire) photos.forEach((p) => URL.revokeObjectURL(p.previewUrl));
      setPhotos([]);
      onModeChange(newMode);
    });
  };

  // Regular mode "Save": hands the tray over as one item and empties it for the next.
  const saveTray = () => {
    setPhotos([]);
    trayToSave.current = () => {};
    onAnalyze?.(photos.map(({ blob, previewUrl }) => ({ blob, previewUrl })));
  };

  // Get last item thumbnail for gallery thumbnail on left of shutter
  const lastItemThumbnail = isRapidfire
    ? rapidItems.length > 0 && rapidItems[0].thumbnailUrl
      ? rapidItems[0].thumbnailUrl
      : null
    : photos.length > 0
    ? photos[photos.length - 1].previewUrl
    : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black lg:bg-black/70 lg:p-8">
      {/* Inner container: fullscreen mobile, modal desktop.
          In landscape on mobile the layout flips to flex-row so controls sit on the right
          instead of collapsing below the viewfinder. */}
      <div className={`w-full h-full lg:max-w-2xl lg:max-h-[85vh] lg:rounded-2xl lg:overflow-hidden lg:shadow-2xl bg-black relative ${isLandscape ? 'flex flex-row' : 'flex flex-col'}`}>
        {leavingTray && (
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="unsaved-tray-title"
            className="absolute inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          >
            <div className="w-full max-w-xs rounded-2xl bg-white dark:bg-gray-800 p-6 shadow-2xl">
              <h3 id="unsaved-tray-title" className="mb-4 text-lg font-bold text-gray-900 dark:text-white">
                {photos.length === 1 ? 'Save this photo first?' : `Save these ${photos.length} photos first?`}
              </h3>
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  autoFocus
                  onClick={() => {
                    setLeavingTray(null);
                    saveTray();
                    leavingTray.go();
                  }}
                  className="min-h-[44px] rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-sm font-medium transition-colors"
                >
                  {photos.length === 1 ? 'Save photo' : 'Save photos'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLeavingTray(null);
                    throwTrayAway();
                    leavingTray.go();
                  }}
                  className="min-h-[44px] rounded-lg bg-warm-100 dark:bg-gray-700 text-warm-900 dark:text-warm-100 text-sm font-medium hover:bg-warm-200 dark:hover:bg-gray-600 transition-colors"
                >
                  Throw away
                </button>
                <button
                  type="button"
                  onClick={() => setLeavingTray(null)}
                  className="min-h-[44px] text-sm font-medium text-warm-700 dark:text-warm-300"
                >
                  Keep shooting
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Hidden canvas for frame capture */}
        <canvas ref={canvasRef} className="hidden" />

        {/* Top bar: X left (always visible), Settings & Done right, Mode toggle at center.
            In landscape the right boundary stops before the controls column (88px wide). */}
        <div
          className="absolute top-0 left-0 z-20 flex items-center justify-between px-4 py-3 gap-2 bg-gradient-to-b from-black/60 to-transparent min-h-16"
          style={{ right: isLandscape ? '88px' : '0' }}
        >
          {/* Left: Close button (always visible, z-20 to never be covered) */}
          <button
            onClick={handleCancel}
            className="flex-shrink-0 text-white text-lg w-10 h-10 flex items-center justify-center rounded-full hover:bg-white/10 transition-colors"
            aria-label="Cancel capture"
          >
            ✕
          </button>

          {/* Center: Mode toggle */}
          <div className="flex items-center bg-black/70 border border-white/15 rounded-full gap-0.5 px-1 py-1">
            {[
              ['rapidfire', '⚡ Rapidfire'],
              ['regular', '📷 Regular'],
            ].map(([m, label]) => (
              <button
                key={m}
                onClick={() => handleModeChange(m as 'rapidfire' | 'regular')}
                className={`px-3 py-1.5 text-xs sm:text-sm font-bold rounded-full transition-all whitespace-nowrap ${
                  mode === m
                    ? m === 'rapidfire'
                      ? 'bg-amber-600 text-white'
                      : 'bg-white text-black'
                    : 'text-white/50 hover:text-white/75'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Right: Settings button. Done button removed 2026-05-13: it was crowding the
              Settings gear in rapidfire mode. Both consumer pages treat onComplete and
              onCancel the same way (close overlay + invalidate query), so the X button
              on the left of the top bar handles the exit path. */}
          <div className="flex items-center gap-2">
            {/* Settings button */}
            <button
              onClick={() => setSettingsPanelOpen(!settingsPanelOpen)}
              className="flex-shrink-0 w-10 h-10 rounded-full bg-white/20 text-white hover:bg-white/30 transition-colors flex items-center justify-center relative z-30 cursor-pointer"
              aria-label="Settings"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                />
              </svg>
            </button>
          </div>
        </div>

        {/* Consignor-scoped capture session banner (2026-09-25): visible above the
            viewfinder for the whole camera session so the organizer can't lose track of
            which consignor new captures are being attributed to. */}
        {consignorLabel && (
          <div
            className="absolute left-0 z-20 flex items-center justify-center gap-2 pointer-events-none"
            style={{ top: '90px', right: isLandscape ? '88px' : '0' }}
          >
            <span className="pointer-events-auto flex items-center gap-2 text-xs font-bold text-white bg-amber-600/90 rounded-full pl-3 pr-1.5 py-1 shadow-lg">
              Capturing for: {consignorLabel}
              {onEndConsignorSession && (
                <button
                  onClick={onEndConsignorSession}
                  className="bg-white/20 hover:bg-white/30 rounded-full px-2 py-0.5 text-[10px] transition-colors"
                  aria-label="End consignor capture session"
                >
                  End
                </button>
              )}
            </span>
          </div>
        )}

        {/* Settings pill: drops vertically from gear button */}
        {settingsPanelOpen && (
          <>
            {/* Backdrop for tap-outside */}
            <div
              className="fixed inset-0"
              style={{ zIndex: 29 }}
              role="presentation"
              aria-hidden="true"
              onClick={() => {
                setSettingsPanelOpen(false);
                setWbSubOpen(false);
              }}
            />

            {/* Main settings pill (vertical column): in landscape offset by controls column width */}
            <div
              className="absolute z-30 bg-black/75 backdrop-blur-md rounded-2xl flex flex-col items-center gap-1 px-2 py-2 shadow-lg transition-all duration-150"
              style={{ top: '68px', right: isLandscape ? '96px' : '16px' }}
            >
              {/* Flash/Torch button (cycles: Off → On → Auto → Torch) */}
              <button
                onClick={() => {
                  let modes: Array<'off' | 'on' | 'auto' | 'torch'>;
                  if (torchSupported) {
                    modes = ['off', 'on', 'auto', 'torch'];
                  } else {
                    modes = ['off', 'on', 'auto'];
                  }
                  const idx = modes.indexOf(flashMode);
                  const nextMode = modes[(idx + 1) % modes.length];
                  setFlashMode(nextMode);
                  // If transitioning to torch, turn it on
                  if (nextMode === 'torch') {
                    toggleTorch(true);
                  }
                  // If leaving torch, turn it off
                  if (flashMode === 'torch' && nextMode !== 'torch') {
                    toggleTorch(false);
                  }
                }}
                className={`w-10 h-10 rounded-full flex flex-col items-center justify-center transition-all text-base flex-shrink-0 relative ${
                  flashMode !== 'off' ? 'bg-white text-black' : 'bg-white/10 text-white/60'
                } ${flashMode === 'torch' ? 'bg-amber-600 text-white' : ''}`}
                aria-label="Flash"
                title={flashMode === 'off' ? 'Flash off' : flashMode === 'on' ? 'Flash on' : flashMode === 'auto' ? 'Flash auto' : 'Torch on'}
              >
                <span className="text-sm">⚡</span>
                {flashMode === 'on' && <span className="text-xs -mt-1">ON</span>}
                {flashMode === 'auto' && <span className="text-xs -mt-1">A</span>}
                {flashMode === 'torch' && <span className="text-xs -mt-1">🔦</span>}
              </button>

              {/* White balance button with sub-chips to the left */}
              <div className="relative w-10">
                <button
                  onClick={() => setWbSubOpen(!wbSubOpen)}
                  className={`w-10 h-10 rounded-full flex items-center justify-center transition-all text-base flex-shrink-0 ${
                    whiteBalance !== 'auto' ? 'bg-white text-black' : 'bg-white/10 text-white/60'
                  }`}
                  aria-label="White balance"
                  title="White balance"
                >
                  ☀
                </button>

                {/* White balance sub-chip row (extends left from WB button) */}
                {wbSubOpen && (
                  <div
                    className="absolute right-full mr-2 top-1/2 -translate-y-1/2 z-40 bg-black/80 backdrop-blur-md rounded-full flex items-center gap-1 px-2 py-1.5 shadow-lg whitespace-nowrap pointer-events-auto"
                  >
                    {['auto', 'daylight', 'incandescent', 'fluorescent'].map((mode) => (
                      <button
                        key={mode}
                        onClick={() => {
                          setWhiteBalance(mode);
                          setWbSubOpen(false);
                        }}
                        className={`px-2.5 py-1 text-xs rounded-full font-medium transition-colors cursor-pointer ${
                          whiteBalance === mode
                            ? 'bg-white text-black'
                            : 'bg-white/10 text-white/60'
                        }`}
                      >
                        {mode === 'auto' ? 'Auto' : mode === 'daylight' ? 'Day' : mode === 'incandescent' ? 'Warm' : 'Fluor'}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Timer button */}
              <button
                onClick={() => {
                  const timers = [0, 2, 5];
                  const idx = timers.indexOf(timerSeconds);
                  setTimerSeconds(timers[(idx + 1) % timers.length]);
                }}
                className={`w-10 h-10 rounded-full flex items-center justify-center transition-all text-base flex-shrink-0 relative ${
                  timerSeconds !== 0 ? 'bg-white text-black' : 'bg-white/10 text-white/60'
                }`}
                aria-label="Timer"
                title={timerSeconds === 0 ? 'Timer off' : `Timer ${timerSeconds}s`}
              >
                <span className="flex flex-col items-center">
                  <span>⏱</span>
                  {timerSeconds !== 0 && (
                    <span className="text-xs -mt-1">{timerSeconds}s</span>
                  )}
                </span>
              </button>

              {/* Guides button */}
              <button
                onClick={() => setShowCornerGuides(!showCornerGuides)}
                className={`w-10 h-10 rounded-full flex items-center justify-center transition-all text-base flex-shrink-0 ${
                  showCornerGuides ? 'bg-white text-black' : 'bg-white/10 text-white/60'
                }`}
                aria-label="Corner guides"
                title={showCornerGuides ? 'Guides on' : 'Guides off'}
              >
                ⊞
              </button>

              {/* Crop guide selector -- which reference crop line shows nested inside the
                  real 4:3/3:4 crop boundary (2026-08-11). Same sub-chip pattern as White
                  Balance above. Pinterest/TikTok/Instagram are exact c_fill center crops
                  (no g_auto), unlike the Thumbnail option which Cloudinary's g_auto gravity
                  can shift slightly off-center. */}
              <div className="relative w-10">
                <button
                  onClick={() => setCropGuideSubOpen(!cropGuideSubOpen)}
                  className={`w-10 h-10 rounded-full flex items-center justify-center transition-all text-base flex-shrink-0 ${
                    cropGuideOverlay !== 'none' ? 'bg-white text-black' : 'bg-white/10 text-white/60'
                  }`}
                  aria-label="Crop guide"
                  title="Crop guide overlay"
                >
                  ⬚
                </button>

                {/* Crop guide sub-chip row (extends left from the button) */}
                {cropGuideSubOpen && (
                  <div className="absolute right-full mr-2 top-1/2 -translate-y-1/2 z-40 bg-black/80 backdrop-blur-md rounded-full flex items-center gap-1 px-2 py-1.5 shadow-lg whitespace-nowrap pointer-events-auto">
                    {(['none', 'thumbnail', 'pinterest', 'tiktok', 'instagram'] as CropGuideOverlay[]).map((opt) => (
                      <button
                        key={opt}
                        onClick={() => {
                          setCropGuideOverlay(opt);
                          setCropGuideSubOpen(false);
                        }}
                        className={`px-2.5 py-1 text-xs rounded-full font-medium transition-colors cursor-pointer ${
                          cropGuideOverlay === opt ? 'bg-white text-black' : 'bg-white/10 text-white/60'
                        }`}
                      >
                        {opt === 'none' ? 'Off' : opt === 'thumbnail' ? 'Thumb' : opt === 'pinterest' ? 'Pin' : opt === 'tiktok' ? 'TikTok' : 'Insta'}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Level button */}
              <button
                onClick={() => setShowLevelIndicator(!showLevelIndicator)}
                className={`w-10 h-10 rounded-full flex items-center justify-center transition-all text-base flex-shrink-0 ${
                  showLevelIndicator ? 'bg-white text-black' : 'bg-white/10 text-white/60'
                }`}
                aria-label="Level indicator"
                title={showLevelIndicator ? 'Level on' : 'Level off'}
              >
                ═
              </button>

              {/* Lighting indicator button */}
              <button
                onClick={() => setShowLightingIndicator(!showLightingIndicator)}
                className={`w-10 h-10 rounded-full flex items-center justify-center transition-all text-base flex-shrink-0 ${
                  showLightingIndicator ? 'bg-white text-black' : 'bg-white/10 text-white/60'
                }`}
                aria-label="Lighting indicator"
                title={showLightingIndicator ? 'Lighting on' : 'Lighting off'}
              >
                ◑
              </button>

              {/* Switch camera button */}
              <button
                onClick={switchCamera}
                className="w-10 h-10 rounded-full flex items-center justify-center transition-all text-base flex-shrink-0 bg-white/10 text-white"
                aria-label="Switch camera"
                title="Switch camera"
              >
                🔄
              </button>
            </div>
          </>
        )}

        {/* Mode hint text: in landscape, constrain right edge so it doesn't overlap the controls column */}
        <div
          className="absolute left-0 z-10 flex justify-center pointer-events-none"
          style={{ top: '54px', right: isLandscape ? '88px' : '0' }}
        >
          <span className="text-xs text-white/50 bg-black/30 rounded-full px-3 py-1.5">
            {isRapidfire
              ? inAddMode
                ? `Adding photo → ${addingItem?.title || 'item'}`
                : '1 photo = 1 item · tap + on any thumbnail to add more'
              : `${photosThisItem}/${MAX_REGULAR} · tap shutter to add`}
          </span>
        </div>


        {/* Camera viewfinder: flex-1 so it fills remaining space in both portrait (col) and landscape (row) */}
        <div
          ref={viewfinderRef}
          className="flex-1 relative overflow-hidden z-0 touch-none"
          onTouchStart={(e) => {
            if (e.touches.length === 2) {
              const dx = e.touches[0].clientX - e.touches[1].clientX;
              const dy = e.touches[0].clientY - e.touches[1].clientY;
              lastPinchDistance.current = Math.sqrt(dx * dx + dy * dy);
            }
          }}
          onTouchMove={(e) => {
            if (e.touches.length === 2 && lastPinchDistance.current !== null) {
              const dx = e.touches[0].clientX - e.touches[1].clientX;
              const dy = e.touches[0].clientY - e.touches[1].clientY;
              const distance = Math.sqrt(dx * dx + dy * dy);
              const delta = distance / lastPinchDistance.current;
              lastPinchDistance.current = distance;
              applyZoom(zoomLevel * delta);
            }
          }}
          onTouchEnd={(e) => {
            if (e.changedTouches.length === 1 && lastPinchDistance.current === null) {
              // Single tap: attempt tap-to-focus
              const touch = e.changedTouches[0];
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
              const x = (touch.clientX - rect.left) / rect.width;
              const y = (touch.clientY - rect.top) / rect.height;
              // Show focus ring at tap point
              setFocusRing({ x: touch.clientX - rect.left, y: touch.clientY - rect.top });
              if (focusRingTimer.current) clearTimeout(focusRingTimer.current);
              focusRingTimer.current = setTimeout(() => setFocusRing(null), 800);
              // Attempt hardware tap-to-focus (Android only, silent fail on iOS)
              if (streamRef.current) {
                const videoTrack = streamRef.current.getVideoTracks()[0];
                if (videoTrack) {
                  try {
                    videoTrack.applyConstraints({
                      advanced: [{ focusMode: 'manual', pointOfInterest: { x, y } } as any],
                    }).catch(() => {});
                  } catch {}
                }
              }
            }
            if (e.touches.length < 2) {
              lastPinchDistance.current = null;
              // Pinch ended: cancel the debounce and refocus immediately
              if (focusRetriggerTimer.current) clearTimeout(focusRetriggerTimer.current);
              if (streamRef.current) {
                const vt = streamRef.current.getVideoTracks()[0];
                if (vt) {
                  try {
                    const cap = vt.getCapabilities?.() as any;
                    if (cap?.focusMode?.includes?.('continuous')) {
                      vt.applyConstraints({ advanced: [{ focusMode: 'continuous' } as any] }).catch(() => {});
                    }
                  } catch { /* unsupported. Ignore */ }
                }
              }
            }
          }}
        >
          {cameraError ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center px-8 text-center">
              <svg className="w-16 h-16 text-warm-500 mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0zM18.75 10.5h.008v.008h-.008V10.5z"
                />
              </svg>
              <p className="text-white text-lg font-medium mb-2">Camera Unavailable</p>
              <p className="text-warm-400 text-sm">{cameraError}</p>
              <button
                onClick={handleCancel}
                className="mt-6 px-6 py-2 bg-warm-700 text-white rounded-lg"
              >
                Go Back
              </button>
            </div>
          ) : (
            <>
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className="absolute inset-0 w-full h-full object-cover"
              />

              {/* Crop-preview guide (2026-08-11): shows the actual boundary cropTo4x3()
                  will apply -- 4:3 for landscape holds, 3:4 for portrait holds, matching the
                  orientation-aware fix in add-items/[saleId].tsx -- plus a nested guide for
                  the 1:1 thumbnail crop Cloudinary generates on top of that (getThumbnailUrl,
                  w_200,h_200,c_fill,g_auto). Purely visual: capturePhoto() and cropTo4x3()
                  are unchanged by this, it only previews what they'll do so the photographer
                  can compose within it. Cloudinary's g_auto gravity on the thumbnail crop can
                  still shift slightly toward the detected subject if it isn't centered -- this
                  inner guide is a reference, not a guarantee. Pinterest/TikTok/Instagram crop
                  ratios (socialPostController.ts) are intentionally not shown here -- those
                  only apply when explicitly cross-posting, not to default listing photography. */}
              {showCornerGuides && (() => {
                // Bug fix (2026-08-11, round 4): rounds 1-3 all tried to size or map this
                // box relative to the raw native camera frame (video.videoWidth x
                // video.videoHeight) so it would match what cropTo4x3() crops. Round 3's
                // native-frame reverse-mapping produced a box that rendered mostly off-screen
                // on a real device (Pixel 6a) -- native sensor resolution/orientation
                // reporting isn't reliable enough across devices to reverse-map cleanly.
                // capturePhoto() now captures only the region actually VISIBLE in the
                // viewfinder (see the round-4 fix there), so the captured blob's aspect ratio
                // always matches viewfinderSize exactly -- meaning this guide can go back to
                // depending ONLY on viewfinderSize (reliably measured via ResizeObserver
                // above), no native-frame math needed at all. computeCropRect (shared with
                // cropTo4x3 via lib/cropGeometry.ts) computed directly against viewfinderSize
                // IS the real crop boundary now -- exact, no margin needed.
                const containerReady = viewfinderSize.width > 0 && viewfinderSize.height > 0;
                if (!containerReady) return null; // not measured yet

                const cropRect = computeCropRect(viewfinderSize.width, viewfinderSize.height);
                const layer1 = {
                  left: cropRect.sx,
                  top: cropRect.sy,
                  width: cropRect.sw,
                  height: cropRect.sh,
                };
                const layer2 =
                  cropGuideOverlay !== 'none' && layer1.width > 0 && layer1.height > 0
                    ? computeContainBox(layer1.width, layer1.height, CROP_GUIDE_RATIOS[cropGuideOverlay].ratio, 0)
                    : null;

                return (
                  <div className="absolute inset-0 pointer-events-none">
                    <div
                      className="absolute"
                      style={{ left: layer1.left, top: layer1.top, width: layer1.width, height: layer1.height }}
                    >
                      {/* Dim everything outside the real crop boundary */}
                      <div className="absolute inset-0 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />

                      {/* Layer 1: real crop boundary corner brackets, faint white */}
                      <div className="absolute top-0 left-0 w-10 h-10 border-t-2 border-l-2 border-white/60" />
                      <div className="absolute top-0 right-0 w-10 h-10 border-t-2 border-r-2 border-white/60" />
                      <div className="absolute bottom-0 left-0 w-10 h-10 border-b-2 border-l-2 border-white/60" />
                      <div className="absolute bottom-0 right-0 w-10 h-10 border-b-2 border-r-2 border-white/60" />
                      <div className="absolute -top-5 left-1/2 -translate-x-1/2 text-white/60 text-xs font-medium whitespace-nowrap">
                        {cropRect.targetRatio > 1 ? '4:3' : '3:4'}
                      </div>

                      {/* Layer 2: nested crop-guide reference, positioned via the same
                          computeContainBox math relative to Layer 1's real pixel box. Ratio/
                          label driven by the cropGuideOverlay selector in the Settings panel
                          (2026-08-11) -- 'none' hides this layer entirely; Layer 1 (the real
                          crop boundary) still shows regardless, it isn't optional. */}
                      {layer2 && (
                        <div
                          className="absolute border border-dashed border-cyan-400/80 shadow-[0_0_3px_1px_rgba(0,0,0,0.35)]"
                          style={{ left: layer2.left, top: layer2.top, width: layer2.width, height: layer2.height }}
                        >
                          <div className="absolute -bottom-5 left-1/2 -translate-x-1/2 text-cyan-300/90 text-[10px] whitespace-nowrap">
                            {CROP_GUIDE_RATIOS[cropGuideOverlay as Exclude<CropGuideOverlay, 'none'>].label}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Level indicator: rotates with device tilt */}
              {showLevelIndicator && (
                <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                  <div className="relative w-20 h-0.5">
                    {deviceSupportsOrientation ? (
                      <>
                        {/* Rotating bar */}
                        <div
                          className={`absolute inset-0 rounded-full transition-transform transition-colors duration-100 ease-out flex items-center justify-center ${
                            Math.abs(levelAngle) <= 2
                              ? 'bg-amber-400 shadow-lg shadow-amber-400/50'
                              : Math.abs(levelAngle) <= 10
                              ? 'bg-white/70'
                              : 'bg-red-500/70'
                          }`}
                          style={{
                            transform: `rotate(${levelAngle}deg)`,
                          }}
                        >
                          {/* Center dot indicator for level */}
                          {Math.abs(levelAngle) <= 2 && (
                            <div className="absolute left-1/2 -translate-x-1/2 w-1.5 h-1.5 rounded-full bg-white" />
                          )}
                        </div>
                      </>
                    ) : (
                      /* Static fallback for devices without orientation support */
                      <div className="absolute inset-0 rounded-full bg-white/50 flex items-center justify-center animate-pulse">
                        <span className="text-white text-xs font-semibold">–</span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Zoom pill: horizontal tappable levels */}
              {zoomSupported && (
                <div className="absolute bottom-6 left-1/2 -translate-x-1/2 z-20 bg-black/40 backdrop-blur-sm rounded-full flex items-center gap-0 p-1">
                  {/* Always show 1× */}
                  <button
                    onClick={() => applyZoom(1)}
                    className={`px-3 py-1 rounded-full text-xs font-medium transition-all ${
                      Math.abs(zoomLevel - 1) < 0.05
                        ? 'bg-white text-black font-bold'
                        : 'bg-black/50 text-white/80'
                    }`}
                  >
                    1×
                  </button>

                  {/* Show 0.5× if supported (min <= 0.5) */}
                  {zoomRange.min <= 0.5 && (
                    <button
                      onClick={() => applyZoom(0.5)}
                      className={`px-3 py-1 rounded-full text-xs font-medium transition-all ${
                        Math.abs(zoomLevel - 0.5) < 0.05
                          ? 'bg-white text-black font-bold'
                          : 'bg-black/50 text-white/80'
                      }`}
                    >
                      0.5×
                    </button>
                  )}

                  {/* Show 2× if supported (max >= 2) */}
                  {zoomRange.max >= 2 && (
                    <button
                      onClick={() => applyZoom(2)}
                      className={`px-3 py-1 rounded-full text-xs font-medium transition-all ${
                        Math.abs(zoomLevel - 2) < 0.05
                          ? 'bg-white text-black font-bold'
                          : 'bg-black/50 text-white/80'
                      }`}
                    >
                      2×
                    </button>
                  )}

                  {/* Show 3× if supported (max >= 3) */}
                  {zoomRange.max >= 3 && (
                    <button
                      onClick={() => applyZoom(3)}
                      className={`px-3 py-1 rounded-full text-xs font-medium transition-all ${
                        Math.abs(zoomLevel - 3) < 0.05
                          ? 'bg-white text-black font-bold'
                          : 'bg-black/50 text-white/80'
                      }`}
                    >
                      3×
                    </button>
                  )}
                </div>
              )}

              {/* Feature 2: Zoom level hint (transient) */}
              {showZoomHint && zoomLevel !== 1 && (
                <div className="absolute bottom-4 left-1/2 -translate-x-1/2 bg-black/60 backdrop-blur-sm rounded-full px-3 py-1 text-white text-xs font-medium pointer-events-none z-10">
                  {zoomLevel.toFixed(1)}×
                </div>
              )}

              {/* Feature 3: Focus ring with tap visual */}
              {focusRing && (
                <div
                  className="absolute pointer-events-none z-10 w-12 h-12 border-2 border-white rounded-sm animate-ping"
                  style={{
                    left: focusRing.x - 24,
                    top: focusRing.y - 24,
                  }}
                />
              )}

              {/* Phase 3.5: Real-time brightness indicator */}
              {cameraReady && videoRef.current && showLightingIndicator && (
                <BrightnessIndicator videoRef={videoRef} isActive={cameraReady} />
              )}


              {/* Phase 3.5: Post-capture quality overlay (Tier 2 or 3) */}
              {qualityOverlay && (
                <div
                  className="absolute inset-0 flex flex-col items-center justify-center z-40 pointer-events-auto"
                  onPointerDown={() => lightingTaps.press()}
                >
                  {qualityOverlay.tier === 3 && (
                    <>
                      {/* Dark overlay */}
                      <div className="absolute inset-0 bg-black/40" />
                      {/* Modal dialog */}
                      <div className="relative bg-white dark:bg-gray-800 rounded-2xl p-6 max-w-xs mx-4 shadow-2xl">
                        <h3 className="font-bold text-lg text-gray-900 dark:text-white mb-2">
                          Too dark to identify
                        </h3>
                        <p className="text-gray-600 dark:text-gray-300 text-sm mb-4">
                          Move to brighter light and try again. Our system won't be able to identify items in dark photos.
                        </p>
                        <div className="flex gap-3">
                          <button
                            onClick={() => lightingTaps.accepts() && qualityOverlay.onRetake()}
                            className="flex-1 bg-amber-600 hover:bg-amber-700 text-white py-2.5 rounded-lg text-sm font-medium transition-colors"
                          >
                            Retake
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                  {qualityOverlay.tier === 2 && (
                    <>
                      {/* Soft amber banner at bottom */}
                      <div className="absolute bottom-0 left-0 right-0 bg-amber-600/90 text-white p-4 rounded-t-2xl">
                        <p className="text-sm font-medium mb-3">
                          Lighting is soft. We'll still try to identify the item.
                        </p>
                        <div className="flex gap-2">
                          <button
                            onClick={() => lightingTaps.accepts() && qualityOverlay.onUsePhoto()}
                            className="flex-1 bg-white dark:bg-warm-800 text-amber-700 dark:text-amber-300 font-medium py-2 rounded-lg text-sm hover:bg-amber-50 dark:hover:bg-warm-700 transition-colors"
                          >
                            Use Anyway
                          </button>
                          <button
                            onClick={() => lightingTaps.accepts() && qualityOverlay.onRetake()}
                            className="flex-1 bg-amber-600 hover:bg-amber-700 text-white font-medium py-2 rounded-lg text-sm transition-colors"
                          >
                            Retake
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Person check: a small bar, only its own area takes taps. The lighting question goes first. */}
              {personCheck && !qualityOverlay && (
                <PersonNotice
                  check={personCheck}
                  onRetake={handlePersonRetake}
                  className="absolute bottom-20 inset-x-2 mx-auto max-w-sm z-30"
                />
              )}

              {/* Flash overlay */}
              {flashEffect && (
                <div className="absolute inset-0 bg-white/30 pointer-events-none animate-fadeIn" />
              )}

              {/* Loading state */}
              {!cameraReady && !cameraError && (
                <div className="absolute inset-0 flex items-center justify-center">
                  <div className="text-white text-sm">Starting camera...</div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Bottom section: compact single row with stats line above.
            In landscape: becomes a fixed-width right column running full height,
            with a vertical layout. Shutter centered, thumbnail strip scrolling upward. */}
        <div className={`bg-black/90 pb-safe flex flex-col ${isLandscape ? 'w-22 min-w-[88px] max-w-[88px] h-full overflow-y-auto overflow-x-hidden' : ''}`}
          style={isLandscape ? { width: '88px' } : undefined}
        >
          {/* Landscape-only top strip: close button + mode badge */}
          {isLandscape && (
            <div className="flex flex-col items-center gap-2 pt-3 pb-1 border-b border-white/10">
              <button
                onClick={handleCancel}
                className="w-8 h-8 flex items-center justify-center text-white/70 hover:text-white rounded-full hover:bg-white/10 transition-colors text-sm"
                aria-label="Cancel capture"
              >
                ✕
              </button>
              <div className={`text-xs font-bold px-1.5 py-0.5 rounded-full ${isRapidfire ? 'bg-amber-600 text-white' : 'bg-white text-black'}`}>
                {isRapidfire ? '⚡' : '📷'}
              </div>
            </div>
          )}

          {/* Stats line (compact, text-xs): hidden in landscape (column is too narrow) */}
          {/* Stats line: single unified row for both modes */}
          {!isLandscape && (rapidItems.length > 0 || canSaveTray) && (
            <div className="text-center text-xs text-white/60 px-4 py-1 flex items-center justify-center gap-2 h-6">
              {/* Pending photos + Analyze (regular mode only) */}
              {canSaveTray && (
                <>
                  <span>{photos.length} {photos.length === 1 ? 'photo' : 'photos'}</span>
                  <button
                    onClick={saveTray}
                    className="text-xs bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 px-2 py-0.5 rounded font-semibold transition-colors"
                  >
                    💾 Save
                  </button>
                </>
              )}
              {/* Analyzed items count */}
              {rapidItems.length > 0 && (
                <>
                  <span>
                    {rapidItems.length} taken · {rapidItems.filter((i) => i.autoEnhanced).length} enhanced ✨
                  </span>
                  {isRapidfire && onEnhanceAll && (
                    <button
                      onClick={onEnhanceAll}
                      className="text-xs bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 px-2 py-0.5 rounded font-semibold transition-colors"
                    >
                      Enhance
                    </button>
                  )}
                  <span
                    onClick={readyCount > 0 ? onNavigateToReview : undefined}
                    className={`text-xs whitespace-nowrap transition-colors ${
                      readyCount > 0
                        ? 'text-amber-300 underline underline-offset-2 cursor-pointer hover:text-amber-200'
                        : 'text-white/30'
                    }`}
                  >
                    Review ({readyCount})
                  </span>
                </>
              )}
            </div>
          )}

          {/* Adding-to banner (shown when in add-mode, portrait only) */}
          {!isLandscape && isRapidfire && inAddMode && addingItem && (
            <div className="bg-amber-500/20 border-t border-amber-500/30 px-4 py-1 flex items-center justify-between text-xs h-8">
              <div className="flex items-center gap-1.5">
                {addingItem.thumbnailUrl && (
                  <img
                    key={addingItem.thumbnailUrl}
                    src={addingItem.thumbnailUrl}
                    alt={addingItem.title}
                    className="w-6 h-6 rounded object-cover"
                  />
                )}
                <span className="text-white font-medium">
                  Adding to: {addingItem.title || 'item'}
                </span>
              </div>
              <button
                onClick={() => onAddToItem(addingToItemId)}
                className="text-white/60 hover:text-white text-sm"
                aria-label="Cancel add mode"
              >
                ✕
              </button>
            </div>
          )}

          {/* Coaching banner (regular mode only, portrait only) */}
          {!isLandscape && !isRapidfire && !coachingBannerDismissed && (
            <div className="bg-black/60 border-t border-white/10 px-4 py-1.5 flex items-center justify-between text-xs h-10">
              <div className="flex-1">
                <span className="text-white text-sm">
                  {photosThisItem === 0 && "Start with the front view. This becomes your listing photo"}
                  {photosThisItem === 1 && "Shot 1 ✓. Add a back view or maker's mark next"}
                  {photosThisItem === 2 && "Shot 2 ✓. Look for labels, tags, or maker's marks"}
                  {photosThisItem === 3 && "Shot 3 ✓. Add a detail or condition shot"}
                  {photosThisItem === 4 && "Shot 4 ✓. One more for complete coverage!"}
                  {photosThisItem >= 5 && "Great coverage! Ready to review"}
                </span>
              </div>
              <button
                onClick={() => setCoachingBannerDismissed(true)}
                className="text-white/60 hover:text-white text-sm ml-3 flex-shrink-0"
                aria-label="Dismiss coaching banner"
              >
                ✕
              </button>
            </div>
          )}

          {/* Bottom control: shutter + thumbnail strip.
              Portrait: shutter floats above a horizontal scroll strip.
              Landscape: shutter at top of column, thumbnails scroll vertically below. */}
          <div className={isLandscape ? 'flex flex-col items-center flex-1 overflow-hidden' : 'relative min-h-[76px]'}>
            {/* Landscape shutter button: positioned at top of the right column */}
            {isLandscape && (
              <button
                onClick={capturePhoto}
                disabled={!cameraReady || (isRapidfire ? photos.length >= maxPhotos : tray.full)}
                className={`my-3 flex-shrink-0 w-14 h-14 rounded-full flex items-center justify-center transition-transform active:scale-90 z-10 ${
                  isRapidfire
                    ? inAddMode
                      ? 'bg-gradient-to-br from-amber-600 to-amber-700 shadow-lg shadow-amber-600/50'
                      : 'bg-gradient-to-br from-amber-500 to-red-500 shadow-lg shadow-amber-500/50'
                    : 'border-4 border-white bg-white/20'
                }`}
                style={{
                  opacity: cameraReady && (isRapidfire ? photos.length < maxPhotos : !tray.full) ? 1 : 0.5,
                }}
                aria-label="Capture photo"
              >
                {isRapidfire ? (
                  <span className="text-xl font-bold text-white">{inAddMode ? '+' : '⚡'}</span>
                ) : (
                  <div className="w-10 h-10 rounded-full bg-white" />
                )}
              </button>
            )}

            {/* The stats line that holds Save is hidden in landscape, so Save goes under the shutter there. */}
            {isLandscape && canSaveTray && (
              <button
                onClick={saveTray}
                className="mb-2 flex-shrink-0 min-h-[44px] px-2 text-xs bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 rounded font-semibold transition-colors"
              >
                💾 Save ({photos.length})
              </button>
            )}

            {/* Scroll strip (portrait: horizontal; landscape: vertical) */}
            <div
              ref={carouselRef}
              className={isLandscape
                ? 'flex-1 overflow-y-auto overflow-x-hidden scrollbar-hide flex flex-col items-center w-full'
                : 'absolute inset-0 overflow-x-auto scrollbar-hide flex items-center'
              }
              style={{ WebkitOverflowScrolling: 'touch' }}
            >
            <div
              className={isLandscape ? 'flex flex-col items-center gap-2 py-2 w-full' : 'flex items-center gap-2'}
              style={isLandscape ? undefined : { paddingLeft: 'calc(50% + 40px)', paddingRight: '16px' }}
            >
              {/* Thumbnail carousel: all analyzed items (both modes) */}
              {rapidItems.length > 0 && rapidItems.map((item) => {
                  const isAddingTo = addingToItemId === item.id;
                  const status = !item.thumbnailUrl
                    ? { icon: '📷', bgColor: 'bg-gray-200', iconColor: 'text-gray-600' }
                    : item.draftStatus === 'DRAFT' && !item.aiError
                    ? { icon: '◐', bgColor: 'bg-amber-100', iconColor: 'text-amber-700' }
                    : item.draftStatus === 'DRAFT' && item.aiError
                    ? { icon: '⚠', bgColor: 'bg-red-100', iconColor: 'text-red-700' }
                    : { icon: '✓', bgColor: 'bg-green-600', iconColor: 'text-white' };

                  return (
                    <div
                      key={item.id}
                      className={`flex-shrink-0 relative cursor-pointer transition-all w-14 h-14 ${
                        isAddingTo ? 'ring-2 ring-amber-400 rounded-lg' : ''
                      }`}
                      onClick={() => onThumbnailTap(item.id)}
                      title={item.title || 'Item'}
                    >
                      {/* Image container: overflow-hidden for rounded corners, no badge clipping */}
                      <div className={`w-full h-full rounded-lg overflow-hidden border flex items-center justify-center ${
                        isAddingTo ? 'border-amber-400 bg-amber-900/30' : 'border-white/40 bg-white/10'
                      }`}>
                        {item.thumbnailUrl ? (
                          <img
                            key={item.thumbnailUrl}
                            src={item.thumbnailUrl}
                            alt={item.title || 'Item'}
                            className="w-full h-full object-cover"
                            onError={(e) => {
                              const img = e.currentTarget;
                              img.style.display = 'none';
                              const icon = document.createElement('span');
                              icon.textContent = '📷';
                              icon.className = 'text-sm';
                              img.parentElement?.appendChild(icon);
                            }}
                          />
                        ) : (
                          <span className="text-sm">📷</span>
                        )}
                      </div>

                      {/* Loading spinner overlay */}
                      {!item.id.startsWith('temp-') && item.draftStatus === 'DRAFT' && !item.aiError && item.thumbnailUrl && (
                        <div className="absolute inset-0 rounded-lg bg-black/20 flex items-center justify-center">
                          <div className="w-3 h-3 border-2 border-white/50 border-t-white rounded-full animate-spin" />
                        </div>
                      )}

                      {/* Status badge (top-right): on outer div, not clipped */}
                      {item.thumbnailUrl && (
                        <div
                          className={`absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full flex items-center justify-center text-xs font-bold z-10 ${status.bgColor} ${status.iconColor}`}
                        >
                          {status.icon}
                        </div>
                      )}

                      {/* Auto-enhance badge (top-left) */}
                      {item.autoEnhanced && (
                        <div className="absolute -top-1 -left-1 text-xs z-10">✨</div>
                      )}

                      {/* + button: always visible and clickable, bigger (w-7 h-7), corner-tucked */}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onAddToItem(item.id);
                        }}
                        className={`absolute -bottom-1.5 -right-1.5 w-7 h-7 rounded-full flex items-center justify-center text-sm font-bold text-white transition-all z-10 shadow-md ${
                          isAddingTo
                            ? 'bg-amber-600'
                            : 'bg-black/70 border border-white/60 hover:bg-black/90'
                        }`}
                        aria-label={isAddingTo ? 'Stop adding photos' : 'Add photos to this item'}
                        title={isAddingTo ? 'Stop adding photos' : 'Add photos to this item'}
                      >
                        {isAddingTo ? '×' : '+'}
                      </button>

                      {/* Feature #331: Voice-to-tag mic button (bottom-left corner, only rapidfire).
                          Suppressed for temp- IDs because the item doesn't exist server-side yet, 
                          POSTing /api/items/temp-xyz/description/append would 404. Reappears once
                          the real cuid lands in rapidItems state (typically 1-3s after capture). */}
                      {isRapidfire && !item.id.startsWith('temp-') && (
                        <VoiceTagButtonThumbnail
                          itemId={item.id}
                          isRecording={voiceItemId === item.id}
                          onVoiceInput={handleVoiceInput}
                          showIndicator={voiceIndicator?.itemId === item.id && voiceIndicator.showing}
                        />
                      )}
                    </div>
                  );
                })}

              {/* Regular mode photo thumbnails */}
              {!isRapidfire && photos.length > 0 && photos.map((photo, index) => (
                <div
                  key={index}
                  className="flex-shrink-0 relative cursor-pointer transition-all w-14 h-14 rounded-lg overflow-hidden border border-white/40"
                  onClick={() => setSelectedIndex(index)}
                  title={`Photo ${index + 1}`}
                >
                  {/* Thumbnail image */}
                  <img
                    src={photo.previewUrl}
                    alt={`Captured ${index + 1}`}
                    className="w-full h-full object-cover"
                  />

                  {/* Quick delete button (bottom-right corner) */}
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      deletePhoto(index);
                    }}
                    className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-red-600 hover:bg-red-700 text-white flex items-center justify-center text-xs font-bold transition-colors shadow-lg"
                    aria-label={`Delete photo ${index + 1}`}
                    title="Delete photo"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>{/* end inner flex */}
            </div>{/* end outer RTL scroll */}

            {/* Shutter: floats above the scroll strip in portrait mode.
                In landscape mode this is hidden. The landscape shutter is rendered above. */}
            {!isLandscape && <button
              onClick={capturePhoto}
              disabled={!cameraReady || (isRapidfire ? photos.length >= maxPhotos : tray.full)}
              className={`absolute left-1/2 -translate-x-1/2 top-1/2 -translate-y-1/2 z-10 w-16 h-16 rounded-full flex items-center justify-center transition-transform active:scale-90 ${
                isRapidfire
                  ? inAddMode
                    ? 'bg-gradient-to-br from-amber-600 to-amber-700 shadow-lg shadow-amber-600/50'
                    : 'bg-gradient-to-br from-amber-500 to-red-500 shadow-lg shadow-amber-500/50'
                  : 'border-4 border-white bg-white/20'
              }`}
              style={{
                opacity: cameraReady && (isRapidfire ? photos.length < maxPhotos : !tray.full) ? 1 : 0.5,
              }}
              aria-label="Capture photo"
            >
              {isRapidfire ? (
                <span className="text-2xl font-bold text-white">{inAddMode ? '+' : '⚡'}</span>
              ) : (
                <div className="w-12 h-12 rounded-full bg-white" />
              )}
            </button>}

            {/* Feature #341: Multi-angle role prompt removed (revisit in roadmap) */}
          </div>
        </div>


        {/* Full-screen preview overlay when a photo is tapped (regular mode filmstrip or carousel tap) */}
        {selectedIndex !== null && photos[selectedIndex] && (
          <div
            className="absolute inset-0 z-20 bg-black/80 flex items-center justify-center p-4"
            role="button"
            tabIndex={0}
            onClick={() => setSelectedIndex(null)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedIndex(null); } }}
          >
            <div className="relative max-w-full max-h-full" onClick={(e) => e.stopPropagation()}>
              <img
                src={photos[selectedIndex].previewUrl}
                alt={`Preview ${selectedIndex + 1}`}
                className="max-w-full max-h-[70vh] rounded-lg object-contain"
              />
              {/* Delete button overlay (top-right corner) */}
              <button
                onClick={() => {
                  deletePhoto(selectedIndex);
                  setSelectedIndex(null);
                }}
                className="absolute top-2 right-2 w-8 h-8 rounded-full bg-red-600 hover:bg-red-700 text-white flex items-center justify-center text-lg font-bold transition-colors"
                aria-label="Delete photo"
              >
                ×
              </button>
              <div className="absolute bottom-4 left-0 right-0 flex justify-center gap-4">
                <button
                  onClick={() => deletePhoto(selectedIndex)}
                  className="bg-red-600 text-white px-4 py-2 rounded-lg text-sm font-medium"
                >
                  Delete
                </button>
                <button
                  onClick={() => setSelectedIndex(null)}
                  className="bg-warm-700 text-white px-4 py-2 rounded-lg text-sm font-medium"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};


/**
 * VoiceTagButtonThumbnail: Lightweight inline voice input button for thumbnail
 * Used in rapidfire mode to capture description for a specific item
 */
interface VoiceTagButtonThumbnailProps {
  itemId: string;
  isRecording: boolean;
  onVoiceInput: (itemId: string, transcript: string) => void;
  showIndicator: boolean;
}

const VoiceTagButtonThumbnail: React.FC<VoiceTagButtonThumbnailProps> = ({
  itemId,
  isRecording,
  onVoiceInput,
  showIndicator,
}) => {
  const { isSupported, startListening, stopListening, errorCode } = useVoiceInput();
  const { showToast } = useToast();
  const [recordingState, setRecordingState] = useState<'idle' | 'listening' | 'processing'>('idle');

  /**
   * Attempt to recover from a 'not-allowed' SpeechRecognition error by calling
   * getUserMedia directly. If the permission state is 'prompt' (user dismissed
   * an earlier prompt without choosing), Chrome will re-show the dialog. If
   * permission is fully 'denied' at the site level, getUserMedia fails too
   * and we fall through to instructional copy. Pure browser API: web pages
   * cannot programmatically open chrome:// settings.
   */
  const attemptMicRecovery = async (): Promise<boolean> => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) return false;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop()); // release immediately
      return true;
    } catch {
      return false;
    }
  };

  const handleToggle = async () => {
    if (recordingState === 'idle') {
      setRecordingState('listening');
      await startListening();
    } else if (recordingState === 'listening') {
      const finalTranscript = await stopListening();
      setRecordingState('processing');

      if (finalTranscript.trim()) {
        onVoiceInput(itemId, finalTranscript);
      } else {
        // Empty transcript: surface a visible reason so the tap is never silent.
        if (errorCode === 'not-allowed' || errorCode === 'service-not-allowed') {
          const recovered = await attemptMicRecovery();
          if (recovered) {
            showToast('Mic permission granted. Tap the mic again to record.', 'success');
          } else {
            showToast(
              'Mic blocked. Click the 🔒 in your address bar → Site settings → Microphone → Allow, then reload.',
              'error',
            );
          }
        } else if (errorCode === 'no-speech') {
          showToast('No speech detected. Try speaking closer to the mic.', 'info');
        } else if (errorCode === 'audio-capture') {
          showToast('Microphone not available. Check device input settings.', 'error');
        } else if (errorCode && errorCode !== '') {
          showToast(`Voice input error (${errorCode}). Try again.`, 'error');
        } else {
          showToast('No speech detected. Try again.', 'info');
        }
      }

      setTimeout(() => {
        setRecordingState('idle');
      }, 500);
    }
  };

  if (!isSupported) {
    return null;
  }

  return (
    <div className="absolute -bottom-1.5 -left-1.5">
      {/* Success indicator */}
      {showIndicator && (
        <div className="absolute inset-0 flex items-center justify-center text-sm font-bold text-white animate-pulse">
          ✓
        </div>
      )}
      
      {/* Mic button */}
      <button
        onClick={(e) => {
          e.stopPropagation();
          handleToggle();
        }}
        className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold text-white transition-all z-10 shadow-md ${
          recordingState === 'listening'
            ? 'bg-red-500 animate-pulse'
            : recordingState === 'processing'
            ? 'bg-amber-600'
            : 'bg-blue-600 hover:bg-blue-700'
        }`}
        aria-label={recordingState === 'listening' ? 'Stop recording' : 'Record description'}
        title={recordingState === 'listening' ? 'Listening...' : 'Record description with voice'}
      >
        {recordingState === 'processing' ? (
          <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <circle cx="12" cy="12" r="10" strokeWidth="2" strokeOpacity="0.25" />
            <path d="M12 2a10 10 0 0 1 0 20" strokeWidth="2" />
          </svg>
        ) : (
          <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
            <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3z" />
            <path d="M17 16.91c-1.48 1.46-3.51 2.36-5.76 2.36s-4.29-.9-5.77-2.36l-1.44 1.44c1.96 1.97 4.68 3.19 7.2 3.19s5.25-1.22 7.2-3.19l-1.43-1.44z" />
          </svg>
        )}
      </button>
    </div>
  );
};


export default RapidCapture;
