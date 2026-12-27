/**
 * True when a sign-up did not come from a web browser. Such an account is still created, but held for review.
 *
 * Every current browser adds Sec-Fetch-Site and Sec-Fetch-Mode to a request itself, and page code can't remove them
 * (MDN: Chrome 76, Edge 79, Firefox 90, Safari 16.4, Samsung Internet 12, Android WebView 76, iOS WebView 16.4).
 * A request naming a browser newer than that, with neither header, was not sent by that browser. Anything older or
 * unfamiliar is let through: this must never hold a real person because their phone is old.
 *
 * packages/frontend/lib/signupClient.ts and packages/backend/src/lib/signupClient.ts must stay identical (a backend
 * test compares them).
 */
type HeaderReader = (name: string) => string | null | undefined;

const COMMAND_LINE_CLIENT =
  /^(curl|wget|httpie|python|aiohttp|httpx|go-http-client|okhttp|java|libwww-perl|ruby|php|guzzlehttp|node|node-fetch|undici|axios|got|postmanruntime|insomnia|powershell)\b/i;

export function isScriptedClient(header: HeaderReader): boolean {
  const ua = (header('user-agent') || '').trim();
  if (!ua) return true;
  if (COMMAND_LINE_CLIENT.test(ua)) return true;
  if (/^Mozilla\/[\d.]+$/.test(ua)) return true; // every browser says more than this
  if (header('sec-fetch-site') || header('sec-fetch-mode')) return false;

  // Chrome, Edge, Opera, Samsung Internet and Android in-app browsers all carry a Chrome/ version.
  const chrome = ua.match(/\bChrome\/(\d+)/);
  if (chrome) return Number(chrome[1]) >= 90;
  // Browsers on an iPhone or iPad follow the version of iOS, whatever name they use, so only Safari's own is judged.
  if (/\b(CriOS|FxiOS|EdgiOS|OPiOS)\//.test(ua)) return false;
  const firefox = ua.match(/\bFirefox\/(\d+)/);
  if (firefox) return Number(firefox[1]) >= 100;
  const safari = ua.match(/\bVersion\/(\d+)[\d.]* (?:Mobile\/\S+ )?Safari\//);
  if (safari) return Number(safari[1]) >= 17;
  return false;
}
