/** Photos that did not reach their item, with what can be done about them. In the camera they are in the strip with a ⚠. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { CameraCaptures } from '../lib/cameraCaptures';

/** Loads the list of items on the page again. Gives the ids in it, or null if it could not be loaded. */
type LoadItems = () => Promise<string[] | null>;

const Row: React.FC<{
  text: string;
  action?: string;
  onAction?: () => void;
  other?: string;
  onOther?: () => void;
  photo?: string;
}> = ({ text, action, onAction, other, onOther, photo }) => (
  <div className="flex flex-wrap items-center justify-between gap-3">
    <div className="flex items-center gap-3 min-w-0">
      {photo && (
        // eslint-disable-next-line @next/next/no-img-element -- a blob URL, which next/image can't load
        <img src={photo} alt="The photo this is about" className="w-16 h-16 shrink-0 rounded object-cover" />
      )}
      <span>{text}</span>
    </div>
    <div className="flex flex-wrap gap-3">
      {other && (
        <button
          type="button"
          onClick={onOther}
          className="min-h-[44px] px-4 rounded-lg border border-red-300 dark:border-red-800 font-medium hover:bg-red-100 dark:hover:bg-red-950 transition-colors"
        >
          {other}
        </button>
      )}
      {action && (
        <button
          type="button"
          onClick={onAction}
          className="min-h-[44px] px-4 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-medium transition-colors"
        >
          {action}
        </button>
      )}
    </div>
  </div>
);

/**
 * Photos whose answer got lost, so they may be saved already. Only the organizer can tell, by looking in the list. It is
 * loaded again before they are asked, and once more before a photo goes: the server may have saved it in between.
 */
const MaybeSaved: React.FC<{ captures: CameraCaptures; loadItems: LoadItems }> = ({ captures, loadItems }) => {
  const photos = captures.maybeSaved();
  /** The items the organizer sees. undefined: being loaded. null: could not be loaded. */
  const [listed, setListed] = useState<string[] | null>();
  const [newItems, setNewItems] = useState(false);
  const latest = useRef(loadItems);
  latest.current = loadItems;

  const load = useCallback(async () => {
    setListed(undefined);
    const ids = await latest.current().catch(() => null);
    if (ids) captures.itemsLoaded(ids);
    setListed(ids);
    return ids;
  }, [captures]);
  const asked = photos.map((p) => p.id).join();
  useEffect(() => {
    setNewItems(false);
    void load();
  }, [asked, load]);

  const send = async (id: string) => {
    captures.chooseToSend(id, listed ?? []);
    const before = new Set(listed);
    const now = await load();
    if (!now) return;
    if (now.some((i) => !before.has(i))) setNewItems(true);
    else captures.answerMaybeSaved(id, false);
  };

  const many = photos.length > 1;
  if (listed === undefined) {
    return <Row text={`${many ? `${photos.length} photos` : '1 photo'} may be saved already. Loading your items to look for ${many ? 'them' : 'it'}.`} />;
  }
  if (listed === null) {
    return (
      <Row
        text={`${many ? `${photos.length} photos` : '1 photo'} may be saved already, but your items could not be loaded. Check your connection.`}
        action="Load my items"
        onAction={() => void load()}
      />
    );
  }
  return (
    <>
      {photos.map(({ id, previewUrl, others }) => (
        <Row
          key={id}
          photo={previewUrl}
          text={`${
            newItems
              ? 'Items were added since you looked. Is this photo in your items now?'
              : 'No answer came back for this photo, so it may be saved already. Look for it in your items first.'
          }${others > 0 ? ` ${others === 1 ? '1 more photo of its item waits' : `${others} more photos of its item wait`} for this.` : ''}`}
          action="Not there, send it"
          onAction={() => void send(id)}
          other="Saved already"
          onOther={() => captures.answerMaybeSaved(id, true)}
        />
      ))}
    </>
  );
};

interface UnsentPhotosProps {
  captures: CameraCaptures;
  /** Needed where photos make new items. Only those can be saved without an answer coming back. */
  loadItems?: LoadItems;
  className?: string;
}

const UnsentPhotos: React.FC<UnsentPhotosProps> = ({ captures, loadItems = async () => [], className = '' }) => {
  const { waiting, stopped, full, fullReason } = captures.unsent();
  if (waiting + stopped + full === 0) return null;
  return (
    <div
      role="status"
      className={`${className} space-y-3 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-4 text-sm text-red-700 dark:text-red-400`}
    >
      {waiting > 0 && (
        <Row
          text={`${waiting === 1 ? '1 photo is' : `${waiting} photos are`} not uploaded yet. Keep this page open until ${
            waiting === 1 ? 'it is' : 'they are'
          } sent.`}
          action="Try again"
          onAction={() => captures.retry()}
        />
      )}
      {stopped > 0 && <MaybeSaved captures={captures} loadItems={loadItems} />}
      {full > 0 && (
        <Row
          text={`${full === 1 ? '1 photo was' : `${full} photos were`} not added. ${fullReason} Take another photo off the item to make room, or remove ${
            full === 1 ? 'this one' : 'these'
          }.`}
          action={full === 1 ? 'Remove it' : 'Remove them'}
          onAction={() => captures.removeFull()}
        />
      )}
    </div>
  );
};

export default UnsentPhotos;
