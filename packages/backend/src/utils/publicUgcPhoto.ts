import { publicMemberLabel } from './publicDisplayName';

/** What the include below asks for: the author's name plus the preference that decides whether it may be shown. */
export const UGC_AUTHOR_SELECT = { name: true, notificationPrefs: true } as const;

type UgcPhotoRow = {
  userId?: string | null;
  reviewedBy?: string | null;
  scoutReveals?: string[] | null;
  user?: { name?: string | null; notificationPrefs?: unknown } | null;
};

/**
 * A shopper photo or haul post as shown to the public: the author by the shared public-name rule, no account ids
 * (author, reviewer or members who unlocked a reveal), and isMine so the author's own page can offer its controls.
 */
export function toPublicUgcPhoto<T extends UgcPhotoRow>(photo: T, viewerId?: string | null) {
  const { userId, reviewedBy, scoutReveals, user, ...rest } = photo;
  return {
    ...rest,
    isMine: Boolean(viewerId && userId === viewerId),
    user: { name: publicMemberLabel(user?.name, user?.notificationPrefs) },
  };
}
