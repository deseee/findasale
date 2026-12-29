/**
 * The only door to nominatim.openstreetmap.org. Every backend lookup goes through searchNominatim(), because its usage
 * policy (https://operations.osmfoundation.org/policies/nominatim/) allows one request a second for the whole server, and
 * scripts that run on a schedule 4 a minute. Once that is broken it refuses all of them for a while.
 *
 *  - One request at a time, their starts at least MIN_GAP_MS apart, whoever asks.
 *  - 'job' (cron runs, background checks) starts at least JOB_GAP_MS after the job lookup before it, all jobs together. Its
 *    turn can take minutes, so it has no time limit in the queue: only the request itself has one, REQUEST_TIMEOUT_MS.
 *  - 'page' (someone is waiting) goes ahead of 'job' and never waits for JOB_GAP_MS. A page without its answer after
 *    pagePatienceMs() gets NominatimUnavailableError instead of a longer wait.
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
const JOB_GAP_MS = 15_000;
const REQUEST_TIMEOUT_MS = 8000;
// City pages set no time limit of their own; the backend cuts every request off after 30 s (middleware/requestTimeout.ts).
const PAGE_PATIENCE_MS = 15_000; // about 13 city pages at once
const PAGE_PATIENCE_WHEN_FAILING_MS = 4000;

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

/** For the gap and the pause: unlike Date.now(), it never jumps when the server's clock is set. */
const now = () => performance.now();

const waiting: Record<NominatimPriority, Waiting[]> = { page: [], job: [] };
let working = false;
let lastStartedAt = -Infinity;
let lastJobStartedAt = -Infinity;
let wakeUp = () => {}; // ends the wait for the next turn early
let failing = false; // the last request got no answer
let pausedUntil = 0;
let refusalsInARow = 0;

/** How long a page should wait for its answer, all its lookups together: long while Nominatim answers, short when it doesn't. */
export const pagePatienceMs = () => (failing ? PAGE_PATIENCE_WHEN_FAILING_MS : PAGE_PATIENCE_MS);

/**
 * Search Nominatim. Resolves to its matches (an empty list = it looked and there is none); rejects when it could not answer.
 *
 * @param patienceMs  For a page: how long to wait for the answer, its turn in the queue included. A job waits its turn.
 */
export function searchNominatim(
  params: Record<string, unknown>,
  priority: NominatimPriority,
  patienceMs: number = pagePatienceMs()
): Promise<any[]> {
  return new Promise((resolve, reject) => {
    if (now() < pausedUntil) return reject(new NominatimUnavailableError('paused'));
    const ask: Waiting = { params, resolve, reject };
    if (priority === 'page') {
      if (waiting.page.length * MIN_GAP_MS >= patienceMs) return reject(new NominatimUnavailableError('busy'));
      ask.timer = setTimeout(() => {
        const at = waiting.page.indexOf(ask);
        if (at !== -1) waiting.page.splice(at, 1); // else it is being asked now, and the answer comes too late
        reject(new NominatimUnavailableError('busy'));
      }, patienceMs);
    }
    waiting[priority].push(ask);
    if (priority === 'page') wakeUp(); // the queue may be waiting for a job's turn
    void work();
  });
}

async function work(): Promise<void> {
  if (working) return;
  working = true;
  while (waiting.page.length + waiting.job.length > 0) {
    const priority: NominatimPriority = waiting.page.length > 0 ? 'page' : 'job';
    const turn = Math.max(lastStartedAt + MIN_GAP_MS, priority === 'job' ? lastJobStartedAt + JOB_GAP_MS : 0);
    if (turn > now()) {
      await sleepUntil(turn);
      continue; // a page may have come meanwhile, or given up
    }
    const ask = waiting[priority].shift()!;
    lastStartedAt = now();
    if (priority === 'job') lastJobStartedAt = lastStartedAt;
    try {
      const hits = await request(ask.params);
      refusalsInARow = 0;
      failing = false;
      ask.resolve(hits);
    } catch (err) {
      failing = true;
      const status = err instanceof BlockPageError ? 'a block page' : (err as any)?.response?.status;
      if (err instanceof BlockPageError || isRefusal(status)) {
        pause(status, (err as any).response?.headers?.['retry-after']);
        ask.reject(new NominatimUnavailableError('paused'));
      } else {
        ask.reject(err);
      }
    }
    clearTimeout(ask.timer);
  }
  working = false;
}

/** Until that time, or until wakeUp(). */
function sleepUntil(time: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.ceil(time - now()));
    wakeUp = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

/** Answered 200, but with a web page (or other text) where JSON belongs: a refusal in disguise. */
class BlockPageError extends Error {}

async function request(params: Record<string, unknown>): Promise<any[]> {
  const response = await axios.get(SEARCH_URL, {
    params: { ...params, format: 'json' },
    headers: { 'User-Agent': USER_AGENT },
    timeout: REQUEST_TIMEOUT_MS,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS + 2000), // `timeout` alone can miss a stuck connect, which would hold up the queue
  });
  if (typeof response.data === 'string') throw new BlockPageError('Nominatim answered with a page instead of JSON');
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

function pause(status: number | string, retryAfter: unknown): void {
  const ownPause = Math.min(FIRST_PAUSE_MS * 2 ** refusalsInARow, LONGEST_PAUSE_MS);
  const ms = Math.max(retryAfterMs(retryAfter) ?? ownPause, MIN_GAP_MS);
  refusalsInARow++;
  pausedUntil = now() + ms;
  const dropped = [...waiting.page.splice(0), ...waiting.job.splice(0)];
  for (const ask of dropped) {
    clearTimeout(ask.timer);
    ask.reject(new NominatimUnavailableError('paused'));
  }
  console.warn(`[nominatim] refused with ${status}: no lookups for ${Math.ceil(ms / 1000)}s (${dropped.length} waiting were turned away)`);
}
