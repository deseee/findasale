import axios from 'axios';

/** Why an upload failed, in words for the organizer. */
export function uploadErrorMessage(err: any): string {
  if (err.onlyOnce) {
    return 'No answer came back, so this photo may be saved already. Look for it in your items before you send it again.';
  } else if (err.response?.status === 429) {
    const retryAfter = err.response.headers['retry-after'];
    const retryAfterSecs = retryAfter ? parseInt(retryAfter, 10) : 60;
    return `Rate limited. Please wait ${retryAfterSecs}s before trying`;
  } else if (err.response?.status === 403 && err.response?.data?.upgradeRequired) {
    const { tier, limit } = err.response.data;
    const most = limit ? `your plan allows ${limit} photos per item.` : 'it has as many photos as your plan allows.';
    return `The item is full: ${most}${tier === 'SIMPLE' ? ' Upgrade to PRO for 10.' : ''}`;
  } else if (err.response?.status === 413) {
    // Bug fix (2026-07-03): should be rare now that autoEnhanceImage caps resolution
    // before upload, but keep an honest message instead of the generic fallback if a
    // device still somehow produces an oversized file.
    return 'Photo too large. Try a lower-detail shot or check your camera settings.';
  } else if (err.response?.data?.message) {
    return err.response.data.message;
  } else if (!axios.isAxiosError(err) && err instanceof Error && err.message) {
    // Bug fix (2026-07-14): a plain client-thrown Error (not an HTTP/network
    // failure) was previously falling into the "no response" branch below and
    // getting relabeled "Network error: check your connection and try again",
    // even on a fully healthy connection. These errors already carry an accurate,
    // user-friendly message (e.g. "The item you were adding this photo to is no
    // longer available."): show that instead of a misleading network message.
    // Confirmed via Sentry FINDASALE-NEXTJS-Q, 2026-07-14 (real organizer test account).
    return err.message;
  } else if (!err.response) {
    // No response at all on a real AxiosError = genuine network-level failure
    // (offline, DNS, request aborted): distinct from a server error or a plain
    // client-side Error, worth telling the user which it was.
    return 'Network error. Check your connection and try again';
  }
  return 'Upload failed';
}
