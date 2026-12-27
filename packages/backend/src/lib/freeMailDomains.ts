/**
 * freeMailDomains.ts: mail providers where anyone can have an address. An address at one of these says nothing about
 * which business a person belongs to, so it never counts as a business-domain match.
 */
const FREE_MAIL_DOMAINS = new Set([
  // Google, Yahoo, Microsoft, Apple, AOL
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'rocketmail.com', 'myyahoo.com',
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'passport.com',
  'icloud.com', 'me.com', 'mac.com', 'privaterelay.appleid.com', 'aol.com', 'aim.com', 'verizon.net',
  // Internet and phone companies
  'att.net', 'sbcglobal.net', 'bellsouth.net', 'ameritech.net', 'pacbell.net', 'swbell.net', 'prodigy.net', 'snet.net',
  'flash.net', 'nvbell.net', 'comcast.net', 'xfinity.com', 'charter.net', 'spectrum.net', 'twc.com', 'rr.com',
  'roadrunner.com', 'brighthouse.com', 'cox.net', 'optonline.net', 'optimum.net', 'suddenlink.net', 'frontier.com',
  'frontiernet.net', 'centurylink.net', 'centurytel.net', 'embarqmail.com', 'q.com', 'qwest.net', 'windstream.net',
  'earthlink.net', 'mindspring.com', 'netzero.net', 'netzero.com', 'juno.com', 'wowway.com', 'mediacombb.net',
  'cableone.net', 'sparklight.net', 'tds.net', 'hughes.net', 'rcn.com', 'gci.net', 'verizon.com',
  'rogers.com', 'bell.net', 'sympatico.ca', 'shaw.ca', 'telus.net', 'videotron.ca', 'btinternet.com', 'sky.com',
  // Independent and privacy providers
  'proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me', 'mail.com', 'email.com', 'usa.com', 'zoho.com', 'zohomail.com',
  'fastmail.com', 'fastmail.fm', 'hey.com', 'tutanota.com', 'tutamail.com', 'tuta.io', 'tuta.com', 'keemail.me',
  'hushmail.com', 'inbox.com', 'lycos.com', 'excite.com', 'gmx.com', 'gmx.net', 'web.de', 't-online.de', 'mailfence.com',
  'runbox.com', 'posteo.de', 'duck.com', 'mozmail.com', 'simplelogin.com', 'anonaddy.me', 'addy.io',
  // International portals
  'yandex.com', 'yandex.ru', 'ya.ru', 'mail.ru', 'bk.ru', 'inbox.ru', 'list.ru', 'rambler.ru', 'qq.com', 'foxmail.com',
  '163.com', '126.com', 'sina.com', 'naver.com', 'daum.net', 'hanmail.net', 'rediffmail.com', 'libero.it', 'orange.fr',
  'free.fr', 'laposte.net', 'wanadoo.fr', 'seznam.cz', 'uol.com.br', 'bol.com.br', 'terra.com.br',
]);

/** Country versions of the big providers: yahoo.co.uk, hotmail.fr, live.ca, gmx.at, yandex.kz ... */
const FREE_MAIL_FAMILIES = /^(yahoo|hotmail|outlook|live|msn|gmx|yandex|aol)\.[a-z]{2,3}(\.[a-z]{2})?$/;

export function isFreeMailDomain(domain: string | null | undefined): boolean {
  if (!domain) return false;
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  if (FREE_MAIL_FAMILIES.test(d)) return true;
  // The domain and each parent, so mail.comcast.net is caught by comcast.net.
  const labels = d.split('.');
  return labels.some((_, i) => FREE_MAIL_DOMAINS.has(labels.slice(i).join('.')));
}
