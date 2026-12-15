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
