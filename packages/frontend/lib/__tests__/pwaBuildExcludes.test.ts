import { test } from 'node:test';
import assert from 'node:assert/strict';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const excludes: RegExp[] = require('../../pwaBuildExcludes');

const excluded = (name: string) => excludes.some((re) => re.test(name));

test('files the live site answers 404 for are left out of the service worker install', () => {
  for (const name of [
    'build-manifest.json',
    'react-loadable-manifest.json',
    'dynamic-css-manifest.json',
    'server/dynamic-css-manifest.js',
    'server/middleware-build-manifest.js',
    'server/middleware-react-loadable-manifest.js',
    'server/next-font-manifest.js',
    'server/next-font-manifest.json',
  ]) {
    assert.ok(excluded(name), name);
  }
});

test('files the site serves are still saved', () => {
  for (const name of ['static/css/abc123.css', 'static/chunks/main-abc.js', 'static/buildid/_buildManifest.js']) {
    assert.ok(!excluded(name), name);
  }
});
