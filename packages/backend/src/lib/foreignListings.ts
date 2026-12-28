/**
 * Listings taken off the site for being outside the US and Canada.
 *
 * scripts/cleanup-non-us-ca-sales.py cancels such a Sale and writes this marker, followed by the old values, into
 * cancellationReason. Its undo restores cancellationReason, so everything below undoes itself with it.
 */
export const NON_US_CA_MARKER = 'NON_US_CA_CLEANUP|';

const cancelledAsForeign = { cancellationReason: { startsWith: NON_US_CA_MARKER } };

/**
 * An imported business nobody has claimed, whose only listings were taken off as being abroad. It has no country of its
 * own on file and its region code collides with ours (Aragon = "AR"), so directories, search and outreach all have to ask.
 */
export const foreignOnlyOrganizerWhere = {
  isUnmanagedListing: true,
  AND: [{ sales: { some: cancelledAsForeign } }, { sales: { none: { deletedAt: null } } }],
};
