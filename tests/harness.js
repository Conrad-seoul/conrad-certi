/* Test harness: loads the app's plain browser scripts into a Node vm context, with a fake
   in-memory database (or a fake Supabase client) in place of the real one — so ledger rules and
   failure handling can be checked without a browser and without touching the live ledger.

   Run every test from the app folder with:   node --test                                     */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

// Objects created inside the vm context have their own Object/Array prototypes, which strict
// deep-equality treats as different. plain() brings a value over as ordinary host JSON.
function plain(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

function loadScripts(files, globals) {
  const ls = new Map();
  const sandbox = Object.assign({
    console: console, setTimeout: setTimeout, clearTimeout: clearTimeout,
    crypto: require('crypto').webcrypto,
    localStorage: {
      getItem: function (k) { return ls.has(k) ? ls.get(k) : null; },
      setItem: function (k, v) { ls.set(k, String(v)); },
      removeItem: function (k) { ls.delete(k); }
    }
  }, globals || {});
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  files.forEach(function (f) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
  });
  return sandbox;
}

// In-memory stand-in for CertApp.db (same interface as db.js / db-cloud.js). failWhen(fn) makes
// any call for which fn(op, store, arg) is true reject, the way a dropped connection would.
function makeFakeDb() {
  const stores = { certificates: new Map(), miscRevenueEntries: new Map(), auditLog: new Map(), importBatches: new Map(), meta: new Map() };
  const calls = [];
  let shouldFail = null;
  let seq = 0;
  function keyOf(store, rec) {
    const kf = store === 'meta' ? 'key' : 'id';
    if (!rec[kf]) rec[kf] = 'auto-' + (++seq);
    return rec[kf];
  }
  function run(op, store, arg, fn) {
    calls.push({ op: op, store: store });
    if (shouldFail && shouldFail(op, store, arg)) return Promise.reject(new Error('network down'));
    return Promise.resolve().then(fn);
  }
  return {
    stores: stores, calls: calls,
    failWhen: function (fn) { shouldFail = fn; },
    rows: function (store) { return Array.from(stores[store].values()).map(plain); },
    open: function () { return Promise.resolve(); },
    getAll: function (s) { return run('getAll', s, null, function () { return Array.from(stores[s].values()).map(plain); }); },
    getAllBy: function (s, field, value) {
      return run('getAllBy', s, null, function () {
        return Array.from(stores[s].values()).filter(function (r) { return r[field] === value; }).map(plain);
      });
    },
    getAllFrom: function (s, field, minValue) {
      return run('getAllFrom', s, null, function () {
        return Array.from(stores[s].values()).filter(function (r) { return r[field] >= minValue; }).map(plain);
      });
    },
    getMany: function (s, keys) {
      return run('getMany', s, keys, function () {
        return keys.map(function (k) { return stores[s].get(k); }).filter(Boolean).map(plain);
      });
    },
    getManyBy: function (s, field, values) {
      return run('getManyBy', s, values, function () {
        return Array.from(stores[s].values()).filter(function (r) { return values.indexOf(r[field]) !== -1; }).map(plain);
      });
    },
    get: function (s, k) { return run('get', s, k, function () { return plain(stores[s].get(k)); }); },
    put: function (s, rec) { return run('put', s, rec, function () { stores[s].set(keyOf(s, rec), plain(rec)); return rec; }); },
    putMany: function (s, recs) { return run('putMany', s, recs, function () { recs.forEach(function (r) { stores[s].set(keyOf(s, r), plain(r)); }); }); },
    remove: function (s, k) { return run('remove', s, k, function () { stores[s].delete(k); }); },
    removeMany: function (s, ks) { return run('removeMany', s, ks, function () { ks.forEach(function (k) { stores[s].delete(k); }); }); },
    clear: function (s) { return run('clear', s, null, function () { stores[s].clear(); }); },
    clearAll: function () { Object.keys(stores).forEach(function (s) { stores[s].clear(); }); return Promise.resolve(); }
  };
}

// The app with its workflow layer, running against a fake database.
function loadWorkflowApp() {
  const app = loadScripts([
    'js/schema.js', 'js/i18n.js', 'js/operator.js',
    'js/calc/accounting.js', 'js/calc/calculationEngine.js', 'js/calc/integrityCheck.js',
    'js/workflow/certificateWorkflow.js'
  ]);
  const db = makeFakeDb();
  app.CertApp.db = db;
  app.CertApp.cache = { certificates: [], miscRevenue: [] };
  app.CertApp.operator.set('Tester', 'Finance');
  return { CertApp: app.CertApp, db: db, wf: app.CertApp.certificateWorkflow };
}

