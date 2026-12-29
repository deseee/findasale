/** Photos that did not reach their item, with what can be done about them. In the camera they are in the strip with a ⚠. */
import React from 'react';
import type { CameraCaptures } from '../lib/cameraCaptures';

const Row: React.FC<{ text: string; action: string; onAction: () => void; other?: string; onOther?: () => void }> = ({
  text,
  action,
  onAction,
  other,
  onOther,
}) => (
  <div className="flex flex-wrap items-center justify-between gap-3">
    <span>{text}</span>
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
      <button
        type="button"
        onClick={onAction}
        className="min-h-[44px] px-4 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-medium transition-colors"
      >
        {action}
      </button>
    </div>
  </div>
);

const UnsentPhotos: React.FC<{ captures: CameraCaptures; className?: string }> = ({ captures, className = '' }) => {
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
      {stopped > 0 && (
        <Row
          text={`${stopped === 1 ? '1 photo' : `${stopped} photos`} stopped because an answer got lost. ${
            stopped === 1 ? 'It' : 'Some of them'
          } may be saved already. Look in your items first.`}
          action={stopped === 1 ? 'Not there, send it' : 'Not there, send them'}
          onAction={() => captures.sendStopped()}
          other="Saved already"
          onOther={() => captures.removeStopped()}
        />
      )}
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
