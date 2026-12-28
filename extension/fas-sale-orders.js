/* fas-sale-orders.js (extension 1.0.117): what a marketplace's own "sold orders" page says an item sold for.
 * Read-only: it reads the rows on the page. Vinted's page gets its rows from Vinted's own order list, which also has the time of each
 * sale, the canceled orders and what was in a bundle, so that list is asked the way the page asks it. When it does not answer, the rows
 * on the page are read, after pressing the Completed / In progress filter (without it Vinted shows an empty list).
 * An order that did not end as a sale comes with how it ended (`undone`): CANCELED when it was never shipped, RETURNED when the buyer
 * got a refund after that, nothing when the page does not say. For a return, also what the buyer wrote about the item.
 * Buyer names, handles and addresses are never read into a result.
 * Injected by background.js (fasSaleOrdersRead) into a tab it opened. Page shapes seen live 2026-12-28.
 *   read(platform, document, { look? }) -> { ok, orders: [{ orderId, title, price, soldOn?, remoteListingId?, canceled?, undone?: { state?, on?, note? }, items? }], why? }
 *   lookUp(orders) -> the same Vinted orders with the id of the listing each was for
 */
(function (root) {
  'use strict';
  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  var MAX_ORDERS = 300;

  function clean(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  // "$1,234.50" and nothing else. null for any other text or currency.
  function money(s) {
    var m = /^\$\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?$/.exec(clean(s));
    var n = m ? Number(m[1].replace(/,/g, '') + (m[2] || '')) : NaN;
    return isFinite(n) && n > 0 ? n : null;
  }
  // "Dec 01, 2026" -> "2026-12-01"
  function day(s) {
    var m = /^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})$/.exec(clean(s)), mo = m && MONTHS[m[1].toLowerCase()];
    return mo ? m[3] + '-' + ('0' + mo).slice(-2) + '-' + ('0' + m[2]).slice(-2) : undefined;
  }
  function hrefId(a, re) { var m = re.exec((a && a.getAttribute('href')) || ''); return m ? m[1] : ''; }
  function lines(el) { return String((el && el.innerText) || '').split('\n').map(clean).filter(Boolean); }
  function all(doc, sel) { return Array.prototype.slice.call(doc.querySelectorAll(sel)); }

  // Marks an order whose status says that it did not end as a sale. `beforeShipping`: this marketplace cancels only until an order ships.
  function ended(order, status, beforeShipping) {
    var back = /refund|return/i.test(status), off = /cancel/i.test(status);
    if (!back && !off) return order;
    order.canceled = true;
    if (back) order.undone = { state: 'RETURNED' };
    else if (beforeShipping) order.undone = { state: 'CANCELED' };
    return order;
  }

  // "Aug 24 at 7:49 AM": the page leaves the year out, so it is the last such day.
  function dayNoYear(s, now) {
    var m = /^([A-Za-z]{3})[a-z]* (\d{1,2})(?:,| at )/.exec(clean(s)), mo = m && MONTHS[m[1].toLowerCase()];
    if (!mo) return undefined;
    var md = ('0' + mo).slice(-2) + '-' + ('0' + m[2]).slice(-2), y = now.getFullYear();
    return (new Date(y + '-' + md + 'T00:00:00') > now ? y - 1 : y) + '-' + md;
  }

  // One entry per order. An order that names more than one item has one price for all of them, so it is left out.
  function finish(rows) {
    var seen = {}, out = [];
    rows.forEach(function (r) {
      if (!r || !r.orderId || !r.title || r.price == null || seen[r.orderId]) return;
      seen[r.orderId] = true;
      out.push(r);
    });
    return out.slice(0, MAX_ORDERS);
  }

  var READERS = {
    // Seller hub table: | Order | Item(s) | Order Date | Price | Earnings | Status | ... The column places come from the header.
    POSHMARK: function (doc) {
      return all(doc, 'table').reduce(function (acc, t) {
        var head = all(t, 'th').map(function (h) { return clean(h.textContent).toLowerCase(); });
        var iDate = head.indexOf('order date'), iPrice = head.indexOf('price'), iStatus = head.indexOf('status');
        if (iPrice < 0 || iDate < 0) return acc;
        return acc.concat(all(t, 'tbody tr').map(function (tr) {
          var tds = all(tr, 'td'), links = all(tr, 'a[href*="/order/sales/"]').filter(function (a) { return clean(a.textContent); });
          var id = hrefId(links[0], /\/order\/sales\/([0-9a-f]{12,40})/i);
          if (!id || tds.length !== head.length) return null;
          var count = clean((tds[iDate - 1] || {}).textContent);
          if (/^\d+$/.test(count) && count !== '1') return null; // a bundle
          var order = { orderId: id, title: clean(links[0].textContent), price: money(tds[iPrice].textContent), soldOn: day(tds[iDate].textContent) };
          return ended(order, iStatus < 0 ? '' : tds[iStatus].textContent, true);
        }));
      }, []);
    },
    // Sold listings: the row's price is what it sold for. The row's date is its last change, not the sale, so it is not used.
    // The page has a wide and a narrow layout; a background tab can get either. Only a sold listing has an order to view.
    MERCARI: function (doc) {
      return all(doc, '[data-testid="ListingRow"]').map(function (row) {
        var id = hrefId(row.querySelector('a[href*="/transaction/order_status/"]'), /\/order_status\/(m\d+)/);
        var link = all(row, 'a[href*="/item/"]').filter(function (a) { return clean(a.textContent); })[0], l = lines(row);
        if (!id || !link || l.some(function (x) { return x !== clean(link.textContent) && /cancel|refund|return/i.test(x); })) return null;
        var cell = row.querySelector('[data-testid="ItemPrice"]'), prices = l.filter(function (x) { return money(x) !== null; });
        return { orderId: id, remoteListingId: id, title: clean(link.textContent), price: cell ? money(cell.textContent) : prices.length === 1 ? money(prices[0]) : null };
      });
    },
    // "Title" / "Total: $16.00" / "Delivered ...". Total is the item's own price: shipping and tax the buyer paid are not in it.
    // An order's own page also has the day its label was made; the list has no days at all.
    FACEBOOK: function (doc, now) {
      var own = [], page = lines(doc.body), at = page.findIndex(function (x) { return /^Order #\d{8,25}\b/.test(x); });
      if (at >= 0) {
        var made = page.indexOf('Shipping label created', at), one = page[at + 3] === '· Quantity: 1' || page[at + 3] === 'Quantity: 1';
        var on = made > 0 ? dayNoYear(page[made + 1], now || new Date()) : undefined;
        if (one && on) own.push({ orderId: /\d+/.exec(page[at])[0], title: page[at + 1], price: money(page[at + 2]), soldOn: on });
      }
      return own.concat(all(doc, 'a[href*="/marketplace/you/shipping_orders/"]').map(function (a) {
        var id = hrefId(a, /\/shipping_orders\/(\d{8,25})/), l = lines(a);
        var i = l.findIndex(function (x) { return /^Total: ?\$/.test(x); });
        if (!id || i < 1) return null;
        var status = l.slice(i + 1).filter(function (x) { return !/^Ship by/i.test(x); }).join(' ');
        return ended({ orderId: id, title: l[i - 1], price: money(l[i].replace(/^Total: ?/, '')) }, status, false);
      }));
    },
    VINTED: function (doc) {
      return all(doc, '[data-testid="my-orders-item"]').map(function (a) {
        var id = hrefId(a, /\/inbox\/([0-9a-z-]{6,60})/i);
        var title = clean((a.querySelector('[data-testid="my-orders-item--title"]') || {}).textContent);
        var body = lines(a.querySelector('[data-testid="my-orders-item--content"]'));
        if (!id || /^bundle \d+ items?$/i.test(title) || /cancel|refund|return/i.test(body.slice(1).join(' '))) return null;
        return { orderId: id, title: title, price: money(body[0]) };
      });
    }
  };
  var PAGES = {
    POSHMARK: ['https://poshmark.com/order/sales'],
    MERCARI: ['https://www.mercari.com/mypage/listings/complete/', 'https://www.mercari.com/mypage/listings/in_progress/'],
    FACEBOOK: ['https://www.facebook.com/marketplace/you/shipping_orders?order_state=ALL_ORDERS'],
    VINTED: ['https://www.vinted.com/my_orders?order_type=sold']
  };
  var EMPTY = { MERCARI: /no (sold|complete|in progress)/i, POSHMARK: /no sales|haven't made/i, FACEBOOK: /no orders/i, VINTED: /no orders yet/i };

  // Vinted's order list: what its My orders page loads. Every order with its exact time, canceled ones too.
  var VT_LIST = 'https://api.www.vinted.com/escrow-orders/api/v2/current-user/escrow-orders?type=sold&per_page=20';
  var VT_PAGES = 15, VT_PAUSE_MS = 700;
  function getJson(url) {
    return root.fetch(url, { credentials: 'include', headers: { accept: 'application/json' } }).then(function (r) { if (!r.ok) throw new Error('http_' + r.status); return r.json(); });
  }
  function usd(m) { var n = m && m.currency_code === 'USD' ? Number(m.amount) : NaN; return isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null; }
  async function vintedItems(txId) {
    var j = await getJson('/api/v2/transactions/' + encodeURIComponent(txId)), t = j.transaction || j;
    return ((t.order && t.order.items) || []).map(function (i) { return { title: clean(i.title), price: usd(i.price), remoteListingId: String(i.id) }; });
  }
  // Vinted calls both a sale the buyer took back before shipping and one it refunded weeks later "Canceled". The order itself tells them
  // apart: a returned one had a complaint, one that never left still has its first shipping label (500: label sent to the seller).
  async function vintedEnd(txId) {
    var j = await getJson('/api/v2/transactions/' + encodeURIComponent(txId)), t = j.transaction || j, out = { on: t.status_updated_at };
    var ship = t.shipment && t.shipment.status;
    if (t.suspending_complaint_id) {
      out.state = 'RETURNED';
      await sleep(VT_PAUSE_MS);
      var c = await getJson('/api/v2/complaints/' + encodeURIComponent(t.suspending_complaint_id)).catch(function () { return {}; });
      var note = clean((c.complaint || c).message).slice(0, 300);
      if (note) out.note = note;
    } else if (ship === 500 || !t.shipment) out.state = 'CANCELED';
    return out;
  }
  async function vintedList() {
    var out = [], tx = {};
    for (var s = 0; s < 3; s++) {
      var status = ['completed', 'in_progress', 'canceled'][s];
      for (var p = 1; p <= VT_PAGES; p++) {
        var j = await getJson(VT_LIST + '&status=' + status + '&page=' + p), rows = j.my_orders || [];
        for (var i = 0; i < rows.length; i++) {
          var o = rows[i], id = String(o.conversation_id || ''), title = clean(o.title);
          if (!id || !title) continue;
          var order = { orderId: id, title: title, price: usd(o.price), soldOn: o.date };
          if (status === 'canceled') {
            order.canceled = true;
            await sleep(VT_PAUSE_MS);
            order.undone = await vintedEnd(o.transaction_id).catch(function () { return undefined; });
            if (!order.undone) delete order.undone;
          }
          tx[id] = o.transaction_id;
          if (/^bundle \d+ items?$/i.test(title)) {
            await sleep(VT_PAUSE_MS);
            order.items = await vintedItems(o.transaction_id).catch(function () { return []; });
            if (order.items.length < 2 || order.items.some(function (x) { return !x.title || x.price === null; })) continue;
          }
          out.push(order);
        }
        if (!rows.length || p >= ((j.pagination && j.pagination.total_pages) || 1)) break;
        await sleep(VT_PAUSE_MS);
      }
    }
    root.__FAS_VINTED_TX__ = tx;
    return finish(out);
  }
  // Which listing these orders were for, when their title is no item's title any more. An order for one item only.
  async function lookUp(orders) {
    var tx = root.__FAS_VINTED_TX__ || {}, out = [];
    for (var i = 0; i < orders.length && i < 20; i++) {
      if (!tx[orders[i].orderId]) continue;
      var items = await vintedItems(tx[orders[i].orderId]).catch(function () { return []; });
      if (items.length === 1) out.push(Object.assign({}, orders[i], { remoteListingId: items[0].remoteListingId }));
      await sleep(VT_PAUSE_MS);
    }
    return out;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  // Waits for the rows to stop growing. Scrolls, because these lists load more as they go.
  async function settle(platform, doc, limitMs) {
    var got = [], still = 0, t0 = Date.now();
    while (Date.now() - t0 < limitMs && still < 4) {
      var next = finish(READERS[platform](doc));
      still = next.length && next.length === got.length ? still + 1 : 0;
      got = next;
      try { doc.scrollingElement.scrollTop = doc.scrollingElement.scrollHeight; } catch (e) { /* nothing to scroll */ }
      await sleep(900);
    }
    return got;
  }
  // opts.look: take the rows that are on the page now. No scrolling, nothing pressed: the page is the person's own open tab.
  async function read(platform, doc, opts) {
    doc = doc || root.document;
    var limit = (opts && opts.limitMs) || 20000;
    if (!READERS[platform]) return { ok: false, why: 'unknown_platform', orders: [] };
    var orders = [];
    if (opts && opts.look) return { ok: true, orders: finish(READERS[platform](doc)) };
    if (platform === 'VINTED') {
      var listed = await vintedList().catch(function () { return []; });
      if (listed.length) return { ok: true, orders: listed };
      for (var i = 0; i < 2; i++) {
        var sel = '[data-testid="my-orders-filter-' + (i ? 'in_progress' : 'completed') + '"]';
        for (var w = 0; w < 20 && !doc.querySelector(sel); w++) await sleep(500);
        var btn = doc.querySelector(sel);
        if (!btn) return { ok: false, why: 'filter_not_found', orders: orders };
        btn.click();
        await sleep(2500);
        orders = finish(orders.concat(await settle('VINTED', doc, i ? 6000 : limit)));
      }
    } else orders = await settle(platform, doc, limit);
    if (orders.length) return { ok: true, orders: orders };
    return EMPTY[platform] && EMPTY[platform].test((doc.body && doc.body.innerText) || '') ? { ok: true, orders: [] } : { ok: false, why: 'no_rows', orders: [] };
  }

  var api = { READERS: READERS, PAGES: PAGES, finish: finish, money: money, day: day, dayNoYear: dayNoYear, read: read, lookUp: lookUp };
  root.FAS_SALE_ORDERS = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);
