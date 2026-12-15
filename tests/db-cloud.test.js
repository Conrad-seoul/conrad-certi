'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { plain, loadCloudApp } = require('./harness');

function pad(n) { return ('00000' + n).slice(-5); }

test('getAllBy asks the server for only the matching rows', async function () {
  const audit = [];
  for (let i = 0; i < 1500; i++) {
    audit.push({ id: 'a-' + pad(i), data: { id: 'a-' + pad(i), certificateId: i % 500 === 7 ? 'cert-7' : 'cert-x', action: 'USE' } });
  }
  const app = loadCloudApp({ audit_log: audit });
  const rows = plain(await app.db.getAllBy('auditLog', 'certificateId', 'cert-7'));
  assert.equal(rows.length, 3);
  rows.forEach(function (r) { assert.equal(r.certificateId, 'cert-7'); });
  const read = app.sb.requests.filter(function (q) { return !q.head; });
  assert.equal(read.length, 1, 'one request, not the whole log');
  assert.deepEqual(read[0].filters, [['data->>certificateId', 'cert-7']]);
});

test('getAllBy keeps reading when one certificate has more rows than a page', async function () {
  const audit = [];
  for (let i = 0; i < 1200; i++) audit.push({ id: 'a-' + pad(i), data: { id: 'a-' + pad(i), certificateId: 'cert-7' } });
  const app = loadCloudApp({ audit_log: audit });
  const rows = plain(await app.db.getAllBy('auditLog', 'certificateId', 'cert-7'));
  assert.equal(new Set(rows.map(function (r) { return r.id; })).size, 1200);
});

function certRows(n) {
  const rows = [];
  for (let i = 0; i < n; i++) rows.push({ id: 'id-' + pad(i), data: { id: 'id-' + pad(i), certificateNo: 'SC' + pad(i) } });
  return rows;
}

test('getAll returns every row exactly once', async function () {
  const app = loadCloudApp({ certificates: certRows(2500) });
  const rows = plain(await app.db.getAll('certificates'));
  assert.equal(rows.length, 2500);
  assert.equal(new Set(rows.map(function (r) { return r.id; })).size, 2500);
});

test('getAll reads every page in a fixed order', async function () {
  const app = loadCloudApp({ certificates: certRows(2500) });
  await app.db.getAll('certificates');
  const pages = app.sb.requests.filter(function (q) { return q.range; });
  assert.equal(pages.length, 3);
  pages.forEach(function (q) { assert.equal(q.order, 'id'); });
});

test('getAll picks up rows pushed past the last planned page, without repeating any', async function () {
  const tables = { certificates: certRows(2000) };
  const app = loadCloudApp(tables);
  let added = false;
  // A new row lands right after the row count is taken. It sorts first, so every other row
  // moves down one place and the last one ends up past the pages that were planned.
  app.sb.afterRequest(function (q) {
    if (q.range && !added) {
      added = true;
      tables.certificates.push({ id: 'id-!new', data: { id: 'id-!new', certificateNo: 'NEW' } });
    }
  });
  const rows = plain(await app.db.getAll('certificates'));
  const ids = rows.map(function (r) { return r.id; });
  assert.equal(new Set(ids).size, ids.length, 'no row twice');
  for (let i = 0; i < 2000; i++) assert.ok(ids.indexOf('id-' + pad(i)) !== -1, 'row ' + i + ' is there');
});

test('getAll reads a small table in a single request', async function () {
  const app = loadCloudApp({ certificates: certRows(40) });
  const rows = await app.db.getAll('certificates');
  assert.equal(rows.length, 40);
  assert.equal(app.sb.requests.length, 1);
});

test('getAll does not return a row twice when rows shift between two page reads', async function () {
  const tables = { certificates: certRows(3000) };
  const app = loadCloudApp(tables);
  let pageReads = 0;
  // The new row lands after the second page was answered and before the third: the third page
  // then starts with the row the second page ended on.
  app.sb.afterRequest(function (q) {
    if (q.range && ++pageReads === 2) tables.certificates.push({ id: 'id-!new', data: { id: 'id-!new', certificateNo: 'NEW' } });
  });
  const ids = plain(await app.db.getAll('certificates')).map(function (r) { return r.id; });
  assert.equal(new Set(ids).size, ids.length, 'no row twice');
  for (let i = 0; i < 3000; i++) assert.ok(ids.indexOf('id-' + pad(i)) !== -1, 'row ' + i + ' is there');
});

