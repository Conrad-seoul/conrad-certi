/* 상품 가격표 — the products the "새 증서 발행" form offers, each with its tax-inclusive selling
   price. Picking one fills in 종류 + 금액 + 서비스 포함내역.

   An admin keeps the list on screen (가져오기/내보내기 → 상품 가격표). It is stored with the other
   settings — the shared `meta` table, key 'productCatalog' — so every PC uses the same one, and
   a full data reset leaves it alone. Until someone saves a list, the built-in one below applies.

   The list in use here follows the database: it changes only once a save has been stored.
   Changing a price never touches certificates that were already issued. */
window.CertApp = window.CertApp || {};
CertApp.catalog = (function () {
  var KEY = 'productCatalog';

  // Built-in list — from "상품권 Voucher Market list_as of Jan 2026". Room Only / B&B are the
  // 2-guest price. SPA products and the 50,000 gift voucher are discontinued and not on it.
  var BUILT_IN = [
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Deluxe Room)', amount: 715000 },
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Premium Cityview Room)', amount: 742500 },
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Premium Riverview Room)', amount: 770000 },
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Queen Corner Premium Room)', amount: 797500 },
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Executive Room)', amount: 918500 },
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Executive Riverview Room)', amount: 973500 },
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Deluxe King Corner Suite)', amount: 1149500 },
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Premium King Corner Suite)', amount: 1204500 },
    { group: 'Room Only (2인)', category: 'SC_FB_ROOMS', detail: 'Room Only (Executive King Corner Suite)', amount: 1303500 },
    { group: 'Bed & Breakfast (2인)', category: 'SC_FB_ROOMS', detail: 'Bed & Breakfast (Deluxe Room)', amount: 792000 },
    { group: 'Bed & Breakfast (2인)', category: 'SC_FB_ROOMS', detail: 'Bed & Breakfast (Premium Riverview Room)', amount: 847000 },
    { group: 'F&B (Zest)', category: 'SC_FB_ROOMS', detail: 'Zest - 1 pax', amount: 195000 },
    { group: 'F&B (Zest)', category: 'SC_FB_ROOMS', detail: 'Zest - 2 pax', amount: 390000 },
    { group: 'Pulse 8', category: 'SC_PULSE8', detail: 'Pulse 8 1Day Pass', amount: 55000 },
    { group: 'Gift Certificate', category: 'GC_100000', detail: 'Cash Voucher', amount: 100000 }
  ];

  // Kinds that can no longer be issued anew. Their old certificates stay viewable, filterable and
  // editable everywhere; they just cannot be created, so they cannot be on the price list either.
  var DISCONTINUED = { SC_SPA: true, GC_50000: true };
  // A gift certificate is worth its face value: that is not a price to set.
  var FACE_VALUE = { GC_50000: 50000, GC_100000: 100000 };
  var MAX_AMOUNT = 100000000;

  var stored = null;   // the saved list, or null while the built-in one applies
  var change = null;   // { updatedBy, updatedAt } of the saved list

  function t(key, params) { return CertApp.i18n.t(key, params); }
  function copy(p) { return { group: p.group, category: p.category, detail: p.detail, amount: p.amount }; }
  function money(n) { return Number(n).toLocaleString('ko-KR'); }

  function items() { return (stored || BUILT_IN).map(copy); }
  function forCategory(category) { return items().filter(function (p) { return p.category === category; }); }
  // The one product of a kind that has exactly one (the Pulse 8 day pass, the 100,000 cash
  // voucher): picking that kind fills in amount and detail with no further step. A kind with
  // several products returns null — the cashier picks which.
  function singleFor(category) {
    var mine = forCategory(category);
    return mine.length === 1 ? mine[0] : null;
  }
  function sellableCategories() {
    return Object.keys(CertApp.CATEGORY).filter(function (c) { return !DISCONTINUED[c]; });
  }
  function faceValue(category) { return FACE_VALUE[category] || null; }
  function lastChange() { return change ? { updatedBy: change.updatedBy, updatedAt: change.updatedAt } : null; }

  // validate(list) -> the list tidied up (text trimmed, amounts as whole numbers). Throws an
  // Error that says which line is wrong and why.
  function validate(list) {
    if (!Array.isArray(list) || list.length === 0) throw new Error(t('pl.err.empty'));
    var sellable = sellableCategories();
    var seen = {};
    return list.map(function (p, i) {
      var line = i + 1;
      var group = String((p && p.group) == null ? '' : p.group).trim();
      var detail = String((p && p.detail) == null ? '' : p.detail).trim();
      var category = p && p.category;
      if (sellable.indexOf(category) === -1) throw new Error(t('pl.err.category', { line: line }));
      if (!detail) throw new Error(t('pl.err.detail', { line: line }));
      if (!group) throw new Error(t('pl.err.group', { line: line }));
      var raw = p.amount;
      var amount = typeof raw === 'number' ? raw : (/^\s*\d[\d,]*\s*$/.test(String(raw)) ? Number(String(raw).replace(/[,\s]/g, '')) : NaN);
      if (!(amount > 0) || amount !== Math.floor(amount) || amount > MAX_AMOUNT) throw new Error(t('pl.err.amount', { line: line, detail: detail }));
      if (FACE_VALUE[category] && amount !== FACE_VALUE[category]) {
        throw new Error(t('pl.err.faceValue', { line: line, amount: money(FACE_VALUE[category]) }));
      }
      var id = category + '\n' + detail;
      if (seen[id]) throw new Error(t('pl.err.duplicate', { line: line, detail: detail }));
      seen[id] = true;
      return { group: group, category: category, detail: detail, amount: amount };
    });
  }

  // What changed between two lists, in words — the note of the audit log entry.
  function describe(before, after) {
    function index(list) { var m = {}; list.forEach(function (p) { m[p.category + '\n' + p.detail] = p; }); return m; }
    var was = index(before), now = index(after);
    var parts = [];
    after.forEach(function (p) {
      var old = was[p.category + '\n' + p.detail];
      if (!old) parts.push(t('pl.change.added', { detail: p.detail, amount: money(p.amount) }));
      else if (old.amount !== p.amount) parts.push(t('pl.change.price', { detail: p.detail, from: money(old.amount), to: money(p.amount) }));
    });
    before.forEach(function (p) {
      if (!now[p.category + '\n' + p.detail]) parts.push(t('pl.change.removed', { detail: p.detail }));
    });
    return parts.length ? parts.join(' · ') : t('pl.change.layout');
  }

  function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  // The audit log keeps who changed the price list and what. The list is already stored when this
  // runs; if the entry cannot be written, the caller is told so.
  function logChange(before, after) {
    return CertApp.db.put('auditLog', {
      certificateId: null, certificateNo: null, ts: CertApp.nowIso(),
      action: CertApp.AUDIT_ACTION.PRICE_LIST, actor: CertApp.operator.get() || null,
      note: describe(before, after), batchId: null, before: null, after: null
    }).catch(function (err) {
      throw new Error(t('pl.logFailed', { msg: (err && err.message) || '' }));
    });
  }

  // load() -> Promise. Reads the saved list. Never rejects: the page has to open even when the
  // settings cannot be read, and then goes on with the list it has. A saved list that is not
  // valid is ignored in favour of the built-in one.
  function load() {
    return CertApp.db.get('meta', KEY).then(function (row) {
      if (!row) { stored = null; change = null; return; }
      try {
        stored = validate(row.items);
        change = { updatedBy: row.updatedBy || null, updatedAt: row.updatedAt || null };
      } catch (err) {
        console.warn('[CertApp] the saved price list is not valid; using the built-in one', err);
        stored = null; change = null;
      }
    }).catch(function (err) { console.warn('[CertApp] could not read the price list', err); });
  }

  // save(list) -> Promise<{ changed }>. Throws (nothing written) when the list is not valid.
  function save(list) {
    var next = validate(list);
    var before = items();
    if (same(before, next)) return Promise.resolve({ changed: false });
    var row = { key: KEY, items: next, updatedBy: CertApp.operator.get() || null, updatedAt: CertApp.nowIso() };
    return CertApp.db.put('meta', row).then(function () {
      stored = next;
      change = { updatedBy: row.updatedBy, updatedAt: row.updatedAt };
      return logChange(before, next);
    }).then(function () { return { changed: true }; });
  }

  // reset() -> Promise<{ changed }>. Drops the saved list: the built-in one applies again.
  function reset() {
    if (!stored) return Promise.resolve({ changed: false });
    var before = items();
    return CertApp.db.remove('meta', KEY).then(function () {
      stored = null; change = null;
      return logChange(before, items());
    }).then(function () { return { changed: true }; });
  }

  return {
    items: items, forCategory: forCategory, singleFor: singleFor,
    sellableCategories: sellableCategories, faceValue: faceValue, lastChange: lastChange,
    validate: validate, load: load, save: save, reset: reset
  };
})();
