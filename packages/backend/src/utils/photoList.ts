/**
 * photoUrls on Item and Sale is a nullable column: a row made without it holds NULL, which Prisma reads back as [].
 * In the database NULL is neither empty nor equal to [], and NOT { has: url } skips it, so a filter that means "no photos"
 * or "not this photo" has to name it.
 */
export const PHOTO_LIST_IS_NULL = { photoUrls: { equals: null } };

/** For an OR: the row has no photos. */
export const NO_PHOTOS = [{ photoUrls: { isEmpty: true } }, PHOTO_LIST_IS_NULL];