test('getAll on an empty table returns nothing', async function () {
  const app = loadCloudApp({ certificates: [] });
  assert.deepEqual(plain(await app.db.getAll('certificates')), []);
});

test('getAll never runs more than a few requests at once', async function () {
  const app = loadCloudApp({ certificates: certRows(30000) });
  let open = 0, peak = 0;
  app.sb.beforeRequest(function () { open++; peak = Math.max(peak, open); });
  app.sb.afterRequest(function () { open--; });
  const rows = await app.db.getAll('certificates');
  assert.equal(rows.length, 30000);
  assert.ok(peak > 1, 'pages are read side by side');
  assert.ok(peak <= 8, 'but no more than 8 at once (was ' + peak + ')');
});

test('getAll fails when any page fails', async function () {
  const app = loadCloudApp({ certificates: certRows(2500) });
  app.sb.failWhen(function (q) { return q.range && q.range[0] === 1000; });
  await assert.rejects(app.db.getAll('certificates'), /boom/);
});

test('realtime keeps updating the cache after the cache array is replaced', async function () {
  const app = loadCloudApp({ certificates: [] });
  const CertApp = app.CertApp;
  CertApp.cache.certificates = [{ id: 'c1', status: 'ACTIVE' }];
  CertApp.cache.miscRevenue = [{ id: 'm1', amount: 100 }];
  let changes = 0;
  app.db.subscribe(function () { changes++; });

  // Deleting, undoing or importing swaps in a NEW array (see certificateWorkflow.deleteRecords).
  CertApp.cache.certificates = CertApp.cache.certificates.filter(function () { return true; });
  CertApp.cache.miscRevenue = CertApp.cache.miscRevenue.filter(function () { return true; });

  app.sb.handlers.certificates({ eventType: 'UPDATE', new: { data: { id: 'c1', status: 'USED' } } });
  app.sb.handlers.certificates({ eventType: 'INSERT', new: { data: { id: 'c2', status: 'ACTIVE' } } });
  assert.deepEqual(plain(CertApp.cache.certificates), [{ id: 'c1', status: 'USED' }, { id: 'c2', status: 'ACTIVE' }]);

  app.sb.handlers.certificates({ eventType: 'DELETE', old: { id: 'c1' } });
  assert.deepEqual(plain(CertApp.cache.certificates), [{ id: 'c2', status: 'ACTIVE' }]);

  app.sb.handlers.misc_revenue_entries({ eventType: 'INSERT', new: { data: { id: 'm2', amount: 5 } } });
  assert.deepEqual(plain(CertApp.cache.miscRevenue), [{ id: 'm1', amount: 100 }, { id: 'm2', amount: 5 }]);
  assert.equal(changes, 4);
});

test('getAllFrom asks the server for the rows from a given value on, and no others', async function () {
  const audit = [];
  for (let i = 0; i < 2500; i++) {
    audit.push({ id: 'a-' + pad(i), data: { id: 'a-' + pad(i), ts: i < 1300 ? '2026-07-13T09:00:00.000Z' : '2026-12-01T09:00:00.000Z' } });
  }
  const app = loadCloudApp({ audit_log: audit });
  const rows = plain(await app.db.getAllFrom('auditLog', 'ts', '2026-09-16T00:00:00.000Z'));
  assert.equal(new Set(rows.map(function (r) { return r.id; })).size, 1200, 'every recent row once, across two pages');
  rows.forEach(function (r) { assert.ok(r.ts >= '2026-09-16'); });
  app.sb.requests.forEach(function (q) {
    assert.deepEqual(q.filters, [['data->>ts', '2026-09-16T00:00:00.000Z', 'gte']], 'no request reads the whole log');
    assert.equal(q.order, 'id');
  });
  assert.equal(app.sb.requests.length, 2);
});

// ---------- catching up after the connection was lost ----------
// Realtime only delivers changes while this PC is connected. After a dropped connection, or a
// PC waking from sleep, whatever the others saved in between has to be fetched — cheaply: the
// rows changed since this PC was last in sync, not the whole ledger again.

