// Is this item already live on Facebook under an older or reworded title? Pure helpers (no chrome, no DOM), used by the
// background worker against the titles last read from the organizer's selling page. Exact-title handling stays strict:
// a live card that is another item's exact title belongs to that item and never counts as a near match.
(function (root) {
  const STOP = { the: 1, a: 1, an: 1, and: 1, or: 1, of: 1, with: 1, for: 1, in: 1, on: 1, by: 1, to: 1 };
  const norm = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  function tokens(s) {
    const out = new Set();
    (norm(s).match(/[a-z0-9]+/g) || []).forEach((w) => { if (!STOP[w] && (w.length > 1 || /\d/.test(w))) out.add(w); });
    return out;
  }
  // Numbers by value (60v and 60 are the same number), so "1972 dollar" never matches "1976 dollar".
  function numbers(set) {
    const out = new Set();
    set.forEach((w) => (w.match(/\d+/g) || []).forEach((n) => out.add(n)));
    return out;
  }
  const only = (a, b) => Array.from(a).some((x) => !b.has(x));
  function weights(titles) {
    const df = new Map();
    titles.forEach((t) => tokens(t).forEach((w) => df.set(w, (df.get(w) || 0) + 1)));
    // Smoothed so a short inventory weighs words about evenly, and a word seen nowhere counts like a word seen once.
    return (w) => Math.log((titles.length + 10) / (Math.max(df.get(w) || 0, 1) + 1));
  }
  // Rare words count for more than "vinyl" or "vintage". Needs 3 shared words, most of the shorter title, and no clash of numbers.
  function similar(a, b, weight) {
    const A = tokens(a), B = tokens(b);
    const shared = Array.from(A).filter((w) => B.has(w));
    if (shared.length < 3) return false;
    const na = numbers(A), nb = numbers(B);
    if (only(na, nb) && only(nb, na)) return false;
    const sum = (list) => list.reduce((s, w) => s + weight(w), 0);
    const common = sum(shared);
    return common / Math.min(sum(Array.from(A)), sum(Array.from(B))) >= 0.75 &&
      common / sum(Array.from(new Set([...A, ...B]))) >= 0.45;
  }
  // cards: one array of text lines per live card. items: the organizer's items ({id,title,marketplaceListedFacebook}).
  // Returns the live title that looks like this item, or null.
  function liveListingFor(item, items, cards) {
    if (!item || !norm(item.title) || !Array.isArray(cards) || !cards.length) return null;
    const list = Array.isArray(items) ? items.filter((x) => x && x.title) : [];
    const want = norm(item.title);
    const others = new Map();
    list.forEach((x) => {
      if (x.id === item.id) return;
      const t = norm(x.title);
      others.set(t, (others.get(t) || false) || x.marketplaceListedFacebook === true);
    });
    const weight = weights(list.map((x) => x.title));
    let near = null;
    for (const card of cards) {
      const lines = (Array.isArray(card) ? card : [card]).filter((l) => norm(l));
      const same = lines.find((l) => norm(l) === want);
      if (same) { if (others.get(want) === true) continue; return same; }
      if (lines.some((l) => others.has(norm(l)))) continue;
      if (!near) near = lines.find((l) => similar(l, item.title, weight)) || null;
    }
    return near;
  }
  const api = { liveListingFor: liveListingFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FAS_FB_LIVE = api;
})(typeof self !== 'undefined' ? self : this);
