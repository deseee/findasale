/**
 * signupClient: which sign-ups are held for review. The important half is the first: no real browser may ever be held.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isScriptedClient } from '../signupClient';

const scripted = (ua: string, extra: Record<string, string> = {}) => {
  const h = new Headers({ ...(ua ? { 'user-agent': ua } : {}), ...extra });
  return isScriptedClient((n) => h.get(n));
};
const FETCH = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' };
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)';
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko)';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';

const CURRENT: Record<string, string> = {
  'Chrome on Windows': `${WIN} Chrome/159.0.0.0 Safari/537.36`,
  'Edge': `${WIN} Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0`,
  'Opera': `${WIN} Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0`,
  'Chrome on Android': `${ANDROID} Chrome/159.0.0.0 Mobile Safari/537.36`,
  'Samsung Internet': `${ANDROID} SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36`,
  'Android in-app browser': `Mozilla/5.0 (Linux; Android 16; SM-S931U; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/159.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/540.0.0.0;]`,
  'Firefox on Windows': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:148.0) Gecko/20100101 Firefox/148.0',
  'Firefox on Android': 'Mozilla/5.0 (Android 15; Mobile; rv:148.0) Gecko/148.0 Firefox/148.0',
  'Safari on iPhone': `${IPHONE} Version/27.2 Mobile/15E148 Safari/604.1`,
  'Safari on Mac': `${MAC} Version/26.3 Safari/605.1.15`,
  'Chrome on iPhone': `${IPHONE} CriOS/159.0.0.0 Mobile/15E148 Safari/604.1`,
  'iPhone in-app browser': `${IPHONE} Mobile/22H20 [FBAN/FBIOS;FBAV/540.0.0.0;]`,
};
// Browsers from before the headers existed, and names we can't judge.
const OLD_OR_UNKNOWN: Record<string, string> = {
  'Safari 15 on iPhone': 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1',
  'Safari 16.3 on Mac': `${MAC} Version/16.3 Safari/605.1.15`,
  'Chrome on an iPhone with iOS 15': 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.0.0 Mobile/15E148 Safari/604.1',
  'in-app browser with iOS 15': 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0.0',
  'Firefox 78': 'Mozilla/5.0 (X11; Linux x86_64; rv:78.0) Gecko/20100101 Firefox/78.0',
  'Chrome 70': `${WIN} Chrome/70.0.0.0 Safari/537.36`,
  'an unfamiliar browser': 'Mozilla/5.0 (SMART-TV; Linux) SomeBrowser/1.0',
};

test('no current browser is held', () => {
  for (const [name, ua] of Object.entries(CURRENT)) assert.equal(scripted(ua, FETCH), false, name);
});

test('one of the two headers is enough, in case something on the way drops the other', () => {
  for (const [k, v] of Object.entries(FETCH)) assert.equal(scripted(CURRENT['Chrome on Windows'], { [k]: v }), false, k);
});

test('no old or unfamiliar browser is held, though it sends neither header', () => {
  for (const [name, ua] of Object.entries(OLD_OR_UNKNOWN)) assert.equal(scripted(ua), false, name);
});

test('command-line tools, scripts and requests with no name are held', () => {
  for (const ua of ['', 'curl/8.0.0', 'Wget/1.24', 'python-requests/2.32.0', 'python-httpx/0.27', 'Go-http-client/2.0', 'node', 'axios/1.7.0', 'okhttp/4.12.0', 'Mozilla/5.0']) {
    assert.equal(scripted(ua), true, ua || '(none)');
  }
});

test('a request naming a current browser that sent neither header is held', () => {
  for (const name of ['Chrome on Windows', 'Edge', 'Samsung Internet', 'Firefox on Windows', 'Safari on iPhone', 'Safari on Mac']) {
    assert.equal(scripted(CURRENT[name]), true, name);
  }
});
