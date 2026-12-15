'use strict';
/* 마감 요약 (month-end closing summary) and the 잡이익 원장 balance, around a grace use.

   A service certificate that expires is written off: 100% goes to misc income. When the customer
   still turns up (grace use), 90% is released to revenue and 10% stays misc income. The ledger
   records that as a pair on the grace-use date: a reversal (-90%, misc income goes down) and a
   payout (+90%, the same money arriving as revenue).

   Two things were wrong in the figures:
   - the 90% showed as revenue in the month of the write-off (the certificate's usedDate), not in
     the month the customer came;
   - the payout was added to misc income as well, cancelling the reversal — so misc income never
     went down, and the lines of the closing summary did not add up to its total. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts } = require('./harness');

function loadCalc() {
  const app = loadScripts(['js/schema.js', 'js/calc/accounting.js', 'js/calc/calculationEngine.js']);
  return app.CertApp.calculationEngine;
}
function cert(over) {
  return Object.assign({ id: 'c1', certificateNo: 'SC00001', category: 'SC_PULSE8', status: 'ACTIVE', amountA: 55000,
    issuedDate: '2024-05-04', expiryDate: '2025-05-03', usedDate: null, graceUseDate: null, refundDate: null, refundAmount: null,
    outletPostingAmountB: null, arPostingAmountC: null, voidReason: null }, over || {});
}
function entry(type, entryDate, amount, over) {
  return Object.assign({ id: type + entryDate, certificateId: 'c1', certificateNo: 'SC00001', category: 'SC_PULSE8', type: type, entryDate: entryDate, amount: amount }, over || {});
}
// Written off at the end of 2025, grace-used on 16 September 2026.
const GRACE_USED = cert({ status: 'GRACE_USED', usedDate: '2025-12-31', graceUseDate: '2026-09-16', outletPostingAmountB: 49500, arPostingAmountC: 5500 });
const LEDGER = [
  entry('WRITE_OFF', '2025-12-31', 55000),
  entry('GRACE_USE_REVERSAL', '2026-09-16', -49500),
  entry('GRACE_USE_PAYOUT', '2026-09-16', 49500)
];
function summary(calc, start, end, records, ledger) { return calc.computePostingSummary(start, end, records || [GRACE_USED], ledger || LEDGER); }

test('a grace use is revenue in the month the customer came, not in the month of the write-off', function () {
  const calc = loadCalc();
  const september = summary(calc, '2026-09-01', '2026-09-30');
  assert.equal(september.revenue.amt, 49500);
  assert.equal(september.revenue.qty, 1);
  assert.equal(september.byCategory.SC_PULSE8.revenue, 49500);

  const december = summary(calc, '2025-12-01', '2025-12-31');
  assert.equal(december.revenue.amt, 0, 'at the write-off nothing was revenue');
  assert.equal(december.revenue.qty, 0);
});

test('a grace use lowers misc income by what went back to revenue', function () {
  const calc = loadCalc();
  const december = summary(calc, '2025-12-01', '2025-12-31');
  assert.equal(december.writeOff.amt, 55000);
  assert.equal(december.miscIncomeNet, 55000);

  const september = summary(calc, '2026-09-01', '2026-09-30');
  assert.equal(september.graceReversal.amt, -49500);
  assert.equal(september.miscIncomeNet, -49500, 'the payout is that same money arriving as revenue: it is not misc income');
  assert.equal(september.byCategory.SC_PULSE8.miscIncome, -49500);
});

test('over the whole life of the certificate misc income ends at the 10% that is kept', function () {
  const calc = loadCalc();
  const all = summary(calc, '2020-01-01', '2030-12-31');
  assert.equal(all.miscIncomeNet, GRACE_USED.arPostingAmountC);
  assert.equal(all.revenue.amt, GRACE_USED.outletPostingAmountB);
  assert.equal(all.miscIncomeNet + all.revenue.amt, GRACE_USED.amountA, 'revenue + misc income = what was sold');
});

test('the misc income lines of the closing summary add up to its total', function () {
  const calc = loadCalc();
  const ledger = LEDGER.concat([entry('REFUND_PENALTY', '2026-09-20', 5500, { id: 'p1', certificateId: 'c2' })]);
  ['2025-12-01~2025-12-31', '2026-09-01~2026-09-30', '2020-01-01~2030-12-31'].forEach(function (period) {
    const s = summary(calc, period.split('~')[0], period.split('~')[1], [GRACE_USED], ledger);
    assert.equal(s.writeOff.amt + s.refundPenalty.amt + s.graceReversal.amt, s.miscIncomeNet, period);
  });
});

test('the payout is still counted on its own line, for the record', function () {
  const calc = loadCalc();
  const september = summary(calc, '2026-09-01', '2026-09-30');
  assert.equal(september.gracePayout.amt, 49500);
  assert.equal(september.gracePayout.qty, 1);
});

test('misc income of a ledger entry: every kind counts as booked, except the payout', function () {
  const calc = loadCalc();
  assert.equal(calc.miscIncomeAmount(entry('WRITE_OFF', '2025-12-31', 55000)), 55000);
  assert.equal(calc.miscIncomeAmount(entry('REFUND_PENALTY', '2026-01-05', 5500)), 5500);
  assert.equal(calc.miscIncomeAmount(entry('GRACE_USE_REVERSAL', '2026-09-16', -49500)), -49500);
  assert.equal(calc.miscIncomeAmount(entry('GRACE_USE_PAYOUT', '2026-09-16', 49500)), 0);
  assert.equal(calc.netMiscIncome(LEDGER), 5500);
});

test('a certificate from the old ledger, already grace-used when imported, is revenue on that date as before', function () {
  const calc = loadCalc();
  const imported = cert({ status: 'GRACE_USED', usedDate: '2023-11-17', graceUseDate: '2023-11-17', outletPostingAmountB: 49500, arPostingAmountC: 5500 });
  assert.equal(summary(calc, '2023-11-01', '2023-11-30', [imported], []).revenue.amt, 49500);
  // and one that carries no grace-use date at all falls back to its use date
  const bare = cert({ status: 'GRACE_USED', usedDate: '2023-11-17', graceUseDate: null, outletPostingAmountB: 49500, arPostingAmountC: 5500 });
  assert.equal(summary(calc, '2023-11-01', '2023-11-30', [bare], []).revenue.amt, 49500);
});

test('an ordinary use and a write-off that was never grace-used are counted as before', function () {
  const calc = loadCalc();
  const used = cert({ id: 'u1', status: 'USED', usedDate: '2026-09-10', outletPostingAmountB: 55000, arPostingAmountC: 0 });
  const writtenOff = cert({ id: 'w1', status: 'EXPIRED_RECOGNIZED', usedDate: '2026-09-30', outletPostingAmountB: 0, arPostingAmountC: 55000 });
  const s = summary(calc, '2026-09-01', '2026-09-30', [used, writtenOff], [entry('WRITE_OFF', '2026-09-30', 55000, { certificateId: 'w1' })]);
  assert.equal(s.revenue.amt, 55000);
  assert.equal(s.revenue.qty, 1);
  assert.equal(s.miscIncomeNet, 55000);
});
