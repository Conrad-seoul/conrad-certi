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