// Fake Supabase client: just enough of the query builder for db-cloud.js. `tables` maps a table
// name to its rows ({ id|key, data }). A read WITHOUT .order() comes back in a different order on
// every request — which is what Postgres is allowed to do, and what makes unordered paging unsafe.
function makeFakeSupabase(tables) {
  const requests = [];
  const handlers = {};
  let beforeRequest = null, afterRequest = null, shouldFail = null;
  function exec(q) {
    const fail = shouldFail && shouldFail(q);   // true, or the message the server/browser would give
    if (fail) return { data: null, error: { message: typeof fail === 'string' ? fail : 'boom' } };
    let rows = tables[q.table].slice();
    q.filters.forEach(function (f) {
      const m = /^data->>(.+)$/.exec(f[0]);
      rows = rows.filter(function (r) {
        if (f[2] === 'gte') { const v = m ? r.data[m[1]] : r[f[0]]; return v !== undefined && v !== null && String(v) >= String(f[1]); }
        if (f[2] === 'in') return f[1].map(String).indexOf(String(m ? r.data[m[1]] : r[f[0]])) !== -1;
        return m ? String(r.data[m[1]]) === String(f[1]) : r[f[0]] === f[1];
      });
    });
    const total = rows.length;
    if (q.head) return { data: null, count: total, error: null };
    if (q.order) rows.sort(function (a, b) { return a[q.order] < b[q.order] ? -1 : (a[q.order] > b[q.order] ? 1 : 0); });
    else if (rows.length) { const shift = requests.length % rows.length; rows = rows.slice(shift).concat(rows.slice(0, shift)); }
    if (q.range) rows = rows.slice(q.range[0], q.range[1] + 1);
    return { data: rows.map(function (r) { return q.cols === 'data' ? { data: r.data } : r; }), count: q.count ? total : null, error: null };
  }
  function from(table) {
    const q = { table: table, filters: [], order: null, range: null, head: false, count: false, cols: '*' };
    const api = {
      select: function (cols, opts) { q.cols = cols; if (opts && opts.head) q.head = true; if (opts && opts.count) q.count = true; return api; },
      eq: function (col, v) { q.filters.push([col, v]); return api; },
      gte: function (col, v) { q.filters.push([col, v, 'gte']); return api; },
      in: function (col, values) { q.filters.push([col, values, 'in']); return api; },
      order: function (col) { q.order = col; return api; },
      range: function (a, b) { q.range = [a, b]; return api; },
      then: function (resolve, reject) {
        if (beforeRequest) beforeRequest(q);
        requests.push(q);
        // setTimeout, not a microtask: a real request takes a moment, so calls started together
        // really are in flight together.
        return new Promise(function (done) { setTimeout(done, 1); }).then(function () {
          const res = exec(q);
          if (afterRequest) afterRequest(q);
          return res;
        }).then(resolve, reject);
      }
    };
    return api;
  }
  let statusCallback = null;
  function channel() {
    const ch = {
      on: function (event, filter, handler) { handlers[filter.table] = handler; return ch; },
      subscribe: function (cb) { statusCallback = cb || null; return ch; }
    };
    return ch;
  }
  return {
    from: from, channel: channel, requests: requests, handlers: handlers,
    // What the realtime channel reports: 'SUBSCRIBED' when it is (again) connected, etc.
    status: function (s) { if (statusCallback) statusCallback(s); },
    beforeRequest: function (fn) { beforeRequest = fn; },
    afterRequest: function (fn) { afterRequest = fn; },
    failWhen: function (fn) { shouldFail = fn; }
  };
}

// The app's cloud persistence layer (db-cloud.js) talking to a fake Supabase.
function loadCloudApp(tables) {
  const sb = makeFakeSupabase(tables);
  const app = loadScripts(['js/config.js', 'js/schema.js', 'js/i18n.js', 'js/db.js', 'js/db-cloud.js'], {
    supabase: { createClient: function () { return sb; } }
  });
  app.CertApp.cache = { certificates: [], miscRevenue: [] };
  return { CertApp: app.CertApp, db: app.CertApp.dbCloud, sb: sb };
}

module.exports = { plain: plain, loadScripts: loadScripts, makeFakeDb: makeFakeDb, loadWorkflowApp: loadWorkflowApp, loadCloudApp: loadCloudApp };
