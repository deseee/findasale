/** What an appraisal card says about its estimates. The number can be missing from an answer; then it says nothing false. */
export function estimateCountText(count: unknown): string {
  if (typeof count !== 'number' || !Number.isFinite(count)) return 'Estimate count unavailable';
  if (count <= 0) return 'No estimates yet';
  return `${count} estimate${count === 1 ? '' : 's'}`;
}
