/**
 * Build files the service worker must never try to save on install.
 *
 * next-pwa lists every file under .next/, including server-side manifests that are never served.
 * Workbox rejects the whole install if even one listed file returns 404, so the old service worker
 * stays in charge and keeps serving an old home page whose stylesheet a later deploy has deleted.
 * Names are relative to .next/ (the live URL is /_next/<name>).
 */
module.exports = [
  /dynamic-css-manifest\.(json|js)$/,
  /^build-manifest\.json$/,
  /^react-loadable-manifest\.json$/,
  /^server\//,
];