const SYNCED_AT = Date.parse('2026-12-15T03:00:00.000Z');
function certRow(id, updatedAt, over) {
  return { id: id, data: Object.assign({ id: id, certificateNo: id, status: 'ACTIVE', updatedAt: updatedAt }, over || {}) };
}
function ledgerOf(n) {
  const rows = [];
  for (let i = 0; i < n; i++) rows.push(certRow('c-' + pad(i), '2026-07-01T00:00:00.000Z'));
  return rows;
}
// An app whose cache holds exactly what the server holds, subscribed, in sync as of SYNCED_AT.
function syncedApp(n, ledgerRows) {
  const tables = { certificates: ledgerOf(n), misc_revenue_entries: ledgerRows || [] };
  const app = loadCloudApp(tables);
  app.CertApp.cache.certificates = tables.certificates.map(function (r) { return plain(r.data); });
  app.CertApp.cache.miscRevenue = tables.misc_revenue_entries.map(function (r) { return plain(r.data); });
  app.tables = tables;
  app.changes = 0;
  app.db.subscribe(function () { app.changes++; }, { syncedAt: SYNCED_AT });
  return app;
}
function cachedCert(app, id) { return plain(app.CertApp.cache.certificates.find(function (r) { return r.id === id; })); }
function serverSet(app, id, updatedAt, over) {
  const i = app.tables.certificates.findIndex(function (r) { return r.id === id; });
  const row = certRow(id, updatedAt, over);
  if (i === -1) app.tables.certificates.push(row); else app.tables.certificates[i] = row;
}
function wholeTableReads(app, table) {
  return app.sb.requests.filter(function (q) { return q.table === table && !q.head && q.filters.length === 0; }).length;
}

test('after a reconnect: what the others changed and issued meanwhile is fetched, without reading the whole ledger again', async function () {
  const app = syncedApp(1500);
  serverSet(app, 'c-00007', '2026-12-15T04:00:00.000Z', { status: 'USED' });
  serverSet(app, 'c-new', '2026-12-15T04:01:00.000Z');
  app.sb.status('SUBSCRIBED');
  await app.db.resync();
  assert.equal(cachedCert(app, 'c-00007').status, 'USED');
  assert.ok(cachedCert(app, 'c-new'), 'a certificate issued meanwhile is there');
  assert.equal(app.CertApp.cache.certificates.length, 1501);
  assert.equal(wholeTableReads(app, 'certificates'), 0);
  assert.ok(app.changes >= 1, 'and the screen is told to redraw');
});

test('after a reconnect: a certificate deleted meanwhile disappears', async function () {
  const app = syncedApp(1500);
  app.tables.certificates = app.tables.certificates.filter(function (r) { return r.id !== 'c-00009'; });
  app.sb.status('SUBSCRIBED');
  await app.db.resync();
  assert.equal(cachedCert(app, 'c-00009'), undefined);
  assert.equal(app.CertApp.cache.certificates.length, 1499);
});

test('after a reconnect: the misc income ledger is brought up to date too', async function () {
  const app = syncedApp(10, [{ id: 'm1', data: { id: 'm1', amount: 100 } }, { id: 'm2', data: { id: 'm2', amount: 5 } }]);
  app.tables.misc_revenue_entries = [{ id: 'm2', data: { id: 'm2', amount: 5 } }, { id: 'm3', data: { id: 'm3', amount: 7 } }];
  app.sb.status('SUBSCRIBED');
  await app.db.resync();
  assert.deepEqual(plain(app.CertApp.cache.miscRevenue).map(function (e) { return e.id; }).sort(), ['m2', 'm3']);
});

test('a change that arrives from another PC while catching up is not replaced by the older copy just read', async function () {
  const app = syncedApp(50);
  serverSet(app, 'c-00003', '2026-12-15T04:00:00.000Z', { status: 'USED' });
  // while the catch-up read is on its way, the same certificate is changed again elsewhere
  let fired = false;
  app.sb.beforeRequest(function (q) {
    if (fired || q.table !== 'certificates' || q.head) return;
    fired = true;
    app.sb.handlers.certificates({ eventType: 'UPDATE', new: { data: { id: 'c-00003', certificateNo: 'c-00003', status: 'VOID', updatedAt: '2026-12-15T04:05:00.000Z' } } });
  });
  app.sb.status('SUBSCRIBED');
  await app.db.resync();
  assert.equal(cachedCert(app, 'c-00003').status, 'VOID');
});

