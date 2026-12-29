/**
 * Every photo taken with a camera on this page, the item it is for, and how far it has got.
 *
 * This is the only place that knows. The strip, the "not uploaded yet" banner, the lighting question, Retake, Delete
 * and the warning on leaving all read it, so they can't disagree about a photo.
 *
 * An item's photos go up one at a time, in the order they were taken. While the item doesn't exist yet, the first of
 * them makes it. If that one fails, the others wait for it; if it is taken back, the next one makes the item.
 */
import { inTurn, TakeBack } from './personCheck/takeBack';

export interface CameraPhoto {
  blob: Blob;
  previewUrl: string;
}

/**
 * preparing: being cropped and checked. held: the organizer is asked about the lighting. waiting: for its turn.
 * failed: kept for "Try again". saved: on the item. gone: taken back, or deleted with its item.
 */
type ShotState = 'preparing' | 'held' | 'waiting' | 'sending' | 'failed' | 'saved' | 'gone';

export interface Shot {
  /** Made here and the same on every try, so the server knows a photo it has seen before. */
  readonly id: string;
  /** The preview URL it was taken with. The person check knows it by this. */
  readonly key: string;
  blob: Blob | null;
  enhanced: boolean;
  state: ShotState;
  tier: 1 | 2 | 3;
  /** Its address, once uploaded. It can have one without being on the item yet. */
  url: string | null;
  /** This photo's upload made the item. */
  madeItem: boolean;
  /** No clear answer came back, so it may be saved: as an item of its own, or on the item it was sent to. */
  unsure: 'made' | 'added' | null;
  /** The server that may have saved it would save it again. Only the organizer can say to send it once more. */
  onlyOnce: boolean;
  /** The items the organizer saw when they said to send it once more. It goes after a last look at the list, or on leaving. */
  chosen: Set<string> | null;
  askedBack: boolean;
  /** Why it failed, for the organizer. */
  failure: string;
  /** It failed because the item can't take more photos. Trying again won't help until there is room. */
  full: boolean;
  /** A picture for the strip that outlives the camera. */
  ownPreview: string | null;
  /** The try that is running now. Never rejects. */
  attempt: Promise<void>;
  /** The first time it is saved, gone or failed. */
  readonly decided: Promise<void>;
  decide: () => void;
}

export interface ItemShots {
  /** The strip's id for it until it is saved. For an item that existed already, its real id. */
  readonly id: string;
  itemId: string | null;
  deleted: boolean;
  /** Retake asked the server to delete it, and it has not been heard that it is still there. */
  goesWithRetake: boolean;
  /** Whose item it is, if photos are being taken for a consignor. */
  readonly consignorId: string | null;
  shots: Shot[];
  busy: boolean;
}

export interface CapturesIo {
  /** Readies a photo for upload. `cover` is the first photo of a batch. */
  prepare: (photo: Blob, cover: boolean) => Promise<{ blob: Blob; enhanced: boolean; tier: 1 | 2 | 3 }>;
  /** Can the organizer be asked about the lighting now? */
  canAsk: () => boolean;
  /** Rejects with `onlyOnce` if the photo may be saved and another try could save it twice. */
  makeItem: (shot: Shot, item: ItemShots) => Promise<{ itemId: string; photoUrl?: string | null }>;
  upload: (shot: Shot) => Promise<string>;
  /** `maybeThere`: an earlier try got no answer, so it may be on the item already. */
  addToItem: (itemId: string, url: string, maybeThere: boolean) => Promise<unknown>;
  /**
   * The item an unanswered makeItem made, if it did, with the photo's address if it is still on it. Makes sure that it
   * doesn't make one after this either.
   */
  findMade: (shot: Shot) => Promise<{ itemId: string; photoUrl?: string | null } | null>;
  takeBack: (itemId: string, url: string, mayDelete: () => boolean) => Promise<TakeBack>;
  /** Deletes an item that was made after the organizer had deleted its photo. Deals with its own errors. */
  deleteItem: (itemId: string, photoUrl?: string | null) => Promise<void>;
  /** Is the organizer adding photos to this item right now? */
  isAddingTo: (item: ItemShots) => boolean;
  explain: (err: any) => string;
}

