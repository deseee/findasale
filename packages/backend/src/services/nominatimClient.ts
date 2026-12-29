/**
 * The only door to nominatim.openstreetmap.org. Every backend lookup goes through searchNominatim(), because the service
 * allows one request a second for the whole server and refuses all of them for a while once that is broken.
 *
 *  - One request at a time, their starts at least MIN_GAP_MS apart, whoever asks.
 *  - 'page' (someone is waiting) goes ahead of 'job' (cron runs, background checks). A page whose turn would take longer
 *    than PAGE_MAX_WAIT_MS gets NominatimUnavailableError instead of a longer wait.
 *  - When Nominatim refuses, nothing is asked until the pause is over: everyone waiting, and everyone who asks meanwhile,
 *    gets NominatimUnavailableError at once. Callers carry on with their other sources or answer "error".
 *
 * An error never means "no such place". Only an empty list does.
 * All of this is process memory: after a restart the first lookup finds out whether the refusal still stands.
 */
import axios from 'axios';

const SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'FindA.Sale/1.0 (https://finda.sale; support@finda.sale)';

const MIN_GAP_MS = 1100;
const REQUEST_TIMEOUT_MS = 8000;
const PAGE_MAX_WAIT_MS = 4000;

const FIRST_PAUSE_MS = 10 * 60 * 1000; // doubles with each refusal in a row
const LONGEST_PAUSE_MS = 2 * 60 * 60 * 1000;
const LONGEST_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export type NominatimPriority = 'page' | 'job';

/** Nominatim was not asked, or refused to answer: nothing is known about the place. */
export class NominatimUnavailableError extends Error {
  constructor(readonly reason: 'paused' | 'busy') {
    super(reason === 'paused' ? 'Nominatim is refusing lookups for now' : 'Nominatim queue is too long');
    this.name = 'NominatimUnavailableError';
  }
}

interface Waiting {
  params: Record<string, unknown>;
  resolve: (hits: any[]) => void;
  reject: (err: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const waiting: Record<NominatimPriority, Waiting[]> = { page: [], job: [] };
let working = false;
let lastStartedAt = 0;
let pausedUntil = 0;
let refusalsInARow = 0;

/** Search Nominatim. Resolves to its matches (an empty list = it looked and there is none); rejects when it could not answer. */
export function searchNominatim(params: Record<string, unknown>, priority: NominatimPriority): Promise<any[]> {
  return new Promise((resolve, reject) => {
    if (Date.now() < pausedUntil) return reject(new NominatimUnavailableError('paused'));
    const ask: Waiting = { params, resolve, reject };
    if (priority === 'page') {
      if (waiting.page.length * MIN_GAP_MS >= PAGE_MAX_WAIT_MS) return reject(new NominatimUnavailableError('busy'));
      ask.timer = setTimeout(() => {
        waiting.page.splice(waiting.page.indexOf(ask), 1);
        reject(new NominatimUnavailableError('busy'));
      }, PAGE_MAX_WAIT_MS);
    }
    waiting[priority].push(ask);
    void work();
  });
}

async function work(): Promise<void> {
  if (working) return;
  working = true;
  while (waiting.page.length + waiting.job.length > 0) {
    // The upper bound is for a clock that was set back.
    const gap = Math.min(lastStartedAt + MIN_GAP_MS - Date.now(), MIN_GAP_MS);
    if (gap > 0) await new Promise((r) => setTimeout(r, gap));
    const ask = waiting.page.shift() ?? waiting.job.shift(); // picked after the gap, so a page that came meanwhile is first
    if (!ask) continue;
    clearTimeout(ask.timer);
    lastStartedAt = Date.now();
    try {
      const hits = await request(ask.params);
      refusalsInARow = 0;
      ask.resolve(hits);
    } catch (err) {
      const status = (err as any)?.response?.status;
      if (isRefusal(status)) {
        pause(status, (err as any).response.headers?.['retry-after']);
        ask.reject(new NominatimUnavailableError('paused'));
      } else {
        ask.reject(err);
      }
    }
  }
  working = false;
}

async function request(params: Record<string, unknown>): Promise<any[]> {
  const response = await axios.get(SEARCH_URL, {
    params: { ...params, format: 'json' },
    headers: { 'User-Agent': USER_AGENT },
    timeout: REQUEST_TIMEOUT_MS,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS + 2000), // `timeout` alone can miss a stuck connect, which would hold up the queue
  });
  // A block page served as 200 must not read as "no match".
  if (!Array.isArray(response.data)) throw new Error('Nominatim answered with something other than a list of matches');
  return response.data;
}

/**
 * Too fast (429), blocked (403), over its bandwidth (509) or overloaded (503). 629, which production logged on 2026-12-28,
 * is in no HTTP standard and OpenStreetMap documents it nowhere; no 6xx can be an answer, so all of them count.
 */
function isRefusal(status: unknown): boolean {
  return typeof status === 'number' && ([403, 429, 503, 509].includes(status) || status >= 600);
}

/** Retry-After is a number of seconds or a date. Null when absent or unreadable. */
function retryAfterMs(header: unknown): number | null {
  if (typeof header !== 'string' || !header.trim()) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return ms > 0 ? Math.min(ms, LONGEST_RETRY_AFTER_MS) : null;
}

function pause(status: number, retryAfter: unknown): void {
  const ownPause = Math.min(FIRST_PAUSE_MS * 2 ** refusalsInARow, LONGEST_PAUSE_MS);
  const ms = Math.max(retryAfterMs(retryAfter) ?? ownPause, MIN_GAP_MS);
  refusalsInARow++;
  pausedUntil = Date.now() + ms;
  const dropped = [...waiting.page.splice(0), ...waiting.job.splice(0)];
  for (const ask of dropped) {
    clearTimeout(ask.timer);
    ask.reject(new NominatimUnavailableError('paused'));
  }
  console.warn(`[nominatim] refused with status ${status}: no lookups for ${Math.ceil(ms / 1000)}s (${dropped.length} waiting were turned away)`);
}
