/**
 * The half-made sale of create-sale in this browser, and which sale on the server it was saved as.
 *
 * Every form has a key of its own (form.draftKey). The server sale is stored under that key: with one entry for the whole
 * browser, a second tab with another sale saved over the sale of the first. The draft itself is kept twice. This tab has its
 * own copy (sessionStorage), so a reload brings back what was typed here. The copy of the browser (localStorage) is the last
 * one saved in any tab, for coming back later.
 *
 * A form is saved to its sale only while that sale is this form's own draft: not after the form was done (published, or on to
 * add its items), and not once the server says it is no longer a draft. Otherwise the next sale typed in would replace a live
 * one. What was typed then becomes a sale of its own, unless it is exactly what that sale was made of.
 * Tested in lib/__tests__/saleDraft.test.ts.
 */
export interface DraftSale {
  id: string;
  /** Flags only the POST /sales response carries; kept so a retried publish still shows the right screen. */
  isFirstSaleFreePro?: boolean;
  firstSaleUnlocked?: boolean;
  /** What was in the form when it was last saved to this sale (the `content` of saveDraftSale). */
  savedAs?: string;
}
interface StoredSale extends DraftSale {
  /** '' while there is no answer yet from making it. */
  id: string;
  owner: string;
  /** Photos that were sent along with making the sale, as long as it isn't known whether they are on it (rememberPhotosSent). */
  photosSent?: string[];
  /** The sales this form is done with. */
  done?: string[];
}
interface Keyed { draftKey: string }
export interface StoredDraft {
  form: Keyed & Record<string, unknown>;
  photos: string | null;
  /** 0 when it isn't known. */
  savedAt: number;
  owner: string | null;
}

const FORM = 'findasale_create_sale_draft';
const SAVED_AT = `${FORM}_saved_at`;
const PHOTOS = `${FORM}_photos`;
const OWNER = `${FORM}_owner`;
const SALES = `${FORM}_server_sales`;
/** The one server sale of a draft from before the keys. */
const OLD_SALE = `${FORM}_server_sale`;
const OLD_KEY = 'before-keys-';
const MOST_SALES = 20;

export const newDraftKey = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

/** Storage can be blocked or full. The draft is then only in the page. */
function tryStorage<T>(use: () => T, otherwise: T): T {
  try { return use(); } catch { return otherwise; }
}
const parse = (raw: string | null) => tryStorage(() => JSON.parse(raw || 'null'), null);
const stores = (): Storage[] =>
  [() => window.sessionStorage, () => window.localStorage].flatMap((get) => tryStorage(() => [get()], []));

function draftIn(store: Storage): StoredDraft | null {
  const form = parse(store.getItem(FORM));
  if (!form || typeof form !== 'object') return null;
  const savedAt = Number(store.getItem(SAVED_AT)) || 0;
  // Two tabs that open the same old draft have to get the same key.
  return { form: { ...form, draftKey: form.draftKey || OLD_KEY + savedAt }, photos: store.getItem(PHOTOS), savedAt, owner: store.getItem(OWNER) };
}
function clear(store: Storage) {
  for (const key of [FORM, SAVED_AT, PHOTOS, OWNER, OLD_SALE]) store.removeItem(key);
}

/** The draft of this tab, else the last one saved in this browser. */
export const readDraft = (): StoredDraft | null =>
  stores().reduce<StoredDraft | null>((found, store) => found ?? tryStorage(() => draftIn(store), null), null);

function write(store: Storage, { form, photos, savedAt, owner }: StoredDraft) {
  store.setItem(FORM, JSON.stringify(form));
  store.setItem(PHOTOS, photos ?? 'null');
  store.setItem(SAVED_AT, String(savedAt));
  store.setItem(OWNER, owner ?? '');
}
/** Returns whether it was stored. */
export const saveDraft = (draft: StoredDraft): boolean =>
  stores().map((store) => tryStorage(() => { write(store, draft); return true; }, false)).some(Boolean);

/** A draft from the browser becomes the one of this tab, so another tab that saves its own doesn't take its place on a reload. */
export const keepDraftInTab = (draft: StoredDraft): void => tryStorage(() => write(window.sessionStorage, draft), undefined);

const copiesOf = (key: string) => stores().filter((store) => tryStorage(() => draftIn(store)?.form.draftKey === key, false));

export function saveDraftPhotos(key: string, photos: unknown): void {
  for (const store of copiesOf(key)) tryStorage(() => store.setItem(PHOTOS, JSON.stringify(photos)), undefined);
}

/** "Start fresh". The draft of another form stays. */
export const forgetDraft = (key: string): void => copiesOf(key).forEach((store) => tryStorage(() => clear(store), undefined));

/** On a shared computer: whatever another account left behind. Also a draft that doesn't say whose it is. */
export function forgetOthersDrafts(owner: string): void {
  for (const store of stores()) tryStorage(() => { if (store.getItem(FORM) && store.getItem(OWNER) !== owner) clear(store); }, undefined);
  writeSales(Object.entries(readSales()).filter(([, sale]) => sale.owner === owner));
}

// ── the sale on the server ──

const readSales = (): Record<string, StoredSale> => tryStorage(() => parse(window.localStorage.getItem(SALES)), null) ?? {};
const writeSales = (sales: [string, StoredSale][]) =>
  tryStorage(() => window.localStorage.setItem(SALES, JSON.stringify(Object.fromEntries(sales.slice(-MOST_SALES)))), undefined);
const putSale = (key: string, sale: StoredSale | null) =>
  writeSales([...Object.entries(readSales()).filter(([other]) => other !== key), ...(sale ? [[key, sale] as [string, StoredSale]] : [])]);

