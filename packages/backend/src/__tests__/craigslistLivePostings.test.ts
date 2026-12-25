import { planRevivals, foldPostingTitle, PostingItem, SEEN_LIVE_MARKER } from '../services/craigslistLivePostings';
import { postingTitleOf, extractRemoteId } from '../services/marketplaceListingRef';

const row = (action: string, day: number, remoteListingId: string | null = null, lastErrorMessage: string | null = null) => ({
  action, status: action === 'POST' ? 'POSTED' : 'REMOVED', remoteListingId, lastErrorMessage, createdAt: new Date(Date.UTC(2026, 9, day)),
});
const item = (over: Partial<PostingItem> = {}): PostingItem => ({
  id: 'a', title: 'Mouse Trap Board Game, Vintage', status: 'SOLD', stockTotal: 1, stockSold: 0,
  rows: [row('POST', 1), row('REMOVE', 2)], ...over,
});
const seen = (postingId = '7000000001', title = 'Mouse Trap Board Game, Vintage - $16') => ({ postingId, title, href: '' });

describe('planRevivals', () => {
  it('puts a still-live posting of a removed sold item back, matched by title without the price', () => {
    expect(planRevivals([seen()], [item()]).revive).toEqual([{ itemId: 'a', postingId: '7000000001', href: '' }]);
  });
  it('does not trust a saved posting id when the title disagrees', () => {
    const chandelier = item({ rows: [row('POST', 1, '7000000001'), row('REMOVE', 2)] });
    expect(planRevivals([seen('7000000001', 'Brass Chandelier')], [chandelier])).toEqual({ revive: [], stockLeft: [], unmatched: ['7000000001'] });
  });
  it('uses the saved id to choose between items with the same title', () => {
    const b = item({ id: 'b', rows: [row('POST', 1, '7000000001'), row('REMOVE', 2)] });
    expect(planRevivals([seen()], [item(), b]).revive.map((r) => r.itemId)).toEqual(['b']);
  });
  it('matches a posting by the title saved with it, and keeps that record', () => {
    const ref = '7000000001#title=' + encodeURIComponent('T-Shirt, Rebecca Stone Hand');
    const tee = item({ rows: [row('POST', 1, ref), row('REMOVE', 2)] });
    expect(postingTitleOf(ref)).toBe('T-Shirt, Rebecca Stone Hand');
    expect(extractRemoteId('CRAIGSLIST', ref)).toBe('7000000001');
    expect(planRevivals([seen('7000000001', 'T-Shirt, Rebecca Stone Hand - $95')], [tee]).revive)
      .toEqual([{ itemId: 'a', postingId: '7000000001', href: '', storedRef: ref }]);
  });
  it('matches a title Craigslist cut at 80 characters', () => {
    const title = 'The Smoker You Drink, The Player You Get, Vinyl LP, Joe Walsh, ABC/Dunhill Records, 1973';
    expect(planRevivals([seen('7000000001', title.slice(0, 80))], [item({ title })]).revive).toHaveLength(1);
  });
  it('matches a title Craigslist cut at 70 characters', () => {
    const title = 'Titleist Pro 98 Plus Golf Hat, Signed by Chi Chi Rodriguez and Billy Casper';
    expect(planRevivals([seen('7000000001', title.slice(0, 70))], [item({ title })]).revive).toHaveLength(1);
  });
  it('does nothing when two items could own the posting', () => {
    expect(planRevivals([seen()], [item(), item({ id: 'b', status: 'AVAILABLE' })]).revive).toEqual([]);
  });
  it('leaves already-live and never-posted items alone', () => {
    expect(planRevivals([seen()], [item({ rows: [row('POST', 3)] })]).revive).toEqual([]);
    expect(planRevivals([seen()], [item({ rows: [] })]).revive).toEqual([]);
  });
  it('never queues a sold item that still has units', () => {
    expect(planRevivals([seen()], [item({ stockTotal: 6 })])).toEqual({ revive: [], stockLeft: ['a'], unmatched: [] });
  });
  it('stops after two revivals of the same posting', () => {
    const rows = [row('POST', 1), row('REMOVE', 2), row('POST', 3, '7000000001', SEEN_LIVE_MARKER), row('REMOVE', 4),
      row('POST', 5, '7000000001', SEEN_LIVE_MARKER), row('REMOVE', 6)];
    expect(planRevivals([seen()], [item({ rows })]).revive).toEqual([]);
  });
  it('reports a posting no item can be named for', () => {
    expect(planRevivals([seen('7000000009', 'Old retitled name')], [item()]).unmatched).toEqual(['7000000009']);
  });
  it('folds curly quotes, dashes and the price suffix', () => {
    expect(foldPostingTitle('Kid\u2019s  Toy \u2013 Red - $1,200.50')).toBe("kid's toy - red");
  });
});
