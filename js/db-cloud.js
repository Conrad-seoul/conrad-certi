/* Supabase-backed persistence — a drop-in replacement for CertApp.db (IndexedDB) with the exact
   same interface (open/getAll/getAllBy/getAllFrom/put/putMany/get/remove/removeMany/clear/clearAll), so every other
   module keeps working unchanged. Each app "store" maps to one Postgres table of { key, data },
   where `data` is the record exactly as the app uses it. Plus subscribe() for realtime: when any
   PC changes data, the others update their in-memory cache and re-render.
   Active only when cloud is configured (see config.js); otherwise db.js (local) stays in use. */
window.CertApp = window.CertApp || {};
CertApp.dbCloud = (function () {
  var STORE = {
    certificates:       { table: 'certificates',         key: 'id' },
    miscRevenueEntries: { table: 'misc_revenue_entries', key: 'id' },
    auditLog:           { table: 'audit_log',            key: 'id' },
    importBatches:      { table: 'import_batches',        key: 'id' },
    meta:               { table: 'meta',                  key: 'key' }
  };
  var PAGE = 1000;      // Supabase caps a select at 1000 rows/request — page through
  var PARALLEL = 8;     // pages of one table read side by side (measured: 19 pages in ~1.8 s vs 8.5 s one by one)
  var CHUNK = 500;      // rows per bulk upsert/delete request
  // Shared client (see config.js) so the login session applies to every DB call.
  function client() { return CertApp.supabaseClient(); }
  function chk(res) { if (res && res.error) throw new Error(res.error.message || 'Supabase error'); return res; }
  function keyCol(store) { return STORE[store].key === 'key' ? 'key' : 'id'; }
  function keyOf(store, record) {
    var kf = STORE[store].key;
    if (!record[kf]) record[kf] = CertApp.uuid(); // auditLog had autoIncrement locally
    return record[kf];
  }
  function toRow(store, record) { var row = {}; row[keyCol(store)] = keyOf(store, record); row.data = record; return row; }

  function open() { client(); return Promise.resolve(); }

  // One page of a table, always in key order. Without an ORDER BY the database may hand rows back
  // in a different order on every request, so two pages could repeat one row and skip another.
  // withCount also asks how many rows the table holds (reported as rows.total).
  function readPage(store, from, filter, withCount) {
    var q = client().from(STORE[store].table).select('data', withCount ? { count: 'exact' } : undefined);
    if (filter) q = filter.from ? q.gte('data->>' + filter.field, filter.value) : q.eq('data->>' + filter.field, filter.value);
    return q.order(keyCol(store)).range(from, from + PAGE - 1).then(function (res) {
      chk(res);
      var rows = (res.data || []).map(function (r) { return r.data; });
      rows.total = res.count || 0;
      return rows;
    });
  }

  // Pages from `from` onward, one after another, until a short page marks the end.
  function readOnward(store, from, filter, pages) {
    return readPage(store, from, filter).then(function (rows) {
      pages.push(rows);
      return rows.length === PAGE ? readOnward(store, from + PAGE, filter, pages) : pages;
    });
  }

  // Pages -> one list. A row that moved from one page to the next because another PC saved in
  // between is kept once.
  function flatten(store, pages) {
    var kf = STORE[store].key, seen = {}, out = [];
    pages.forEach(function (rows) {
      rows.forEach(function (rec) {
        var k = rec && rec[kf];
        if (k !== undefined && k !== null) { if (seen[k]) return; seen[k] = true; }
        out.push(rec);
      });
    });
    return out;
  }

  // Whole table: the first page also reports how many rows there are, and the remaining pages
  // are then read side by side (PARALLEL at a time) instead of one after another. A small table
  // is still a single request.
  function getAll(store) {
    return readPage(store, 0, null, true).then(function (first) {
      var pageCount = Math.max(1, Math.ceil(first.total / PAGE));
      var pages = new Array(pageCount), next = 1;
      pages[0] = first;
      function worker() {
        if (next >= pageCount) return Promise.resolve();
        var i = next++;
        return readPage(store, i * PAGE).then(function (rows) { pages[i] = rows; return worker(); });
      }
      var workers = [];
      for (var w = 0; w < Math.min(PARALLEL, pageCount - 1); w++) workers.push(worker());
      return Promise.all(workers).then(function () {
        // Rows added since the count was taken sit past the last page that was planned.
        return pages[pageCount - 1].length === PAGE ? readOnward(store, pageCount * PAGE, null, pages) : pages;
      });
    }).then(function (pages) { return flatten(store, pages); });
  }

  // Only the records whose `field` equals `value`, picked out by the server — so the Certificate
  // Detail panel loads one certificate's history rather than downloading the whole audit log.
  function getAllBy(store, field, value) {
    return readOnward(store, 0, { field: field, value: value }, []).then(function (pages) { return flatten(store, pages); });
  }

  // Only the records whose `field` is `minValue` or later (text order — used with ISO timestamps),
  // again picked out by the server: the Audit Log screen opens with the recent entries instead of
  // downloading the whole log every time.
  function getAllFrom(store, field, minValue) {
    return readOnward(store, 0, { field: field, value: minValue, from: true }, []).then(function (pages) { return flatten(store, pages); });
  }

  function get(store, key) {
    return client().from(STORE[store].table).select('data').eq(keyCol(store), key).maybeSingle()
      .then(function (res) { chk(res); return res.data ? res.data.data : undefined; });
  }

  function put(store, record) {
    return client().from(STORE[store].table).upsert(toRow(store, record)).then(chk).then(function () { return record; });
  }

  function putMany(store, records) {
    if (!records || !records.length) return Promise.resolve();
    var rows = records.map(function (r) { return toRow(store, r); });
    var chain = Promise.resolve();
    for (var i = 0; i < rows.length; i += CHUNK) {
      (function (batch) { chain = chain.then(function () { return client().from(STORE[store].table).upsert(batch).then(chk); }); })(rows.slice(i, i + CHUNK));
    }
    return chain;
  }

  function remove(store, key) {
    return client().from(STORE[store].table).delete().eq(keyCol(store), key).then(chk);
  }

  function removeMany(store, keys) {
    if (!keys || !keys.length) return Promise.resolve();
    var col = keyCol(store), chain = Promise.resolve();
    for (var i = 0; i < keys.length; i += CHUNK) {
      (function (batch) { chain = chain.then(function () { return client().from(STORE[store].table).delete().in(col, batch).then(chk); }); })(keys.slice(i, i + CHUNK));
    }
    return chain;
  }

  function clear(store) {
    // delete every row (an always-true filter — no key ever equals this sentinel)
    return client().from(STORE[store].table).delete().neq(keyCol(store), '__never_matches__').then(chk);
  }
  function clearAll() { return Promise.all(Object.keys(STORE).map(clear)); }

  // Realtime: mirror remote row changes into the in-memory cache, then call onChanged() (which the
  // caller debounces into a re-render). Only the two cached stores are subscribed; auditLog and
  // importBatches are re-fetched whenever their views open.
  function subscribe(onChanged) {
    function upsertInto(arr, rec) {
      var i = arr.findIndex(function (x) { return x.id === rec.id; });
      if (i === -1) arr.push(rec); else arr[i] = rec;
    }
    function removeFrom(arr, id) {
      var i = arr.findIndex(function (x) { return x.id === id; });
      if (i !== -1) arr.splice(i, 1);
    }
    function handler(cacheKey) {
      return function (payload) {
        // Looked up on every event. Deleting, undoing or importing replaces the cache array with
        // a new one, so a reference taken once at subscribe time would go on feeding the old,
        // discarded array — and this PC would stop seeing what the others save.
        var cacheArr = CertApp.cache[cacheKey];
        if (payload.eventType === 'DELETE') { if (payload.old) removeFrom(cacheArr, payload.old.id); }
        else if (payload.new && payload.new.data) upsertInto(cacheArr, payload.new.data);
        onChanged();
      };
    }
    client().channel('cert-ledger')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'certificates' }, handler('certificates'))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'misc_revenue_entries' }, handler('miscRevenue'))
      .subscribe();
  }

  return {
    open: open, getAll: getAll, getAllBy: getAllBy, getAllFrom: getAllFrom, put: put, putMany: putMany, get: get,
    remove: remove, removeMany: removeMany, clear: clear, clearAll: clearAll, subscribe: subscribe
  };
})();

// Install as the active persistence layer when cloud is configured (this file loads after db.js,
// so it overrides the IndexedDB CertApp.db).
if (CertApp.cloudEnabled && CertApp.cloudEnabled()) {
  CertApp.db = CertApp.dbCloud;
}