const isDone = (sale: StoredSale) => !!sale.done?.includes(sale.id);

/** What is known of the sale of this form, also when the form is done. */
function knownSale(key: string): StoredSale | null {
  const own = readSales()[key];
  const sale = own?.id ? own : (key.startsWith(OLD_KEY) ? tryStorage(() => parse(window.localStorage.getItem(OLD_SALE)), null) : null);
  return typeof sale?.id === 'string' && sale.id ? sale : null;
}

/** The draft on the server that this form was saved as, here or in another tab with the same form. */
export function draftSale(key: string): DraftSale | null {
  const sale = knownSale(key);
  return sale && !isDone(sale) ? sale : null;
}

/** Whether another tab was done with this form as it is here. Nothing is left to keep then. */
export function isFinishedAs(key: string, content: () => string): boolean {
  const sale = knownSale(key);
  return !!sale && isDone(sale) && tryStorage(() => sale.savedAs === content(), false);
}

export const rememberDraftSale = (key: string, { id, isFirstSaleFreePro, firstSaleUnlocked, savedAs }: DraftSale, owner: string): void =>
  putSale(key, { id, isFirstSaleFreePro, firstSaleUnlocked, savedAs, owner, done: readSales()[key]?.done, photosSent: readSales()[key]?.photosSent });

/**
 * The photos that go along with making a sale, written down before they are sent. When the answer gets lost, the sale can have a
 * photo that this page never saw there. After a reload nothing else tells that apart from one that was added elsewhere, and a
 * photo removed here would come back (photosSentBefore in lib/salePhotos.ts).
 */
export function rememberPhotosSent(key: string, urls: string[], owner: string): void {
  if (urls.length > 0) putSale(key, { ...(readSales()[key] ?? { id: '', owner }), photosSent: Array.from(new Set([...photosSentFor(key), ...urls])) });
}
export const photosSentFor = (key: string): string[] => readSales()[key]?.photosSent ?? [];
/** The photos of the sale are saved as they are here. */
export function forgetPhotosSent(key: string): void {
  const { photosSent, ...sale } = readSales()[key] ?? {};
  if (photosSent) putSale(key, sale.id || sale.done ? sale as StoredSale : null);
}

/** The sale is gone from the server. Another tab may have made a new one for this form already: that stays. */
export function forgetDraftSale(key: string, id: string): void {
  if (readSales()[key]?.id === id) putSale(key, null);
  tryStorage(() => { if (parse(window.localStorage.getItem(OLD_SALE))?.id === id) window.localStorage.removeItem(OLD_SALE); }, undefined);
}

/**
 * Sent along when a sale is made of this form, so that trying again after the answer got lost gives the same draft instead of a
 * second one (packages/backend/src/utils/saleCreateKey.ts). Another key once the form was done with a sale: what is typed after
 * that becomes the next one.
 */
export const createKey = (key: string): string => `${key}:${readSales()[key]?.done?.length ?? 0}`;

interface Get { get: (url: string) => Promise<{ data: any }> }
/**
 * The sale as its owner sees it. This address answers visitors too: once the short-lived sign-in cookie has run out it says 404
 * for a draft, as if the sale was deleted. So a 404 only counts after a call that needs a sign-in, which renews the session
 * (lib/api.ts). When that fails nothing is known of the sale, and its error is thrown.
 */
export async function getOwnSale(api: Get, id: string): Promise<{ data: any }> {
  try {
    return await api.get(`/sales/${id}`);
  } catch (error) {
    if ((error as { response?: { status?: number } })?.response?.status !== 404) throw error;
    await api.get('/users/me');
    return api.get(`/sales/${id}`);
  }
}

/** The form is done: its sale is published, or goes on in add-items. */
export function finishDraft(key: string, { id, savedAs }: DraftSale, owner: string): void {
  putSale(key, { id, savedAs, owner, done: [...(readSales()[key]?.done ?? []), id] });
  forgetDraft(key);
}

/**
 * Saves the form to its own draft, or makes a sale of it. `mine` is what this page itself saved it as before, `content` is what
 * is in the form. `statusOf` and `update` throw when that sale is gone or no longer a draft (`isGone`), and then a new one is
 * made. `again`: the sale was made of exactly this form already, so there is nothing to write. That is another tab with the
 * same form, or a second try after the answer to publishing got lost. `create` gets the key to send along, and `update` for
 * when the server says that an earlier try made the sale already.
 * Two tabs with the same form go one after the other, or both would make one.
 */
export async function saveDraftSale<T>({ key, content, mine, statusOf, update, again, isGone, create }: {
  key: string;
  content: string;
  mine: DraftSale | null;
  statusOf: (id: string) => Promise<string | undefined>;
  update: (sale: DraftSale) => Promise<T>;
  again: (sale: DraftSale, status: string) => T;
  isGone: (error: unknown) => boolean;
  create: (idempotencyKey: string, update: (sale: DraftSale) => Promise<T>) => Promise<T>;
}): Promise<T> {
  const save = async () => {
    const known = knownSale(key);
    for (const sale of [known, mine?.id === known?.id ? null : mine]) {
      if (!sale) continue;
      const done = !!known?.done?.includes(sale.id);
      const same = sale.savedAs === content;
      if (done && !same) continue;
      try {
        const status = await statusOf(sale.id);
        if (status === 'DRAFT' && !done) return await update(sale);
        if (same && (status === 'DRAFT' || status === 'PUBLISHED')) return again(sale, status);
      } catch (error) {
        if (!isGone(error)) throw error;
        forgetDraftSale(key, sale.id);
      }
    }
    return create(createKey(key), update);
  };
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request(`${FORM}-${key}`, save) as Promise<T> : save();
}
