// Loaded into the test backend only: what it sends to Square goes to qa/standin.cjs on this machine instead. The outside is
// unreachable for this group anyway (qa/isolate.sh).
const real = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const u = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
  return /^connect\.squareup(sandbox)?\.com$/.test(u.hostname) ? real(`http://localhost:4020/square${u.pathname}${u.search}`, init) : real(url, init);
};
