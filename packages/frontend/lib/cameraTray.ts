/**
 * Regular camera mode: photos of one item wait in the tray until Save.
 *
 * The counts are worked out from the tray itself. They used to be a number of their own that was reset whenever any
 * item in the strip changed, so another item finishing its tags hid Save while photos were still waiting.
 */
export interface CameraTray {
  /** Photos the item will have once the tray is saved. */
  total: number;
  /** Save stays on screen for as long as a photo is waiting. */
  canSave: boolean;
  full: boolean;
}

/** `alreadyOnItem` is the photo count of the item being added to, 0 for a new item. */
export function cameraTray(waiting: number, alreadyOnItem: number, max: number): CameraTray {
  const total = alreadyOnItem + waiting;
  return { total, canSave: waiting > 0, full: total >= max };
}
