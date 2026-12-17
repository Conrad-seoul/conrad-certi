'use strict';
/* Times of the audit log are stored in UTC (ISO, ...Z) and shown in Korean time: a change made at
   14:25 in Seoul reads 14:25, not 05:25, and one made at 08:00 in the morning belongs to that
   day, not to the day before. */
process.env.TZ = 'Asia/Seoul';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts } = require('./harness');

test('an audit time is shown in Korean time', function () {
  const { CertApp } = loadScripts(['js/schema.js']);
  assert.equal(CertApp.formatLocalDateTime('2026-12-17T05:25:49.200Z'), '2026-12-17 14:25:49');
  assert.equal(CertApp.formatLocalDateTime('2026-12-16T23:30:00.000Z'), '2026-12-17 08:30:00', 'early morning belongs to its own day');
  assert.equal(CertApp.formatLocalDateTime(''), '');
  assert.equal(CertApp.formatLocalDateTime(null), '');
});

test('and filed under its Korean date', function () {
  const { CertApp } = loadScripts(['js/schema.js']);
  assert.equal(CertApp.localDateOf('2026-12-16T23:30:00.000Z'), '2026-12-17');
  assert.equal(CertApp.localDateOf('2026-12-17T14:59:59.000Z'), '2026-12-17');
  assert.equal(CertApp.localDateOf('2026-12-17T15:00:00.000Z'), '2026-12-18');
});
