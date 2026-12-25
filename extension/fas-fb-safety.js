/* FindA.Sale -- on every Facebook page the extension works on: a restriction, warning or rejection notice, or a
 * login / checkpoint page, pauses Facebook. Only Facebook's own notices are read (dialogs, alerts, headings, and the page
 * body on the listing pages); chat messages and the message box are never read.
 */
(function () {
  if (window.__FAS_FB_SAFETY__) return;
  if (!/(^|\.)facebook\.com$/.test((window.location && window.location.hostname) || '')) return;

  // Specific wording addressed to the account holder, so a listing title or a buyer's words do not match.
  const PHRASES = [
    "you can't use marketplace",
    "you can't buy or sell on facebook",
    "marketplace isn't available to you",
    'marketplace is not available to you',
    "you're restricted from buying and selling",
    'your account has been restricted',
    'your account is restricted',
    'your account has been disabled',
    'your account has been suspended',
    'we suspended your account',
    'we suspect automated behavior',
    'unusual activity on your account',
    "you're temporarily blocked",
    "you've been temporarily blocked",
    'we limit how often you can post',
    'your listing was rejected',
    'your listing has been rejected',
    "your listing wasn't approved",
    'we removed your listing',
    'your listing goes against our',
    'your listing may go against our',
    'goes against our commerce policies',
    'violates our commerce policies'
  ];
  const NOTICE_SEL = '[role="dialog"], [role="alertdialog"], [role="alert"], h1, h2';
  const CHAT_SEL = '[aria-label^="Enter, Message sent"], [data-lexical-editor="true"]';

  function fold(t) {
    return String(t || '').slice(0, 30000).replace(/[\u2018\u2019\u02bc]/g, "'").replace(/\s+/g, ' ').toLowerCase();
  }
  function hit(text) {
    const t = fold(text);
    return PHRASES.find((p) => t.indexOf(p) !== -1) || null;
  }
  function detect() {
    const path = window.location.pathname || '';
    if (/^\/(checkpoint|disabled|accountquality)(\/|$)/i.test(path)) return 'checkpoint';
    if (/^\/login/i.test(path)) return 'login_wall';
    if (document.querySelector('input[name="pass"][type="password"], form[action*="/login"] input[type="password"]')) return 'login_wall';
    for (const el of Array.from(document.querySelectorAll(NOTICE_SEL) || [])) {
      if (el.querySelector && el.querySelector(CHAT_SEL)) continue; // a chat window
      const p = hit(el.innerText || el.textContent);
      if (p) return 'facebook_notice: ' + p;
    }
    if (/^\/marketplace\/(create|you\/selling|selling)/.test(path)) {
      const p = hit(document.body && document.body.innerText);
      if (p) return 'facebook_notice: ' + p;
    }
    return null;
  }

  let reported = false;
  let timer = null;
  function check() {
    timer = null;
    if (reported) return null;
    let reason = null;
    try { reason = detect(); } catch (e) { reason = null; }
    if (!reason) return null;
    reported = true;
    try { chrome.runtime.sendMessage({ type: 'facebookAccountUnavailable', reason: reason }); } catch (e) { reported = false; }
    return reason;
  }
  window.__FAS_FB_SAFETY__ = { detect: detect, check: check, hit: hit };
  try {
    new MutationObserver(() => { if (!timer) timer = setTimeout(check, 1000); })
      .observe(document.documentElement, { childList: true, subtree: true });
    check();
  } catch (e) { /* no DOM (tests) */ }
})();
