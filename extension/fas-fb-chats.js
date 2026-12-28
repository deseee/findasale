/* fas-fb-chats.js (extension 1.0.116): Facebook deals agreed in a chat. Facebook keeps no order for them, but once a listing is marked
 * sold its chat with the buyer offers "Rate buyer" (or shows the rating); every other chat about it only offers "See details". Seen live
 * 2026-12-28 in eleven chats. This looks at chats that are already open on Marketplace pages. It opens, presses and writes nothing.
 * Sent to FindA.Sale: the listing's title, the day of the last real message, a mark made from the chat's name (a hash, not the name) and
 * an amount only when the whole chat is loaded and names one single amount without shipping. Never the buyer or what was written.
 */
(function (root) {
  'use strict';
  var LOG = '[role="log"][aria-label^="Messages in conversation titled "]';
  var MONTHS = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
  var DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  var KEY = 'fasChatSales', EVERY_MS = 5000, KEEP = 300;

  function clean(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function iso(d) { return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  // "August 24, 2026, 9:42 AM", "Saturday 9:42 AM", "Yesterday at 9:42 AM", "9:42 AM" -> "2026-08-24". '' for anything else.
  function dayOf(text, now) {
    var t = clean(text).toLowerCase(), m = /^([a-z]+) (\d{1,2})(?:, (\d{4}))?,? /.exec(t + ' ');
    if (m && MONTHS[m[1]] !== undefined) {
      var d = new Date(m[3] ? Number(m[3]) : now.getFullYear(), MONTHS[m[1]], Number(m[2]));
      if (!m[3] && d > now) d.setFullYear(d.getFullYear() - 1);
      return iso(d);
    }
    var back = /^(?:today|\d{1,2}:\d{2})/.test(t) ? 0 : /^yesterday/.test(t) ? 1 : -1, w = DAYS.indexOf((/^[a-z]+/.exec(t) || [''])[0]);
    if (back < 0 && w >= 0) back = ((now.getDay() - w + 7) % 7) || 7;
    return back < 0 ? '' : iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
  }
  function hash(s) { for (var h = 5381, i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return 'h' + ('000000' + h.toString(36)).slice(-7); }
  function amounts(text) {
    var out = [], re = /\$ ?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?(?!\.?\d)|\b(\d{1,5})(\.\d{2})? ?(?:dollars|bucks)\b/gi, m;
    while ((m = re.exec(text))) out.push(Number((m[1] || m[3]).replace(/,/g, '') + (m[2] || m[4] || '')));
    return out.filter(function (n) { return n > 0; });
  }
  // The chat window around the messages: the nearest parent that also shows the listing line ("SOLD - Title" or "$450 - Title").
  function windowOf(log) {
    for (var p = log.parentElement, n = 0; p && n < 12; p = p.parentElement, n++) {
      var head = p.textContent.replace(log.textContent, '');
      if (/(?:SOLD|\$[\d,.]+) - /.test(head)) return { el: p, head: head };
    }
    return null;
  }
  function readChat(log, now) {
    var name = clean(log.getAttribute('aria-label')).replace(/^Messages in conversation titled /, ''), cut = name.indexOf(' \u00b7 ');
    var win = cut > 0 ? windowOf(log) : null;
    if (!win || !/SOLD - /.test(win.head)) return null;
    var rate = Array.prototype.some.call(win.el.querySelectorAll('[role="button"], a'), function (b) { return /^Rate buyer$/i.test(clean(b.textContent)); });
    if (!rate && !/left you a rating|your rating was submitted/i.test(log.textContent)) return null;
    var last = '', seen = {}, shipped = false;
    Array.prototype.forEach.call(log.querySelectorAll('[aria-label^="Enter, Message sent "]'), function (row) {
      var m = /^Enter, Message sent (.+?) by [^:]+: ([\s\S]*)$/.exec(row.getAttribute('aria-label') || '');
      if (!m || !/[a-z0-9]/i.test(m[2]) || /^One (?:rich content|image|video|sticker|audio|file)\b/i.test(m[2])) return;
      var d = dayOf(m[1], now);
      if (d > last) last = d;
      if (/ship|deliver|postage|usps|tracking/i.test(m[2])) shipped = true;
      amounts(m[2]).forEach(function (n) { seen[n] = true; });
    });
    if (!last) return null;   // its messages are not loaded yet
    var chat = { chatId: hash(name), title: name.slice(cut + 3).trim(), lastDay: last }, said = Object.keys(seen);
    if (said.length === 1 && !shipped && /started this chat/i.test(log.textContent)) chat.price = Number(said[0]);
    return chat;
  }
  function readChats(doc, now) {
    return Array.prototype.map.call(doc.querySelectorAll(LOG), function (log) { return readChat(log, now || new Date()); }).filter(Boolean);
  }

  var api = { readChats: readChats, dayOf: dayOf, amounts: amounts, hash: hash };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }

  var busy = false;
  async function look() {
    if (busy || root.document.hidden) return;
    busy = true;
    try {
      var chats = readChats(root.document);
      if (chats.length) {
        var sent = (await chrome.storage.local.get([KEY]))[KEY] || {};
        var mark = function (c) { return c.lastDay + '|' + (c.price || ''); };
        var fresh = chats.filter(function (c) { return sent[c.chatId] !== mark(c); }).slice(0, 30);
        if (fresh.length) {
          var r = await chrome.runtime.sendMessage({ type: 'fasChatSales', chats: fresh });
          if (r && r.ok) {
            fresh.forEach(function (c) { delete sent[c.chatId]; sent[c.chatId] = mark(c); });
            var keys = Object.keys(sent);
            keys.slice(0, Math.max(0, keys.length - KEEP)).forEach(function (k) { delete sent[k]; });
            await chrome.storage.local.set({ [KEY]: sent });
          }
        }
      }
    } catch (e) { if (!chrome.runtime || !chrome.runtime.id) clearInterval(timer); /* the extension was updated: this page's copy is done */ }
    busy = false;
  }
  var timer = setInterval(look, EVERY_MS);
})(typeof self !== 'undefined' ? self : globalThis);