test('a change saved on this PC while catching up is not replaced by the older copy just read', async function () {
  const app = syncedApp(50);
  serverSet(app, 'c-00004', '2026-12-15T04:00:00.000Z', { status: 'USED' });
  let done = false;
  app.sb.afterRequest(function (q) {
    if (done || q.table !== 'certificates' || q.head) return;
    done = true;   // this PC's own save lands in the cache after the read was taken
    const i = app.CertApp.cache.certificates.findIndex(function (r) { return r.id === 'c-00004'; });
    app.CertApp.cache.certificates[i] = { id: 'c-00004', certificateNo: 'c-00004', status: 'VOID', updatedAt: '2026-12-15T04:10:00.000Z' };
  });
  app.sb.status('SUBSCRIBED');
  await app.db.resync();
  assert.equal(cachedCert(app, 'c-00004').status, 'VOID');
});

test('several reconnect signals at once: one catch-up', async function () {
  const app = syncedApp(20);
  app.sb.status('SUBSCRIBED'); app.sb.status('SUBSCRIBED'); app.sb.status('SUBSCRIBED');
  await app.db.resync();
  assert.equal(app.sb.requests.filter(function (q) { return q.table === 'certificates' && q.head; }).length, 1);
});

test('a catch-up that fails leaves the cache as it was, and the next one catches up from the same point', async function () {
  const app = syncedApp(30);
  serverSet(app, 'c-00002', '2026-12-15T04:00:00.000Z', { status: 'USED' });
  app.sb.failWhen(function () { return true; });
  app.sb.status('SUBSCRIBED');
  await assert.rejects(app.db.resync(), /boom/);
  assert.equal(cachedCert(app, 'c-00002').status, 'ACTIVE');
  assert.equal(app.CertApp.cache.certificates.length, 30);

  app.sb.failWhen(null);
  await app.db.resync();
  assert.equal(cachedCert(app, 'c-00002').status, 'USED');
});

test('other channel states (errors, closing) do not start a catch-up', async function () {
  const app = syncedApp(5);
  app.sb.status('CHANNEL_ERROR'); app.sb.status('TIMED_OUT'); app.sb.status('CLOSED');
  await new Promise(function (r) { setTimeout(r, 10); });
  assert.equal(app.sb.requests.length, 0);
});

test('getMany and getManyBy ask the server for just those records, a couple of hundred keys per request', async function () {
  const app = loadCloudApp({ certificates: ledgerOf(600) });
  const keys = [];
  for (let i = 0; i < 450; i++) keys.push('c-' + pad(i));
  keys.push('no-such-id');
  const rows = plain(await app.db.getMany('certificates', keys));
  assert.equal(rows.length, 450);
  assert.equal(app.sb.requests.length, 3);
  app.sb.requests.forEach(function (q) { assert.equal(q.filters[0][0], 'id'); assert.equal(q.filters[0][2], 'in'); });

  const byNo = plain(await app.db.getManyBy('certificates', 'certificateNo', ['c-00003', 'c-00599', 'nope']));
  assert.deepEqual(byNo.map(function (r) { return r.id; }).sort(), ['c-00003', 'c-00599']);
  assert.equal(app.sb.requests[3].filters[0][0], 'data->>certificateNo');
});

test('a dropped connection is reported in plain words, whatever the browser calls it', async function () {
  const app = loadCloudApp({ certificates: ledgerOf(3) });
  const plainWords = app.CertApp.i18n.t('db.offline');
  for (const raw of ['TypeError: Failed to fetch', 'TypeError: NetworkError when attempting to fetch resource.', 'TypeError: Load failed']) {
    app.sb.failWhen(function () { return raw; });
    await assert.rejects(app.db.getAll('certificates'), function (err) { return err.message === plainWords; });
    await assert.rejects(app.db.getMany('certificates', ['c-00001']), function (err) { return err.message === plainWords; });
  }
  // anything else the server says is passed on as it is
  app.sb.failWhen(function () { return 'duplicate key value violates unique constraint'; });
  await assert.rejects(app.db.getAll('certificates'), /duplicate key value/);
});
