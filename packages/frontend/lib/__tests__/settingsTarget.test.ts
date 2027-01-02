/** Where /settings and the /settings/<section> links in emails lead. Run: npm test (node:test through tsx) */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { settingsTarget } from '../settingsTarget';

test('the notifications link opens the notification settings of either role', () => {
  assert.equal(settingsTarget(['USER', 'ORGANIZER'], 'notifications'), '/organizer/settings?tab=notifications');
  assert.equal(settingsTarget(['USER'], ['notifications']), '/shopper/settings#notifications');
});

test('anything else opens the settings page itself', () => {
  assert.equal(settingsTarget(['ORGANIZER'], undefined), '/organizer/settings');
  assert.equal(settingsTarget(['ORGANIZER'], 'interests'), '/organizer/settings');
  assert.equal(settingsTarget(undefined, '//evil.example'), '/shopper/settings');
});

test('the redirect keeps the section, and both settings pages know it', () => {
  const read = (file: string) => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
  assert.match(read('next.config.js'), /source: '\/settings\/:section', destination: '\/settings\?section=:section'/);
  assert.match(read('pages/organizer/settings.tsx'), /validTabs = \[[^\]]*'notifications'/);
  assert.match(read('pages/shopper/settings.tsx'), /id="notifications"/);
});