export interface CapturesEvents {
  changed: () => void;
  itemMade: (item: ItemShots, shot: Shot) => void;
  photoAdded: (item: ItemShots, shot: Shot) => void;
  /** There is nothing left to ask about this photo. */
  photoGone: (key: string) => void;
  /** These failed just now. `kept` is false once the page is gone: nobody can try again. */
  failed: (shots: Shot[], reason: string, kept: boolean) => void;
  error: (err: unknown, shot: Shot, item: ItemShots) => void;
  /** The item turned out to be deleted somewhere else, and `count` photos went with it. */
  itemWasDeleted: (count: number) => void;
  /** It was taken back, but the server could not be asked whether it had been saved. */
  leftBehind: () => void;
}

/** What Retake did. `later` means: the photo may be saved, which is looked into when there is a connection. */
export type Retaken = { do: 'stopped'; later: boolean } | (TakeBack & { itemId: string; url: string });

export interface StripEntry {
  id: string;
  thumbnailUrl?: string;
  draftStatus: 'DRAFT' | 'PENDING_REVIEW' | 'PUBLISHED';
  aiError?: string;
}

const CLEAN_UP_TRIES = 5;

const isOpen = (shot: Shot) => shot.state !== 'saved' && shot.state !== 'gone';

/** "temp-" is how the rest of the app knows an entry that is not on the server yet. */
const newId = () =>
  `temp-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2).padEnd(11, '0')}`}`;

export class CameraCaptures {
  private items: ItemShots[] = [];
  private left = false;
  private readonly deletedIds = new Set<string>();
  private readonly photoCounts = new Map<string, number>();
  private cleanUps: { run: () => Promise<unknown>; tries: number }[] = [];

  constructor(
    private readonly io: CapturesIo,
    private readonly tell: CapturesEvents
  ) {}

  /* ---------- taking photos ---------- */

  /** Photos for one item: the one `to` stands for, or a new one. */
  add(photos: CameraPhoto[], to: string | null, consignorId: string | null = null): { item: ItemShots; shots: Shot[] } {
    let item = to === null ? undefined : this.itemFor(to);
    if (!item) {
      const existing = to !== null && !to.startsWith('temp-') && !this.deletedIds.has(to) ? to : null;
      item = { id: existing ?? newId(), itemId: existing, deleted: false, goesWithRetake: false, consignorId, shots: [], busy: false };
      this.items.push(item);
    }
    const target = item;
    // The first photo has to go before this one can.
    if (!target.itemId) this.again(target, target.shots.filter((s) => s.state === 'failed' && !s.onlyOnce));
    const shots = photos.map(newShot);
    target.shots.push(...shots);
    shots.forEach((shot, n) => void this.prepare(target, shot, n === 0));
    this.tell.changed();
    return { item: target, shots };
  }

  private async prepare(item: ItemShots, shot: Shot, cover: boolean): Promise<void> {
    const raw = shot.blob!;
    const ready = await this.io.prepare(raw, cover).catch(() => ({ blob: raw, enhanced: false, tier: 1 as const }));
    if (shot.state !== 'preparing') return; // taken back or deleted meanwhile
    Object.assign(shot, ready);
    shot.state = ready.tier !== 1 && !this.left && this.io.canAsk() ? 'held' : 'waiting';
    this.tell.changed();
    void this.send(item);
  }

  /* ---------- sending ---------- */

  private next(item: ItemShots, failed: Shot[]): Shot | undefined {
    // Once the page is gone nobody can decide about an onlyOnce photo, so the others don't wait for it.
    const open = item.shots.filter((s) => isOpen(s) && !(this.left && s.state === 'failed' && s.onlyOnce));
    if (!item.itemId && open[0]?.state === 'failed') {
      const waiting = open.filter((s) => s.state === 'waiting');
      waiting.forEach((s) => this.fail(s, open[0].failure, false));
      failed.push(...waiting);
      return undefined;
    }
    const first = open.find((s) => s.state !== 'failed');
    return first?.state === 'waiting' ? first : undefined;
  }

  private async send(item: ItemShots): Promise<void> {
    if (item.busy) return;
    item.busy = true;
    const failed: Shot[] = [];
    for (let shot = this.next(item, failed); shot; shot = this.next(item, failed)) {
      shot.state = 'sending';
      shot.attempt = this.sendOne(item, shot);
      await shot.attempt;
      if ((shot.state as ShotState) === 'failed') failed.push(shot);
      this.tell.changed();
    }
    item.busy = false;
    if (failed.length === 0) return;
    if (this.left) failed.forEach((s) => this.end(s, 'gone'));
    this.tell.failed(failed, failed[failed.length - 1].failure, !this.left);
    this.tell.changed();
  }

  private async sendOne(item: ItemShots, shot: Shot): Promise<void> {
    const unwanted = () => shot.askedBack || item.deleted;
    const itemId = item.itemId;
    // Retake deleted the item while this photo was on its way to it. The photo makes a new one.
    const homeless = () => itemId !== null && item.itemId === null;
    try {
      if (!itemId) {
        const sentBefore = shot.unsure !== null;
        const made = await this.io.makeItem(shot, item);
        shot.unsure = null;
        shot.onlyOnce = false;
        if (item.deleted && sentBefore) {
          // An earlier try may have made it, so other photos can be on it by now.
          this.end(shot, 'gone');
          this.forgetItem(item);
          return void (await this.undo(async () => made, true));
        }
        if (item.deleted || this.deletedIds.has(made.itemId)) {
          this.end(shot, 'gone');
          this.forgetItem(item);
          await this.io.deleteItem(made.itemId, made.photoUrl);
          return;
        }
        item.itemId = made.itemId;
        shot.url = made.photoUrl ?? null;
        shot.madeItem = true;
        this.end(shot, shot.url ? 'saved' : 'gone');
        this.tell.itemMade(item, shot);
      } else {
        shot.url ??= await this.io.upload(shot);
        const url = shot.url;
        const added = await inTurn(itemId, async () => {
          if (unwanted() || homeless()) return false;
          await this.io.addToItem(itemId, url, shot.unsure === 'added');
          return true;
        });
        if (added) shot.unsure = null;
        if (unwanted() && !added) return void (await this.leaveOut(item, shot));
        if (!added) return this.startOver(shot);
        this.end(shot, item.deleted ? 'gone' : 'saved');
        if (!item.deleted) this.tell.photoAdded(item, shot);
      }
      void this.cleanUp(); // there is a connection
    } catch (err: any) {
      const status: number | undefined = err?.response?.status;
      if (status === undefined || status >= 500) {
        if (!itemId) {
          shot.unsure = 'made';
          shot.onlyOnce = !!err.onlyOnce;
          shot.chosen = null; // the question is a new one
        } else if (shot.url) shot.unsure = 'added';
      }
      if (unwanted()) return void (await this.leaveOut(item, shot));
      if (status === 404 && item.goesWithRetake) item.itemId = null;
      if (homeless()) return this.startOver(shot);
      if (itemId ? status === 404 && shot.url : status === 410) {
        const count = item.shots.filter(isOpen).length;
        this.forgetItem(item);
        await this.leaveOut(item, shot);
        this.tell.itemWasDeleted(count);
        return;
      }
      this.fail(shot, this.io.explain(err), status === 403 && !!err.response.data?.upgradeRequired);
      this.tell.error(err, shot, item);
    }
  }

  private startOver(shot: Shot): void {
    shot.state = 'waiting';
    shot.url = null;
    shot.unsure = null; // the item it may have been on is gone
  }

  private fail(shot: Shot, reason: string, full: boolean): void {
    shot.state = 'failed';
    shot.failure = reason;
    shot.full = full;
    // The camera drops the preview it was taken with when it closes.
    if (shot.blob) shot.ownPreview ??= URL.createObjectURL(shot.blob);
    shot.decide();
  }

  private end(shot: Shot, state: 'saved' | 'gone'): void {
    shot.state = state;
    shot.blob = null;
    shot.failure = '';
    if (shot.ownPreview && !(state === 'saved' && shot.madeItem)) URL.revokeObjectURL(shot.ownPreview);
    shot.decide();
    if (state === 'gone') this.tell.photoGone(shot.key);
  }

  /* ---------- the lighting question ---------- */

  /** The photo to ask about: the one that was taken first. */
  question(): Shot | null {
    return this.all().find(([, s]) => s.state === 'held')?.[1] ?? null;
  }

  /**
   * The answer decides about this one photo. "retake" leaves it out and returns how many others the item keeps; "skip"
   * leaves out every photo of the item that is not saved yet. Null if it was answered already.
   */
  answer(key: string, answer: 'use' | 'retake' | 'skip'): number | null {
    const found = this.find(key);
    if (!found || found.shot.state !== 'held') return null;
    const { item, shot } = found;
    if (answer === 'use') shot.state = 'waiting';
    else if (answer === 'retake') void this.leaveOut(item, shot);
    else item.shots.filter((s) => isOpen(s) && s.state !== 'sending').forEach((s) => void this.leaveOut(item, s));
    this.tell.changed();
    void this.send(item);
    return item.shots.filter(isOpen).length;
  }

  /** Nobody can answer any more. No answer means: use the photo. */
  useAllHeld(): void {
    this.all().forEach(([, s]) => s.state === 'held' && this.answer(s.key, 'use'));
  }

  /* ---------- photos that failed ---------- */

  private again(item: ItemShots, shots: Shot[]): void {
    shots.forEach((s) => {
      s.state = 'waiting';
      s.failure = '';
      s.full = false;
    });
    if (shots.length > 0) void this.send(item);
  }

  /** Is it, or the photo it waits for, one that only the organizer can send again? */
  private stopped(item: ItemShots, shot: Shot): boolean {
    return shot.onlyOnce || (!item.itemId && !!item.shots.find(isOpen)?.onlyOnce);
  }

  /** Sends everything that failed and can work now. Returns how many that are. */
  retry(): number {
    void this.cleanUp();
    let count = 0;
    this.items.forEach((item) => {
      const shots = item.shots.filter((s) => s.state === 'failed' && !s.full && !this.stopped(item, s));
      count += shots.length;
      this.again(item, shots);
    });
    this.tell.changed();
    return count;
  }

  /** The photos that may be saved already, for the organizer to look for. `others` of the same item wait for the answer. */
  maybeSaved(): { id: string; previewUrl: string; others: number }[] {
    return this.all()
      .filter(([, s]) => s.state === 'failed' && s.onlyOnce)
      .map(([item, s]) => ({
        id: s.id,
        previewUrl: this.preview(s),
        others: item.shots.filter((o) => o !== s && o.state === 'failed' && this.stopped(item, o)).length,
      }));
  }

  /**
   * The organizer didn't find this photo in these items and wants it sent. `answerMaybeSaved` follows once the list has
   * been loaded again.
   */
  chooseToSend(id: string, items: string[]): void {
    const found = this.all().find(([, s]) => s.id === id && s.state === 'failed' && s.onlyOnce);
    if (found) found[1].chosen = new Set(items);
  }

  /** These are the items now. A photo may be in one the organizer had not seen when they chose, so they have to look again. */
  itemsLoaded(items: string[]): void {
    this.all().forEach(([, s]) => s.chosen && items.some((i) => !s.chosen!.has(i)) && (s.chosen = null));
  }

  /**
   * The organizer has looked for this one photo. Not saved: it goes again. Saved, or given up on: it is done with. The
   * photos that waited for it go too. Others that may be saved are questions of their own.
   */
  answerMaybeSaved(id: string, saved: boolean): void {
    const found = this.all().find(([, s]) => s.id === id && s.state === 'failed' && s.onlyOnce);
    if (!found) return;
    const [item, shot] = found;
    if (saved) void this.leaveOut(item, shot, true);
    else Object.assign(shot, { onlyOnce: false, unsure: null });
    this.again(item, item.shots.filter((s) => s.state === 'failed' && !s.full && !this.stopped(item, s)));
    this.tell.changed();
  }

  /** Has the photo that this "temp-" entry of the strip shows failed, and can "Try again" help it? */
  failed(id: string): { full: boolean; stopped: boolean } | null {
    const found = this.all().find(([item, s]) => (s.id === id || item.id === id) && isOpen(s));
    return found?.[1].state === 'failed' ? { full: found[1].full, stopped: this.stopped(...found) } : null;
  }

  /** What to ask before deleting an entry of the strip: an item with its photos, or one photo that is not saved yet. */
  deleteQuestion(id: string): string {
    const item = this.items.find((i) => i.id === id || i.itemId === id);
    const unsaved = id.startsWith('temp-');
    if (!item && unsaved) return 'Delete this photo? This cannot be undone.';
    // An unsaved item is shown as its first photo, so that one speaks for itself.
    const others = (item?.shots.filter(isOpen).length ?? 0) - (unsaved ? 1 : 0);
    const lost = others === 1 ? 'photo that is' : `${others} photos that are`;
    return `Delete this item${others > 0 ? ` and its ${lost} not uploaded yet` : ''}? This cannot be undone.`;
  }

  /** Photos that failed. `full` are the ones their item has no room for, `stopped` may be saved or wait for one that may be. */
  unsent(): { waiting: number; stopped: number; full: number; fullReason: string } {
    const failed = this.all().filter(([, s]) => s.state === 'failed');
    const full = failed.map(([, s]) => s).filter((s) => s.full);
    const stopped = failed.filter(([item, s]) => !s.full && this.stopped(item, s)).length;
    return { waiting: failed.length - full.length - stopped, stopped, full: full.length, fullReason: full[0]?.failure ?? '' };
  }

  /** The organizer gives up on the photos there is no room for. */
  removeFull(): void {
    this.all().forEach(([item, s]) => s.state === 'failed' && s.full && void this.leaveOut(item, s));
    this.tell.changed();
  }

  /** Call with the item's number of photos whenever it is known. Fewer than before means there is room again. */
  photosOnItem(itemId: string, count: number): void {
    const before = this.photoCounts.get(itemId);
    this.photoCounts.set(itemId, count);
    if (before !== undefined && count < before) this.madeRoom(itemId);
  }

  private madeRoom(itemId: string): void {
    const full = this.all().filter(([item, s]) => item.itemId === itemId && s.full);
    full.forEach(([, s]) => (s.full = false));
    if (full.length > 0) this.tell.changed();
  }

  /* ---------- taking back and deleting ---------- */

  /**
   * Takes one photo back, wherever it has got to. Null if there is nothing (left) to take back. Rejects if the server
   * refuses to remove a saved one.
   */
  async retake(key: string): Promise<Retaken | null> {
    const found = this.find(key);
    if (!found || found.shot.state === 'gone') return null;
    const { item, shot } = found;
    shot.askedBack = true;
    if (shot.state === 'sending') await shot.attempt;
    if (item.deleted) return null;
    if (shot.state === 'saved') {
      const { itemId } = item;
      const { url } = shot;
      const alone = () =>
        (item.goesWithRetake = shot.madeItem && !item.shots.some(isOpen) && !this.io.isAddingTo(item));
      const done = await this.io.takeBack(itemId!, url!, alone);
      if (done.do !== 'nothing') item.goesWithRetake = false; // nothing there: it may have gone with an earlier Retake
      this.end(shot, 'gone');
      if (done.do === 'deleteItem') {
        // A photo that was added meanwhile must not go with it.
        if (item.shots.some(isOpen)) item.itemId = null;
        this.itemsDeleted([itemId!]);
        void this.send(item);
      }
      if (done.do === 'removePhoto') this.madeRoom(itemId!);
      return { ...done, itemId: itemId!, url: url! };
    }
    await this.leaveOut(item, shot);
    this.tell.changed();
    void this.send(item); // the others may have been waiting for it
    return { do: 'stopped', later: this.cleanUps.length > 0 };
  }

  isAskedBack(key: string): boolean {
    return !!this.find(key)?.shot.askedBack;
  }

  /**
   * Drops a photo that is not known to be saved. If it may be, that is looked into now, and again later if there is no
   * connection. A server that doesn't know the photo by its id can't be asked, so the organizer has to look, unless they
   * have.
   */
  private async leaveOut(item: ItemShots, shot: Shot, looked = false): Promise<void> {
    const { unsure, url, onlyOnce } = shot;
    const itemId = item.itemId;
    if (isOpen(shot)) this.end(shot, 'gone');
    if (!unsure) return;
    shot.unsure = null;
    if (onlyOnce) return looked ? undefined : this.tell.leftBehind();
    if (unsure === 'made') await this.undo(() => this.io.findMade(shot), true);
    else await this.undo(async () => ({ itemId: itemId!, photoUrl: url }), false);
  }

  /** Takes a photo off the item it is on, if it is. `madeIt`: the photo made that item, which goes if it is all there is. */
  private async undo(find: () => ReturnType<CapturesIo['findMade']>, madeIt: boolean): Promise<void> {
    this.cleanUps.push({
      tries: 0,
      run: async () => {
        const at = await find();
        if (at?.photoUrl) await this.io.takeBack(at.itemId, at.photoUrl, () => madeIt);
      },
    });
    await this.cleanUp();
  }

  /** Finishes what could not be taken back before. */
  async cleanUp(): Promise<void> {
    const jobs = this.cleanUps;
    this.cleanUps = [];
    await Promise.all(
      jobs.map(async (job) => {
        try {
          await job.run();
        } catch {
          if (++job.tries < CLEAN_UP_TRIES) this.cleanUps.push(job);
          else this.tell.leftBehind();
        }
      })
    );
  }

  /** These items were deleted. Their photos go with them, also the ones that never got there. */
  itemsDeleted(ids: string[]): void {
    ids.forEach((id) => {
      this.deletedIds.add(id);
      this.items.filter((item) => item.id === id || item.itemId === id).forEach((item) => this.forgetItem(item));
    });
    this.tell.changed();
  }

  private forgetItem(item: ItemShots): void {
    item.deleted = true;
    item.shots.forEach((s) => {
      if (s.state === 'saved') this.tell.photoGone(s.key);
      else if (isOpen(s) && s.state !== 'sending') void this.leaveOut(item, s); // one being sent stops by itself
    });
  }

  /** Deletes what a "temp-" entry of the strip stands for: a new item with all its photos, or one photo. */
  deleteEntry(id: string): void {
    const item = this.items.find((i) => i.id === id);
    if (item) return this.itemsDeleted([id]);
    const found = this.all().find(([, s]) => s.id === id);
    if (found) void this.retake(found[1].key).catch(() => this.tell.leftBehind());
  }

  /* ---------- leaving ---------- */

  /** True while a photo has not reached its item yet. */
  busy(): boolean {
    return this.all().some(([, s]) => isOpen(s));
  }

  /** The page goes away. Uploads carry on, and everything that is still here gets one more try. */
  leave(): void {
    this.left = true;
    this.all().forEach(([, s]) => s.chosen && s.state === 'failed' && Object.assign(s, { onlyOnce: false, unsure: null }));
    const once = this.all().map(([, s]) => s).filter((s) => s.state === 'failed' && s.onlyOnce);
    if (once.length > 0) this.tell.failed(once, once[0].failure, false);
    once.forEach((s) => this.end(s, 'gone'));
    // The failed ones first: a photo that was asked about may be waiting for one of them.
    this.items.forEach((item) => this.again(item, item.shots.filter((s) => s.state === 'failed')));
    this.useAllHeld();
    void this.cleanUp();
  }

  comeBack(): void {
    this.left = false;
  }

  hasLeft(): boolean {
    return this.left;
  }

  /* ---------- what is on screen ---------- */

  /** The item an entry of the strip belongs to. */
  itemFor(id: string): ItemShots | undefined {
    return this.items.find((i) => !i.deleted && (i.id === id || i.itemId === id || i.shots.some((s) => s.id === id)));
  }

  preview(shot: Shot): string {
    return shot.ownPreview ?? shot.key;
  }

  /**
   * The strip: the items the page knows, then the photos that are not on theirs yet. An item that is not saved yet is
   * shown as its first photo.
   */
  strip<T extends StripEntry>(entries: T[]): (T | StripEntry)[] {
    const asEntry = (id: string, shot: Shot): StripEntry => ({
      id,
      thumbnailUrl: this.preview(shot),
      draftStatus: 'DRAFT',
      aiError: shot.failure || undefined,
    });
    const shown = new Set<Shot>();
    const items = entries.flatMap((entry): (T | StripEntry)[] => {
      if (!entry.id.startsWith('temp-')) return [entry];
      const first = this.itemFor(entry.id)?.shots.find(isOpen);
      if (!first) return [];
      shown.add(first);
      return [{ ...entry, ...asEntry(entry.id, first) }];
    });
    const rest = this.all().filter(([item, s]) => isOpen(s) && !item.deleted && !shown.has(s));
    return [...items, ...rest.map(([, s]) => asEntry(s.id, s))];
  }

  /* ---------- */

  /** Every photo with its item, in the order they were taken. */
  private all(): [ItemShots, Shot][] {
    return this.items
      .flatMap((item) => item.shots.map((s): [ItemShots, Shot] => [item, s]))
      .sort(([, a], [, b]) => order.get(a)! - order.get(b)!);
  }

  private find(key: string): { item: ItemShots; shot: Shot } | null {
    const found = this.all().find(([, s]) => s.key === key);
    return found ? { item: found[0], shot: found[1] } : null;
  }
}

const order = new WeakMap<Shot, number>();
let taken = 0;

function newShot(photo: CameraPhoto): Shot {
  let decide!: () => void;
  const decided = new Promise<void>((resolve) => (decide = resolve));
  const shot: Shot = {
    id: newId(),
    key: photo.previewUrl,
    blob: photo.blob,
    enhanced: false,
    state: 'preparing',
    tier: 1,
    url: null,
    madeItem: false,
    unsure: null,
    onlyOnce: false,
    chosen: null,
    askedBack: false,
    failure: '',
    full: false,
    ownPreview: null,
    attempt: Promise.resolve(),
    decided,
    decide,
  };
  order.set(shot, taken++);
  return shot;
}
