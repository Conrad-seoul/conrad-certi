'use strict';
/* 개요: clicking a figure lists the certificates behind it. The list asks the calculation engine
   which certificates a figure counts (inOverviewCell), and computeSummary adds up from the same
   rule, so the list can never hold more or fewer certificates than the number that was clicked. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts, plain } = require('./harness');

function loadCalc() {
  return loadScripts(['js/schema.js', 'js/calc/accounting.js', 'js/calc/calculationEngine.js']).CertApp.calculationEngine;
}
function cert(no, over) {
  return Object.assign({ id: no, certificateNo: no, category: 'GC_100000', status: 'ACTIVE', amountA: 100000,
    issuedDate: '2026-05-01', usedDate: null, refundDate: null, graceUseDate: null, voidReason: null }, over || {});
}
const START = '2026-12-01', END = '2026-12-31';
const LEDGER = [
  cert('open'),
  cert('usedBefore', { status: 'USED', usedDate: '2026-11-30' }),
  cert('usedInside', { status: 'USED', usedDate: '2026-12-10' }),
  cert('usedAfter', { status: 'USED', usedDate: '2027-01-02' }),
  cert('writtenOff', { status: 'EXPIRED_RECOGNIZED', usedDate: '2026-12-31' }),
  cert('issuedInside', { issuedDate: '2026-12-05' }),
  cert('misprint', { status: 'VOID', voidReason: 'MISPRINT', issuedDate: '2026-12-06' }),
  cert('refunded', { status: 'VOID', voidReason: 'REFUND', refundDate: '2026-12-07' }),
  cert('voidNoDate', { status: 'VOID', issuedDate: '2026-12-08' }),
  cert('service', { category: 'SC_SPA', amountA: 319000, status: 'USED', usedDate: '2026-12-11' }),
  cert('unknownKind', { category: 'SOMETHING_ELSE' })
];
function listed(calc, cell) {
  return LEDGER.filter(function (r) { return calc.inOverviewCell(r, cell); }).map(function (r) { return r.id; });
}

test('each figure lists exactly the certificates it counts', function () {
  const calc = loadCalc();
  function gift(measure) { return listed(calc, { measure: measure, start: START, end: END, isGift: true }); }
  assert.deepEqual(gift('opening'), ['open', 'usedInside', 'usedAfter', 'writtenOff', 'refunded']);
  assert.deepEqual(gift('issued'), ['issuedInside', 'misprint']);
  assert.deepEqual(gift('used'), ['usedInside', 'writtenOff']);
  assert.deepEqual(gift('void'), ['misprint', 'refunded']);
  assert.deepEqual(gift('ending'), ['open', 'usedAfter', 'issuedInside']);
});

test('a subtotal lists its own family, the total lists both, and neither lists an unknown kind', function () {
  const calc = loadCalc();
  assert.deepEqual(listed(calc, { measure: 'used', start: START, end: END, isGift: false }), ['service']);
  assert.deepEqual(listed(calc, { measure: 'used', start: START, end: END }), ['usedInside', 'writtenOff', 'service']);
  assert.ok(listed(calc, { measure: 'ending', start: START, end: END }).indexOf('unknownKind') === -1);
});

test('without a start date there is no opening balance to list', function () {
  assert.deepEqual(listed(loadCalc(), { measure: 'opening', start: '', end: END }), []);
});

test('the summary shows the number and the amount of the certificates listed', function () {
  const calc = loadCalc();
  const summary = plain(calc.computeSummary(START, END, LEDGER));
  ['opening', 'issued', 'used', 'void', 'ending'].forEach(function (m) {
    ['GC_100000', 'SC_SPA'].forEach(function (cat) {
      const rows = LEDGER.filter(function (r) { return r.category === cat && calc.inOverviewCell(r, { measure: m, start: START, end: END }); });
      assert.equal(summary[cat][m + 'Qty'], rows.length, cat + ' ' + m);
      assert.equal(summary[cat][m + 'Amt'], rows.reduce(function (s, r) { return s + r.amountA; }, 0), cat + ' ' + m);
    });
  });
  assert.equal(summary.GC_100000.expiredRevQty, 1);
});
