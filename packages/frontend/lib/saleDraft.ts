/**
 * The half-made sale of create-sale in this browser, and which sale on the server it was saved as.
 *
 * Every form has a key of its own (form.draftKey). The server sale is stored under that key: with one entry for the whole
 * browser, a second tab with another sale saved over the sale of the first. The draft itself is kept twice. This tab has its
 * own copy (sessionStorage), so a reload brings back what was typed here. The copy of the browser (localStorage) is the last
 * one saved in any tab, for coming back later.
 * Tested in lib/__tests__/saleDraft.test.ts.
 */
export interface DraftSale {
  id: string;
  /** Flags only the POST /sales response carries; kept so a retried publish still shows the right screen. */
  isFirstSaleFreePro?: boolean;
  firstSaleUnlocked?: boolean;
}
interface StoredSale extends DraftSale {
  owner: string;
  /** The name the sale had when its form was done. */
  finishedAs?: string;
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

/**
 * The sale this form was saved as, here or in another tab with the same form. A form that is done stays known, so the other
 * tab doesn't make the sale a second time. Only when the name is another one by now, it is another sale.
 */
export function draftSale(key: string, name: unknown): DraftSale | null {
  const sale = readSales()[key] ?? (key.startsWith(OLD_KEY) ? tryStorage(() => parse(window.localStorage.getItem(OLD_SALE)), null) : null);
  if (typeof sale?.id !== 'string' || !sale.id) return null;
  return sale.finishedAs !== undefined && sale.finishedAs !== String(name ?? '').trim() ? null : sale;
}

export const rememberDraftSale = (key: string, { id, isFirstSaleFreePro, firstSaleUnlocked }: DraftSale, owner: string): void =>
  putSale(key, { id, isFirstSaleFreePro, firstSaleUnlocked, owner });

/** The sale is gone from the server. Another tab may have made a new one for this form already: that stays. */
export function forgetDraftSale(key: string, id: string): void {
  if (readSales()[key]?.id === id) putSale(key, null);
  tryStorage(() => { if (parse(window.localStorage.getItem(OLD_SALE))?.id === id) window.localStorage.removeItem(OLD_SALE); }, undefined);
}

/** The form is done: its sale is published, or goes on in add-items. */
export function finishDraft(key: string, sale: DraftSale, name: string, owner: string): void {
  putSale(key, { id: sale.id, owner, finishedAs: name.trim() });
  forgetDraft(key);
}

/**
 * Saves the form to its own sale, or makes one. `mine` is what this page itself saved it as before. `update` throws when that
 * sale is gone (`isGone`), and then a new one is made of what is in the form. Two tabs with the same form go one after the
 * other, or both would make one.
 */
export async function saveDraftSale<T>({ key, name, mine, update, isGone, create }: {
  key: string;
  name: string;
  mine: DraftSale | null;
  update: (sale: DraftSale) => Promise<T>;
  isGone: (error: unknown) => boolean;
  create: () => Promise<T>;
}): Promise<T> {
  const save = async () => {
    const known = draftSale(key, name);
    for (const sale of [known, mine?.id === known?.id ? null : mine]) {
      if (!sale) continue;
      try {
        return await update(sale);
      } catch (error) {
        if (!isGone(error)) throw error;
        forgetDraftSale(key, sale.id);
      }
    }
    return create();
  };
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request(`${FORM}-${key}`, save) as Promise<T> : save();
}
