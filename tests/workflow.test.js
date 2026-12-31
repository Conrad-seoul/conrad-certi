'use strict';
/* What the screen shows (the in-memory cache) must always be what the database holds — also
   when a save fails. Every test here ends by comparing the two. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { plain, loadWorkflowApp } = require('./harness');

let seq = 0;
function seed(app, over) {
  const n = ++seq;
  const rec = Object.assign({
    id: 'cert-' + n, category: 'SC_PULSE8', certificateNo: 'SC' + ('0000' + n).slice(-5),
    issuedDate: '2026-11-01', expiryDate: '2027-10-31', status: 'ACTIVE', dc: null, amountA: 55000,
    paymentType: 'CC', certificateDetail: null, usedDate: null, outletPostingAmountB: null,
    miscRevPostingDate: null, arPostingAmountC: null, billNo: null, sellerOperaId: null,
    voidReason: null, refundDate: null, refundAmount: null, graceUseDate: null, mateApprovalNo: null,
    discountReceiptNote: null, needsReview: false, sourceRowRef: null,
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z'
  }, over || {});
  app.CertApp.cache.certificates.push(rec);
  app.db.stores.certificates.set(rec.id, plain(rec));
  return plain(rec);
}
function seedMisc(app, over) {
  const e = Object.assign({ id: 'misc-' + (++seq), certificateId: 'x', certificateNo: 'x', category: 'SC_PULSE8', entryDate: '2026-11-30', type: 'WRITE_OFF', amount: 1, note: '' }, over);
  app.CertApp.cache.miscRevenue.push(e);
  app.db.stores.miscRevenueEntries.set(e.id, plain(e));
  return plain(e);
}
function byId(a, b) { return a.id < b.id ? -1 : 1; }
function assertScreenMatchesDatabase(app) {
  assert.deepEqual(plain(app.CertApp.cache.certificates).sort(byId), app.db.rows('certificates').sort(byId), 'certificates on screen = in the database');
  assert.deepEqual(plain(app.CertApp.cache.miscRevenue).sort(byId), app.db.rows('miscRevenueEntries').sort(byId), 'misc income entries on screen = in the database');
}
// After an undo a record is back as it was, except updatedAt: that says when the row was last
// written, and an undo is a write (other PCs find what they missed by it).
function assertPutBack(app, original) {
  const now = cached(app, original.id);
  assert.ok(now.updatedAt > original.updatedAt, 'the row is stamped as written just now');
  assert.deepEqual(Object.assign({}, now, { updatedAt: original.updatedAt }), original);
}
function cached(app, id) { return plain(app.CertApp.cache.certificates.find(function (r) { return r.id === id; })); }
function failing(op, store) { return function (o, s) { return o === op && s === store; }; }
// Any save into a table, whether it goes out as one record or as a batch.
function failingWrite(store) { return function (o, s) { return s === store && (o === 'put' || o === 'putMany'); }; }
function writes(app, store) { return app.db.calls.filter(function (c) { return c.store === store && (c.op === 'put' || c.op === 'putMany'); }).length; }
// A synchronous throw and a rejected promise are both "it failed".
function run(fn) { return Promise.resolve().then(fn); }
const NEW_CERT = { certificateNo: 'SC90001', category: 'SC_PULSE8', amountA: 55000, issuedDate: '2026-12-01' };

// ---------- when everything works ----------

test('issue, use, void, write-off and grace use leave the screen equal to the database', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app), c = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' });
  await app.wf.issueCertificate(NEW_CERT);
  await app.wf.useCertificate(a.id, { usedDate: '2026-12-02', billNo: 'CHK1' });
  await app.wf.voidCertificate(b.id, { reason: 'REFUND', refundDate: '2026-12-03', applyPenalty: true });
  await app.wf.recognizeExpiry(c.id, '2026-12-04');
  await app.wf.graceUseExpired(c.id, { graceUseDate: '2026-12-05' });
  assertScreenMatchesDatabase(app);
  assert.equal(cached(app, a.id).status, 'USED');
  assert.equal(cached(app, b.id).status, 'VOID');
  assert.equal(cached(app, c.id).status, 'GRACE_USED');
  assert.equal(app.CertApp.cache.certificates.length, 4);
  // refund penalty + write-off + grace payout + grace reversal
  assert.deepEqual(app.db.rows('miscRevenueEntries').map(function (e) { return e.type; }).sort(),
    ['GRACE_USE_PAYOUT', 'GRACE_USE_REVERSAL', 'REFUND_PENALTY', 'WRITE_OFF']);
  assert.deepEqual(app.db.rows('auditLog').map(function (e) { return e.action; }).sort(),
    ['EXPIRE_RECOGNIZE', 'GRACE_USE', 'ISSUE', 'USE', 'VOID']);
});

// ---------- the certificate itself could not be saved ----------

test('issue that could not be saved: not on screen, and can be tried again', async function () {
  const app = loadWorkflowApp();
  app.db.failWhen(failing('put', 'certificates'));
  await assert.rejects(run(function () { return app.wf.issueCertificate(NEW_CERT); }), /network down/);
  assert.equal(app.CertApp.cache.certificates.length, 0);
  assertScreenMatchesDatabase(app);

  app.db.failWhen(null);
  await app.wf.issueCertificate(NEW_CERT);          // must not be refused as a duplicate
  assert.equal(app.db.rows('certificates').length, 1);
  assertScreenMatchesDatabase(app);
});

test('use that could not be saved: the certificate still shows as unused', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  app.db.failWhen(failing('put', 'certificates'));
  await assert.rejects(run(function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-02', billNo: 'CHK1' }); }), /network down/);
  assert.deepEqual(cached(app, a.id), a);
  assertScreenMatchesDatabase(app);
  assert.equal(app.db.rows('auditLog').length, 0, 'nothing is logged for a change that did not happen');
});

test('refund that could not be saved: still active, and no penalty in the misc income ledger', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  app.db.failWhen(failing('put', 'certificates'));
  await assert.rejects(run(function () { return app.wf.voidCertificate(a.id, { reason: 'REFUND', refundDate: '2026-12-03', applyPenalty: true }); }), /network down/);
  assert.deepEqual(cached(app, a.id), a);
  assert.equal(app.CertApp.cache.miscRevenue.length, 0);
  assert.equal(app.db.rows('miscRevenueEntries').length, 0, 'no ledger entry is sent for a refund that was not saved');
  assertScreenMatchesDatabase(app);
});

test('write-off that could not be saved: still in the queue, nothing in the ledger', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' });
  app.db.failWhen(failing('put', 'certificates'));
  await assert.rejects(run(function () { return app.wf.recognizeExpiry(a.id, '2026-12-04'); }), /network down/);
  assert.deepEqual(cached(app, a.id), a);
  assert.equal(app.db.rows('miscRevenueEntries').length, 0);
  assertScreenMatchesDatabase(app);
});

test('grace use that could not be saved: unchanged, no payout or reversal in the ledger', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09', status: 'EXPIRED_RECOGNIZED', usedDate: '2026-02-01', outletPostingAmountB: 0, arPostingAmountC: 55000 });
  app.db.failWhen(failing('put', 'certificates'));
  await assert.rejects(run(function () { return app.wf.graceUseExpired(a.id, { graceUseDate: '2026-12-05' }); }), /network down/);
  assert.deepEqual(cached(app, a.id), a);
  assert.equal(app.db.rows('miscRevenueEntries').length, 0);
  assertScreenMatchesDatabase(app);
});

test('expiry extension that could not be saved: the old expiry date stays, and there is nothing to undo', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' });
  app.db.failWhen(failing('put', 'certificates'));
  await assert.rejects(app.wf.extendExpiry(a.id, { newExpiryDate: '2099-01-01', approvalNo: 'M-1' }), /network down/);
  assert.deepEqual(cached(app, a.id), a);
  assert.equal(app.wf.getLastActionLabel(), null);
  assertScreenMatchesDatabase(app);
});

test('inline edit that could not be saved: every edited field is back', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { needsReview: true });
  app.db.failWhen(failing('put', 'certificates'));
  await assert.rejects(run(function () { return app.wf.correctRecord(a.id, { certificateNo: 'SC77777', amountA: 1, billNo: 'x', status: 'USED' }, 'typo'); }), /network down/);
  assert.deepEqual(cached(app, a.id), a);
  assertScreenMatchesDatabase(app);
});

test('delete that could not start: the certificates and their ledger entries stay on screen', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo });
  app.db.failWhen(function (op) { return op === 'removeMany'; });
  await assert.rejects(app.wf.deleteRecords([a.id, b.id]), /network down/);
  assert.equal(app.CertApp.cache.certificates.length, 2);
  assert.equal(app.CertApp.cache.miscRevenue.length, 1);
  assertScreenMatchesDatabase(app);
  assert.equal(app.db.rows('auditLog').length, 0);
});

test('delete that stopped halfway: the certificates are still listed, so it can be run again', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo });
  app.db.failWhen(failing('removeMany', 'certificates'));
  await assert.rejects(app.wf.deleteRecords([a.id, b.id]), /network down/);
  assert.equal(app.CertApp.cache.certificates.length, 2);
  assertScreenMatchesDatabase(app);

  app.db.failWhen(null);
  await app.wf.deleteRecords([a.id, b.id]);
  assert.equal(app.CertApp.cache.certificates.length, 0);
  assertScreenMatchesDatabase(app);
  assert.equal(app.db.rows('auditLog').length, 2);
});

test('use saved but its audit entry was not: the screen shows the use, and the failure is reported', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  app.db.failWhen(failing('put', 'auditLog'));
  await assert.rejects(run(function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-02' }); }), /network down/);
  assert.equal(cached(app, a.id).status, 'USED');
  assertScreenMatchesDatabase(app);
});

test('delete removes the certificates and their ledger entries from screen and database', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo });
  seedMisc(app, { certificateId: b.id, certificateNo: b.certificateNo });
  await app.wf.deleteRecords([a.id]);
  assert.deepEqual(app.CertApp.cache.certificates.map(function (r) { return r.id; }), [b.id]);
  assert.equal(app.CertApp.cache.miscRevenue.length, 1);
  assertScreenMatchesDatabase(app);
});

// ---------- the certificate was saved, but what follows it was not ----------

test('refund saved but its ledger entry was not: the screen shows the refund and no ledger entry', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  app.db.failWhen(function (op, store) { return store === 'miscRevenueEntries' && op !== 'getAll'; });
  await assert.rejects(run(function () { return app.wf.voidCertificate(a.id, { reason: 'REFUND', refundDate: '2026-12-03', applyPenalty: true }); }), /network down/);
  assert.equal(cached(app, a.id).status, 'VOID');
  assert.equal(app.CertApp.cache.miscRevenue.length, 0);
  assertScreenMatchesDatabase(app);
  assert.equal(app.db.rows('auditLog').length, 1, 'the change that did happen is still logged');
});

test('write-off saved but its ledger entry was not: the ledger sync can add the missing entry', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' });
  app.db.failWhen(function (op, store) { return store === 'miscRevenueEntries' && op !== 'getAll'; });
  await assert.rejects(run(function () { return app.wf.recognizeExpiry(a.id, '2026-12-04'); }), /network down/);
  assert.equal(cached(app, a.id).status, 'EXPIRED_RECOGNIZED');
  assertScreenMatchesDatabase(app);

  app.db.failWhen(null);
  assert.equal(app.wf.findMissingMiscEntries().length, 1);
  await app.wf.syncMiscRevenueLedger();
  assert.equal(app.db.rows('miscRevenueEntries').length, 1);
  assertScreenMatchesDatabase(app);
});

test('grace use saved but its ledger entries were not: neither of the pair shows on screen', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09', status: 'EXPIRED_RECOGNIZED', usedDate: '2026-02-01', outletPostingAmountB: 0, arPostingAmountC: 55000 });
  app.db.failWhen(function (op, store) { return store === 'miscRevenueEntries' && op !== 'getAll'; });
  await assert.rejects(run(function () { return app.wf.graceUseExpired(a.id, { graceUseDate: '2026-12-05' }); }), /network down/);
  assert.equal(cached(app, a.id).status, 'GRACE_USED');
  assert.equal(app.CertApp.cache.miscRevenue.length, 0);
  assertScreenMatchesDatabase(app);
});

test('ledger sync that could not be saved: no entries appear on screen', async function () {
  const app = loadWorkflowApp();
  seed(app, { status: 'EXPIRED_RECOGNIZED', usedDate: '2026-02-01', outletPostingAmountB: 0, arPostingAmountC: 55000 });
  app.db.failWhen(failing('putMany', 'miscRevenueEntries'));
  await assert.rejects(app.wf.syncMiscRevenueLedger(), /network down/);
  assert.equal(app.CertApp.cache.miscRevenue.length, 0);
  assertScreenMatchesDatabase(app);
});

// ---------- several at once ----------

test('bulk use where one row is not allowed: that row is left alone, the others are used, undo covers only those', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app, { status: 'VOID', voidReason: 'MISPRINT' }), c = seed(app);
  const inputs = {};
  [a, b, c].forEach(function (r) { inputs[r.id] = { usedDate: '2026-12-02' }; });
  const result = await app.wf.bulkUseCertificates(inputs);
  assert.equal(result.count, 2);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], new RegExp(b.certificateNo), 'the error says which certificate');
  assert.equal(cached(app, a.id).status, 'USED');
  assert.deepEqual(cached(app, b.id), b);
  assert.equal(cached(app, c.id).status, 'USED');
  assertScreenMatchesDatabase(app);

  await app.wf.undoLastAction();
  assertPutBack(app, a);
  assert.deepEqual(cached(app, b.id), b);
  assertPutBack(app, c);
  assertScreenMatchesDatabase(app);
});

// ---------- several at once go out in a few requests ----------
// One request per certificate (and another per audit entry) made a batch of a few hundred take
// minutes. A batch is now a handful of requests whatever its size.

test('bulk use of 50 certificates: one request for the certificates, one for the audit entries', async function () {
  const app = loadWorkflowApp();
  const inputs = {};
  const seeded = [];
  for (let i = 0; i < 50; i++) { const r = seed(app); seeded.push(r); inputs[r.id] = { usedDate: '2026-12-02', billNo: 'CHK ' + i }; }
  const result = await app.wf.bulkUseCertificates(inputs);
  assert.equal(result.count, 50);
  assert.deepEqual(plain(result.errors), []);
  assert.equal(writes(app, 'certificates'), 1);
  assert.equal(writes(app, 'auditLog'), 1);
  assertScreenMatchesDatabase(app);
  const log = app.db.rows('auditLog');
  assert.equal(log.length, 50, 'every certificate has its audit entry');
  assert.equal(new Set(log.map(function (e) { return e.batchId; })).size, 1, 'shown as one batch in the audit log');
  seeded.forEach(function (r, i) {
    const e = log.find(function (x) { return x.certificateId === r.id; });
    assert.equal(e.action, 'USE');
    assert.equal(e.actor, app.CertApp.operator.get());
    assert.equal(e.before.status, 'ACTIVE');
    assert.equal(e.after.status, 'USED');
    assert.equal(e.after.billNo, 'CHK ' + i);
    assert.equal(cached(app, r.id).outletPostingAmountB, 55000);
  });
});

test('bulk issue of 30: two requests, and each new certificate has its audit entry', async function () {
  const app = loadWorkflowApp();
  const inputs = [];
  for (let i = 0; i < 30; i++) inputs.push(Object.assign({}, NEW_CERT, { certificateNo: 'SC8' + ('000' + i).slice(-4) }));
  const result = await app.wf.bulkIssueCertificates(inputs);
  assert.equal(result.createdIds.length, 30);
  assert.deepEqual(plain(result.failed), []);
  assert.equal(writes(app, 'certificates') + writes(app, 'auditLog'), 2);
  assert.equal(app.db.rows('auditLog').filter(function (e) { return e.action === 'ISSUE' && e.before === null && e.after.status === 'ACTIVE'; }).length, 30);
  assertScreenMatchesDatabase(app);

  await app.wf.undoLastAction();
  assert.equal(app.db.rows('certificates').length, 0, 'undo removes all of them');
  assertScreenMatchesDatabase(app);
});

test('bulk write-off of 40: three requests, a ledger entry and an audit entry for each', async function () {
  const app = loadWorkflowApp();
  const ids = [];
  for (let i = 0; i < 40; i++) ids.push(seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' }).id);
  const out = await app.wf.bulkRecognizeExpiry(ids, '2026-12-04');
  assert.equal(out.results.length, 40);
  assert.deepEqual(plain(out.errors), []);
  assert.equal(writes(app, 'certificates') + writes(app, 'miscRevenueEntries') + writes(app, 'auditLog'), 3);
  assert.equal(app.db.rows('miscRevenueEntries').filter(function (e) { return e.type === 'WRITE_OFF' && e.amount === 55000; }).length, 40);
  assert.equal(app.db.rows('auditLog').filter(function (e) { return e.action === 'EXPIRE_RECOGNIZE'; }).length, 40);
  assertScreenMatchesDatabase(app);

  await app.wf.undoLastAction();
  assert.equal(app.db.rows('miscRevenueEntries').length, 0, 'undo takes the ledger entries back out');
  assert.ok(app.CertApp.cache.certificates.every(function (r) { return r.status === 'ACTIVE'; }));
  assertScreenMatchesDatabase(app);
});

test('bulk grace use: a payout and a reversal for each certificate, with its own note', async function () {
  const app = loadWorkflowApp();
  const over = { issuedDate: '2025-01-10', expiryDate: '2026-01-09', status: 'EXPIRED_RECOGNIZED', usedDate: '2026-02-01', outletPostingAmountB: 0, arPostingAmountC: 55000 };
  const a = seed(app, over), b = seed(app, over);
  const byId = {}; byId[a.id] = { billNo: 'CHK 1' }; byId[b.id] = { billNo: 'CHK 2' };
  const out = await app.wf.bulkGraceUseExpired([a.id, b.id], { graceUseDate: '2026-12-05', byId: byId });
  assert.equal(out.results.length, 2);
  assert.equal(app.db.rows('miscRevenueEntries').length, 4);
  assert.equal(app.db.rows('miscRevenueEntries').reduce(function (s, e) { return s + e.amount; }, 0), 0, 'each payout is the amount of its reversal');
  assert.equal(cached(app, a.id).outletPostingAmountB, 49500);
  assert.equal(app.CertApp.calculationEngine.netMiscIncome(app.db.rows('miscRevenueEntries')), -99000, 'misc income goes down by what went back to revenue (2 x 49,500)');
  assert.equal(cached(app, a.id).billNo, 'CHK 1');
  assert.equal(cached(app, b.id).billNo, 'CHK 2');
  assert.equal(cached(app, a.id).status, 'GRACE_USED');
  assertScreenMatchesDatabase(app);
  await app.wf.undoLastAction();
  assert.equal(app.db.rows('miscRevenueEntries').length, 0);
  assertPutBack(app, a);
  assertScreenMatchesDatabase(app);
});

test('bulk use while the connection is down: nothing changes, every row is reported, nothing to undo', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  const inputs = {}; inputs[a.id] = { usedDate: '2026-12-02' }; inputs[b.id] = { usedDate: '2026-12-02' };
  app.db.failWhen(failingWrite('certificates'));
  const result = await app.wf.bulkUseCertificates(inputs);
  assert.equal(result.count, 0);
  assert.equal(result.errors.length, 2);
  assert.deepEqual(cached(app, a.id), a);
  assert.equal(app.db.rows('auditLog').length, 0);
  assert.equal(app.wf.getLastActionLabel(), null);
  assertScreenMatchesDatabase(app);

  app.db.failWhen(null);
  assert.equal((await app.wf.bulkUseCertificates(inputs)).count, 2, 'and it can simply be run again');
  assertScreenMatchesDatabase(app);
});

test('a large batch that loses the connection partway: what was stored shows as done, the rest is untouched and reported', async function () {
  const app = loadWorkflowApp();
  const inputs = {};
  for (let i = 0; i < 450; i++) inputs[seed(app).id] = { usedDate: '2026-12-02' };
  let certificateWrites = 0;
  app.db.failWhen(function (op, store) { return store === 'certificates' && op === 'putMany' && ++certificateWrites === 2; });
  const result = await app.wf.bulkUseCertificates(inputs);
  const used = app.CertApp.cache.certificates.filter(function (r) { return r.status === 'USED'; }).length;
  assert.ok(used > 0 && used < 450, 'part of it was stored');
  assert.equal(result.count, used);
  assert.equal(result.errors.length, 450 - used);
  assert.equal(app.db.rows('auditLog').length, used, 'only what was stored is in the audit log');
  assertScreenMatchesDatabase(app);

  app.db.failWhen(null);
  await app.wf.undoLastAction();
  assert.ok(app.CertApp.cache.certificates.every(function (r) { return r.status === 'ACTIVE'; }), 'undo puts back the part that was stored');
  assertScreenMatchesDatabase(app);
});

test('bulk write-off where the ledger could not be written: the certificates show as written off, it is reported, and undo puts them back', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' });
  app.db.failWhen(failingWrite('miscRevenueEntries'));
  const out = await app.wf.bulkRecognizeExpiry([a.id], '2026-12-04');
  assert.equal(out.results.length, 0);
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0], /network down/);
  assert.equal(cached(app, a.id).status, 'EXPIRED_RECOGNIZED');
  assert.equal(app.CertApp.cache.miscRevenue.length, 0);
  assertScreenMatchesDatabase(app);

  app.db.failWhen(null);
  await app.wf.undoLastAction();
  assertPutBack(app, a);
  assertScreenMatchesDatabase(app);
});

test('bulk edit of 20 rows: two requests, the note on every audit entry', async function () {
  const app = loadWorkflowApp();
  const patches = {};
  for (let i = 0; i < 20; i++) patches[seed(app, { needsReview: true }).id] = { paymentType: 'CASH' };
  const result = await app.wf.bulkCorrectRecords(patches, 'payment type fixed');
  assert.equal(result.count, 20);
  assert.equal(writes(app, 'certificates') + writes(app, 'auditLog'), 2);
  assert.ok(app.CertApp.cache.certificates.every(function (r) { return r.paymentType === 'CASH' && r.needsReview === false; }));
  assert.ok(app.db.rows('auditLog').every(function (e) { return e.action === 'CORRECT' && e.note === 'payment type fixed'; }));
  assertScreenMatchesDatabase(app);
});

test('bulk edit that renames two records to the same new number: the second is refused as a duplicate', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  const patches = {}; patches[a.id] = { certificateNo: 'SAME1' }; patches[b.id] = { certificateNo: 'SAME1' };
  const result = await app.wf.bulkCorrectRecords(patches);
  assert.equal(result.count, 1);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /SAME1/);
  assert.equal(app.CertApp.cache.certificates.filter(function (r) { return r.certificateNo === 'SAME1'; }).length, 1);
  assertScreenMatchesDatabase(app);
});

test('bulk edit of two records that share a number, without renaming them: both are saved', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { certificateNo: 'DUP7', needsReview: true }), b = seed(app, { certificateNo: 'DUP7', needsReview: true });
  const patches = {}; patches[a.id] = { certificateNo: 'DUP7', billNo: 'x' }; patches[b.id] = { certificateNo: 'DUP7', billNo: 'y' };
  const result = await app.wf.bulkCorrectRecords(patches);
  assert.equal(result.count, 2);
  assert.deepEqual(plain(result.errors), []);
  assertScreenMatchesDatabase(app);
});

test('bulk edit renaming a record away from its duplicate clears the review flag of the one left behind', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { certificateNo: 'DUP8', needsReview: true }), b = seed(app, { certificateNo: 'DUP8', needsReview: true });
  const patches = {}; patches[a.id] = { certificateNo: 'FIXED8' };
  await app.wf.bulkCorrectRecords(patches, 'typo');
  assert.equal(cached(app, a.id).certificateNo, 'FIXED8');
  assert.equal(cached(app, b.id).needsReview, false);
  assert.equal(new Set(app.db.rows('auditLog').map(function (e) { return e.batchId; })).size, 1, 'both entries belong to the one batch');
  assertScreenMatchesDatabase(app);
});

test('undo of a bulk use of 50: a few requests, every certificate back as it was', async function () {
  const app = loadWorkflowApp();
  const inputs = {}, before = [];
  for (let i = 0; i < 50; i++) { const r = seed(app); before.push(r); inputs[r.id] = { usedDate: '2026-12-02' }; }
  await app.wf.bulkUseCertificates(inputs);
  app.db.calls.length = 0;
  await app.wf.undoLastAction();
  assert.equal(writes(app, 'certificates'), 1);
  assert.equal(writes(app, 'auditLog'), 1);
  before.forEach(function (r) { assertPutBack(app, r); });
  assert.equal(app.db.rows('auditLog').filter(function (e) { return e.action === 'UNDO' && e.before.status === 'USED' && e.after.status === 'ACTIVE'; }).length, 50);
  assertScreenMatchesDatabase(app);
});

test('two batches running at once each keep their own audit batch', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  const one = {}; one[a.id] = { usedDate: '2026-12-02' };
  await Promise.all([app.wf.bulkUseCertificates(one), app.wf.bulkVoidCertificates([b.id], { reason: 'MISPRINT' })]);
  const log = app.db.rows('auditLog');
  assert.equal(log.length, 2);
  assert.notEqual(log[0].batchId, log[1].batchId);
  assert.ok(log[0].batchId && log[1].batchId);
  assertScreenMatchesDatabase(app);
});

test('bulk issue while the connection is down: nothing appears, and the same numbers can be issued afterwards', async function () {
  const app = loadWorkflowApp();
  const rows = ['SC90001', 'SC90002', 'SC90003'].map(function (no) { return Object.assign({}, NEW_CERT, { certificateNo: no }); });
  app.db.failWhen(failingWrite('certificates'));
  const failed = await app.wf.bulkIssueCertificates(rows);
  assert.equal(failed.createdIds.length, 0);
  assert.equal(failed.errors.length, 3);
  assert.equal(app.CertApp.cache.certificates.length, 0);

  app.db.failWhen(null);
  const ok = await app.wf.bulkIssueCertificates(rows);
  assert.equal(ok.createdIds.length, 3);
  assert.equal(ok.errors.length, 0);
  assertScreenMatchesDatabase(app);
});

test('bulk issue still refuses the same number twice in one batch', async function () {
  const app = loadWorkflowApp();
  const rows = ['SC90001', 'SC90001'].map(function (no) { return Object.assign({}, NEW_CERT, { certificateNo: no }); });
  const result = await app.wf.bulkIssueCertificates(rows);
  assert.equal(result.createdIds.length, 1);
  assert.equal(result.errors.length, 1);
  assert.equal(result.failed[0].index, 1, 'the second of the two is the one refused');
  assert.equal(result.failed[0].message, app.CertApp.i18n.t('cl.bulkIssue.duplicateCertNo', { certNo: 'SC90001' }), 'and it is called a duplicate, not "still saving"');
  assertScreenMatchesDatabase(app);
});

test('bulk refund with penalty: undo removes the penalty entries it created', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  await app.wf.bulkVoidCertificates([a.id, b.id], { reason: 'REFUND', refundDate: '2026-12-03', applyPenalty: true });
  assert.equal(app.db.rows('miscRevenueEntries').length, 2);
  assertScreenMatchesDatabase(app);
  await app.wf.undoLastAction();
  assert.equal(app.db.rows('miscRevenueEntries').length, 0);
  assertPutBack(app, a);
  assertScreenMatchesDatabase(app);
});

// ---------- undo ----------

test('undo that could not be saved: the screen keeps the current state and undo can be tried again', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  const inputs = {}; inputs[a.id] = { usedDate: '2026-12-02' };
  await app.wf.bulkUseCertificates(inputs);
  const used = cached(app, a.id);

  app.db.failWhen(failingWrite('certificates'));
  await assert.rejects(app.wf.undoLastAction(), /network down/);
  assert.deepEqual(cached(app, a.id), used);
  assertScreenMatchesDatabase(app);
  assert.ok(app.wf.getLastActionLabel(), 'the undo is still offered');

  app.db.failWhen(null);
  await app.wf.undoLastAction();
  assertPutBack(app, a);
  assertScreenMatchesDatabase(app);
});

test('undo of an issue that could not be deleted: the certificate stays on screen', async function () {
  const app = loadWorkflowApp();
  await app.wf.bulkIssueCertificates([NEW_CERT]);
  app.db.failWhen(failing('removeMany', 'certificates'));
  await assert.rejects(app.wf.undoLastAction(), /network down/);
  assert.equal(app.CertApp.cache.certificates.length, 1);
  assertScreenMatchesDatabase(app);
});

// ---------- maintenance tools ----------

test('flagging duplicate numbers that could not be saved: no flag shows on screen', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { certificateNo: 'DUP1' }), b = seed(app, { certificateNo: 'DUP1' });
  app.db.failWhen(failingWrite('certificates'));
  await assert.rejects(app.wf.flagDuplicateCertificateNumbers(), /network down/);
  assert.deepEqual(cached(app, a.id), a);
  assert.deepEqual(cached(app, b.id), b);
  assertScreenMatchesDatabase(app);
});

test('flagging duplicate numbers marks both records on screen and in the database', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { certificateNo: 'DUP1' }), b = seed(app, { certificateNo: 'DUP1' });
  seed(app);
  const result = await app.wf.flagDuplicateCertificateNumbers();
  assert.equal(result.count, 2);
  assert.equal(cached(app, a.id).needsReview, true);
  assert.equal(cached(app, b.id).needsReview, true);
  assertScreenMatchesDatabase(app);
});

test('status repair that could not be saved: the records keep their status on screen', async function () {
  const app = loadWorkflowApp();
  // stored as a plain use, but really a grace use: written off first, then used after expiry
  const a = seed(app, { status: 'USED', issuedDate: '2025-01-10', expiryDate: '2026-01-09', usedDate: '2026-03-01', outletPostingAmountB: 49500, arPostingAmountC: 5500 });
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo });
  app.db.failWhen(failingWrite('certificates'));
  const found = app.CertApp.integrityCheck.scanMisclassifiedUses();
  await assert.rejects(app.wf.reclassifyMisimportedExpiries(found, 'checked'), /network down/);
  assert.deepEqual(cached(app, a.id), a);
  assertScreenMatchesDatabase(app);

  app.db.failWhen(null);
  const result = await app.wf.reclassifyMisimportedExpiries(found, 'checked');
  assert.equal(result.count, 1);
  assert.equal(cached(app, a.id).status, 'GRACE_USED');
  assertScreenMatchesDatabase(app);
});

// 잘못 분류된 만료건 확인: what the review dialog lists, and that only the ticked rows change.
// A late use (만료 후 사용) goes straight from ACTIVE to USED and that is right; only a certificate
// that had been written off to misc income first (잡이익 전환) is a grace use (잡이익 환원).
const LATE_USE = { status: 'USED', issuedDate: '2025-01-10', expiryDate: '2026-01-09', usedDate: '2026-03-01', outletPostingAmountB: 49500, arPostingAmountC: 5500 };

test('the status review lists why each certificate was picked, and changes nothing by itself', async function () {
  const app = loadWorkflowApp();
  seed(app, LATE_USE);   // never written off: its USED status is right, so it is not listed
  const writtenOff = seed(app, LATE_USE);
  seedMisc(app, { certificateId: writtenOff.id });
  seed(app, Object.assign({}, LATE_USE, { status: 'GRACE_USED' }));   // from the old Excel ledger: no write-off entry, left as it is
  const inTime = seed(app, Object.assign({}, LATE_USE, { status: 'GRACE_USED', usedDate: '2025-12-01' }));
  const noMisc = seed(app, Object.assign({}, LATE_USE, { status: 'GRACE_USED', outletPostingAmountB: 55000, arPostingAmountC: 0 }));
  const redeemed = seed(app, { status: 'EXPIRED_RECOGNIZED', issuedDate: '2025-01-10', expiryDate: '2026-01-09', usedDate: '2025-12-01', outletPostingAmountB: 55000, billNo: 'CHK7758514' });
  seed(app, { status: 'EXPIRED_RECOGNIZED', usedDate: '2025-12-31', outletPostingAmountB: 0, arPostingAmountC: 55000 });
  seed(app);
  const byId = {};
  app.CertApp.integrityCheck.scanMisclassifiedUses().forEach(function (i) { byId[i.record.id] = [i.to, i.reason]; });
  assert.deepEqual(byId, {
    [writtenOff.id]: ['GRACE_USED', 'writtenOff'],
    [inTime.id]: ['USED', 'inTime'],
    [noMisc.id]: ['USED', 'noMisc'],
    [redeemed.id]: ['USED', 'redeemed']
  });
  assert.equal(app.db.calls.filter(function (c) { return /^(put|remove)/.test(c.op); }).length, 0);
});

test('only the certificates chosen in the status review change, with the reason typed there', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, LATE_USE), b = seed(app, LATE_USE);
  [a, b].forEach(function (r) { seedMisc(app, { certificateId: r.id, certificateNo: r.certificateNo }); });
  const chosen = app.CertApp.integrityCheck.scanMisclassifiedUses().filter(function (i) { return i.record.id === b.id; });
  const result = await app.wf.reclassifyMisimportedExpiries(chosen, 'checked with outlet');
  assert.equal(result.count, 1);
  assert.deepEqual(cached(app, a.id), a);
  assert.equal(cached(app, b.id).status, 'GRACE_USED');
  assert.deepEqual(app.db.rows('auditLog').map(function (e) { return [e.certificateId, e.note]; }), [[b.id, 'checked with outlet']]);
  assertScreenMatchesDatabase(app);
});

test('a certificate that changed while it was being reviewed is refused', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, LATE_USE);
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo });
  const chosen = app.CertApp.integrityCheck.scanMisclassifiedUses();
  await app.wf.correctRecord(a.id, { arPostingAmountC: 0, outletPostingAmountB: 55000 }, 'fixed by hand');
  await assert.rejects(app.wf.reclassifyMisimportedExpiries(chosen, 'checked'), new RegExp(a.certificateNo));
  assert.equal(cached(app, a.id).status, 'USED');
  assertScreenMatchesDatabase(app);
});

test('a change saved while a newer copy arrived from another PC does not duplicate the record', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  // the realtime handler swaps in the server's copy of the same row (a new object, same id)
  const i = app.CertApp.cache.certificates.findIndex(function (r) { return r.id === a.id; });
  app.CertApp.cache.certificates[i] = JSON.parse(JSON.stringify(a));
  await app.wf.useCertificate(a.id, { usedDate: '2026-12-02' });
  assert.equal(app.CertApp.cache.certificates.length, 1);
  assertScreenMatchesDatabase(app);
});

test('renaming a number away from its duplicate clears the review flag of the one left behind', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { certificateNo: 'DUP1', needsReview: true }), b = seed(app, { certificateNo: 'DUP1', needsReview: true });
  await app.wf.correctRecord(a.id, { certificateNo: 'FIXED1' }, 'typo');
  assert.equal(cached(app, a.id).certificateNo, 'FIXED1');
  assert.equal(cached(app, b.id).needsReview, false);
  assertScreenMatchesDatabase(app);
});

// ---------- the same thing asked twice at once ----------
// A change only shows on screen once it is saved, so a second request made in the meantime (a
// double click, or the same batch started again while the first is still running) sees the
// certificate untouched. It must still be saved only once.

function settled(promises) { return Promise.allSettled(promises.map(function (p) { return run(function () { return p(); }); })); }
function countOk(results) { return results.filter(function (r) { return r.status === 'fulfilled'; }).length; }

test('the same number issued twice at once: one certificate is stored', async function () {
  const app = loadWorkflowApp();
  const results = await settled([
    function () { return app.wf.issueCertificate(NEW_CERT); },
    function () { return app.wf.issueCertificate(NEW_CERT); }
  ]);
  assert.equal(countOk(results), 1);
  assert.equal(app.db.rows('certificates').length, 1);
  assert.equal(app.db.rows('auditLog').length, 1);
  assertScreenMatchesDatabase(app);
});

test('"register all" pressed twice: every number is issued once', async function () {
  const app = loadWorkflowApp();
  const inputs = ['SC90011', 'SC90012', 'SC90013'].map(function (no) { return Object.assign({}, NEW_CERT, { certificateNo: no }); });
  const both = await Promise.all([app.wf.bulkIssueCertificates(inputs), app.wf.bulkIssueCertificates(inputs)]);
  assert.equal(both[0].createdIds.length + both[1].createdIds.length, 3);
  assert.deepEqual(app.db.rows('certificates').map(function (r) { return r.certificateNo; }).sort(), ['SC90011', 'SC90012', 'SC90013']);
  assert.equal(app.db.rows('auditLog').length, 3);
  assertScreenMatchesDatabase(app);
});

test('the same certificate used twice at once: saved once, logged once', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  const results = await settled([
    function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-02' }); },
    function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-02' }); }
  ]);
  assert.equal(countOk(results), 1);
  // the refusal says which certificate, so it can be found in a batch's error list
  assert.match(results[1].reason.message, new RegExp(a.certificateNo));
  assert.equal(app.db.rows('auditLog').length, 1);
  assert.equal(cached(app, a.id).status, 'USED');
  assertScreenMatchesDatabase(app);
});

test('the same refund asked twice at once: one penalty in the misc income ledger', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  const refund = { reason: 'REFUND', refundDate: '2026-12-03', applyPenalty: true };
  const results = await settled([
    function () { return app.wf.voidCertificate(a.id, refund); },
    function () { return app.wf.voidCertificate(a.id, refund); }
  ]);
  assert.equal(countOk(results), 1);
  assert.equal(app.db.rows('miscRevenueEntries').length, 1);
  assert.equal(app.db.rows('auditLog').length, 1);
  assertScreenMatchesDatabase(app);
});

test('the same write-off run twice at once: one entry in the misc income ledger', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' });
  const both = await Promise.all([app.wf.bulkRecognizeExpiry([a.id], '2026-12-04'), app.wf.bulkRecognizeExpiry([a.id], '2026-12-04')]);
  assert.equal(both[0].errors.length + both[1].errors.length, 1);
  assert.equal(app.db.rows('miscRevenueEntries').length, 1);
  assert.equal(app.db.rows('auditLog').length, 1);
  assertScreenMatchesDatabase(app);
});

test('the same delete asked twice at once: logged once per certificate', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  const results = await settled([
    function () { return app.wf.deleteRecords([a.id, b.id]); },
    function () { return app.wf.deleteRecords([a.id, b.id]); }
  ]);
  assert.equal(countOk(results), 1);
  assert.equal(app.db.rows('certificates').length, 0);
  assert.equal(app.db.rows('auditLog').length, 2);
  assertScreenMatchesDatabase(app);
});

test('a use and a delete of the same certificate at once: it does not come back after the delete', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  const results = await settled([
    function () { return app.wf.deleteRecords([a.id]); },
    function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-02' }); }
  ]);
  assert.equal(countOk(results), 1);
  assert.equal(app.db.rows('certificates').length, 0);
  assertScreenMatchesDatabase(app);
});

test('once a save has finished or failed, the certificate can be changed again', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  app.db.failWhen(failing('put', 'certificates'));
  await assert.rejects(run(function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-02' }); }), /network down/);
  app.db.failWhen(null);
  await app.wf.useCertificate(a.id, { usedDate: '2026-12-02' });
  await app.wf.deleteRecords([a.id]);
  assert.equal(app.db.rows('certificates').length, 0);
  assertScreenMatchesDatabase(app);
});

// ---------- what the issue form needs to keep the rows that failed ----------

test('bulk issue where one row is not allowed: the result says which row, so the form can keep exactly that one', async function () {
  const app = loadWorkflowApp();
  const inputs = ['SC90021', 'SC90022', 'SC90023'].map(function (no) { return Object.assign({}, NEW_CERT, { certificateNo: no }); });
  inputs[1].amountA = 0;
  const result = await app.wf.bulkIssueCertificates(inputs);
  assert.equal(result.createdIds.length, 2);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].index, 1);
  assert.equal(result.failed[0].certificateNo, 'SC90022');
  assert.deepEqual(plain(result.errors), ['SC90022: ' + result.failed[0].message]);
  assertScreenMatchesDatabase(app);

  // the row that failed can be sent again on its own once it is fixed
  inputs[1].amountA = 55000;
  const again = await app.wf.bulkIssueCertificates([inputs[1]]);
  assert.deepEqual(plain(again.failed), []);
  assert.equal(app.db.rows('certificates').length, 3);
  assertScreenMatchesDatabase(app);
});

test('bulk issue while the connection is down: every row comes back with its place in the form', async function () {
  const app = loadWorkflowApp();
  const inputs = ['SC90041', 'SC90042'].map(function (no) { return Object.assign({}, NEW_CERT, { certificateNo: no }); });
  app.db.failWhen(failingWrite('certificates'));
  const result = await app.wf.bulkIssueCertificates(inputs);
  assert.deepEqual(plain(result.failed), [
    { index: 0, certificateNo: 'SC90041', message: 'network down' },
    { index: 1, certificateNo: 'SC90042', message: 'network down' }
  ]);
  assert.equal(app.wf.getLastActionLabel(), null);
  assertScreenMatchesDatabase(app);
});

test('bulk issue with a number that already exists: that row is reported, the others are issued', async function () {
  const app = loadWorkflowApp();
  const existing = seed(app);
  const inputs = [existing.certificateNo, 'SC90031'].map(function (no) { return Object.assign({}, NEW_CERT, { certificateNo: no }); });
  const result = await app.wf.bulkIssueCertificates(inputs);
  assert.equal(result.createdIds.length, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].index, 0);
  assert.match(result.failed[0].message, new RegExp(existing.certificateNo));
  assertScreenMatchesDatabase(app);
});

// ---------- 전체 초기화 ----------

function seedLedgerForReset(app) {
  const a = seed(app), b = seed(app, { status: 'EXPIRED_RECOGNIZED' });
  seedMisc(app, { certificateId: b.id, certificateNo: b.certificateNo });
  app.db.stores.importBatches.set('batch-1', { id: 'batch-1', fileName: 'ledger.xlsx', recordIds: [a.id, b.id] });
  app.db.stores.auditLog.set('old-1', { id: 'old-1', action: 'ISSUE', certificateId: a.id, certificateNo: a.certificateNo, ts: '2026-11-01T00:00:00.000Z' });
  app.db.stores.meta.set('backupSettings', { key: 'backupSettings', value: { time: '13:00' } });
  return { a: a, b: b };
}

test('full reset: certificates, ledger entries and import history go; the audit log and the settings stay', async function () {
  const app = loadWorkflowApp();
  seedLedgerForReset(app);
  const result = await app.wf.resetAllData();
  assert.deepEqual(plain(result), { certificates: 2, miscRevenue: 1 });
  assertScreenMatchesDatabase(app);
  assert.equal(app.CertApp.cache.certificates.length, 0);
  assert.equal(app.CertApp.cache.miscRevenue.length, 0);
  assert.equal(app.db.rows('importBatches').length, 0);
  assert.equal(app.db.rows('meta').length, 1, 'settings are kept');
  const log = app.db.rows('auditLog');
  assert.ok(log.some(function (e) { return e.id === 'old-1'; }), 'earlier audit entries are kept');
  const entry = log.find(function (e) { return e.action === 'RESET_ALL'; });
  assert.ok(entry, 'the reset itself is in the audit log');
  assert.equal(entry.actor, app.CertApp.operator.get());
  assert.match(entry.note, /2/);
  assert.equal(log.length, 2);
});

test('full reset that could not start: nothing disappears from screen, and nothing is logged', async function () {
  const app = loadWorkflowApp();
  seedLedgerForReset(app);
  app.db.failWhen(failing('clear', 'miscRevenueEntries'));
  await assert.rejects(run(function () { return app.wf.resetAllData(); }), /network down/);
  assertScreenMatchesDatabase(app);
  assert.equal(app.CertApp.cache.certificates.length, 2);
  assert.equal(app.CertApp.cache.miscRevenue.length, 1);
  assert.equal(app.db.rows('auditLog').length, 1);
});

test('full reset that stopped halfway: the screen shows exactly what is left, and it can be run again', async function () {
  const app = loadWorkflowApp();
  seedLedgerForReset(app);
  app.db.failWhen(failing('clear', 'certificates'));
  await assert.rejects(run(function () { return app.wf.resetAllData(); }), /network down/);
  assertScreenMatchesDatabase(app);
  assert.equal(app.CertApp.cache.certificates.length, 2, 'the certificates are still listed');
  app.db.failWhen(null);
  await app.wf.resetAllData();
  assertScreenMatchesDatabase(app);
  assert.equal(app.CertApp.cache.certificates.length, 0);
});

test('full reset while another save is on its way is refused', async function () {
  const app = loadWorkflowApp();
  const s = seedLedgerForReset(app);
  const use = app.wf.useCertificate(s.a.id, { usedDate: '2026-12-01' });
  await assert.rejects(run(function () { return app.wf.resetAllData(); }));
  await use;
  assertScreenMatchesDatabase(app);
  assert.equal(app.CertApp.cache.certificates.length, 2, 'nothing was deleted');
});

test('full reset leaves nothing to undo', async function () {
  const app = loadWorkflowApp();
  const s = seedLedgerForReset(app);
  const inputs = {};
  inputs[s.a.id] = { usedDate: '2026-12-01' };
  await app.wf.bulkUseCertificates(inputs);
  assert.ok(app.wf.getLastActionLabel());
  await app.wf.resetAllData();
  assert.equal(app.wf.getLastActionLabel(), null);
});

// ---------- importing a file, and deleting many ----------

function importRun(n) {
  const records = [];
  for (let i = 0; i < n; i++) {
    records.push({
      id: 'imp-' + i, category: 'GC_100000', certificateNo: 'CG' + ('00000' + i).slice(-6), issuedDate: '2024-01-01', expiryDate: '2028-12-31',
      status: 'ACTIVE', amountA: 100000, needsReview: false, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z'
    });
  }
  const report = { id: 'batch-9', fileName: 'ledger.xlsx', importedAt: '2026-12-15T00:00:00.000Z', rowsRead: n, rowsImported: n, rowsFlaggedNeedsReview: 0, warnings: [], recordIds: records.map(function (r) { return r.id; }) };
  return { records: records, report: report };
}

test('import of 1,200 rows: stored, listed in the history, on screen, and logged as one batch in one request', async function () {
  const app = loadWorkflowApp();
  const existing = seed(app);
  const run1 = importRun(1200);
  await app.wf.saveImport(run1.records, run1.report);
  assert.equal(app.CertApp.cache.certificates.length, 1201);
  assert.ok(cached(app, existing.id), 'what was there before is still there');
  assertScreenMatchesDatabase(app);
  assert.equal(app.db.rows('importBatches').length, 1);
  const log = app.db.rows('auditLog');
  assert.equal(log.length, 1200);
  assert.ok(log.every(function (e) { return e.action === 'IMPORT' && e.before === null && e.after.status === 'ACTIVE' && e.actor === app.CertApp.operator.get(); }));
  assert.equal(new Set(log.map(function (e) { return e.batchId; })).size, 1);
  assert.equal(writes(app, 'auditLog'), 1, 'not one request per row');
});

test('import that could not store its certificates: nothing on screen, and no entry left in the history', async function () {
  const app = loadWorkflowApp();
  const run1 = importRun(5);
  app.db.failWhen(failingWrite('certificates'));
  await assert.rejects(app.wf.saveImport(run1.records, run1.report), /network down/);
  assert.equal(app.CertApp.cache.certificates.length, 0);
  assert.equal(app.db.rows('importBatches').length, 0);
  assert.equal(app.db.rows('auditLog').length, 0);
  assertScreenMatchesDatabase(app);
});

test('import that stopped partway: the part that arrived is on screen, and the history entry is there to take it back', async function () {
  const app = loadWorkflowApp();
  const run1 = importRun(6);
  // the certificate request "half arrives": three rows are stored, then the connection drops
  const realPutMany = app.db.putMany;
  app.db.putMany = function (store, recs) {
    if (store !== 'certificates') return realPutMany(store, recs);
    return realPutMany(store, recs.slice(0, 3)).then(function () { throw new Error('network down'); });
  };
  await assert.rejects(app.wf.saveImport(run1.records, run1.report), /network down/);
  app.db.putMany = realPutMany;
  assert.equal(app.CertApp.cache.certificates.length, 3, 'the screen shows what the database has');
  assertScreenMatchesDatabase(app);
  assert.equal(app.db.rows('importBatches').length, 1);

  assert.equal(await app.wf.undoImportBatch('batch-9'), 6);
  assert.equal(app.CertApp.cache.certificates.length, 0, 'and taking the import back removes the part that arrived');
  assert.equal(app.db.rows('importBatches').length, 0);
  assertScreenMatchesDatabase(app);
});

test('import whose audit entries could not be written: the certificates are on screen and the failure is reported', async function () {
  const app = loadWorkflowApp();
  const run1 = importRun(4);
  app.db.failWhen(failingWrite('auditLog'));
  await assert.rejects(app.wf.saveImport(run1.records, run1.report), /network down/);
  assert.equal(app.CertApp.cache.certificates.length, 4);
  assert.equal(app.db.rows('importBatches').length, 1);
  assertScreenMatchesDatabase(app);
});

test('delete of 600 certificates: their audit entries go out in one request, as one batch', async function () {
  const app = loadWorkflowApp();
  const ids = [];
  for (let i = 0; i < 600; i++) ids.push(seed(app).id);
  await app.wf.deleteRecords(ids);
  assert.equal(app.CertApp.cache.certificates.length, 0);
  assertScreenMatchesDatabase(app);
  const log = app.db.rows('auditLog');
  assert.equal(log.length, 600);
  assert.ok(log.every(function (e) { return e.action === 'DELETE' && e.after === null && e.before.status === 'ACTIVE'; }));
  assert.equal(new Set(log.map(function (e) { return e.batchId; })).size, 1);
  assert.equal(writes(app, 'auditLog'), 1);
});

// ---------- another PC changed it first ----------
// A save is built on the copy this PC holds. If another PC has changed, deleted or issued the
// same certificate in the meantime and this PC has not heard of it yet (it was disconnected, or
// the two saves are seconds apart), saving anyway would silently wipe out the other change. So
// right before writing, the stored copy is compared with the one the change was built on.

// What another PC did: the database changes, this PC's screen does not (yet).
function elsewhere(app, id, over) {
  const stored = app.db.stores.certificates.get(id);
  const next = Object.assign({}, stored, over, { updatedAt: '2026-12-14T09:00:00.000Z' });
  app.db.stores.certificates.set(id, next);
  return plain(next);
}

test('use of a certificate another PC changed first: refused, nothing written, and the screen now shows their version', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  const theirs = elsewhere(app, a.id, { status: 'VOID', voidReason: 'MISPRINT' });
  await assert.rejects(run(function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-15' }); }), new RegExp(a.certificateNo));
  assert.deepEqual(cached(app, a.id), theirs);
  assert.equal(writes(app, 'certificates'), 0);
  assert.equal(app.db.rows('auditLog').length, 0);
  assertScreenMatchesDatabase(app);
});

test('use of a certificate another PC deleted: refused, and it leaves the screen', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  app.db.stores.certificates.delete(a.id);
  await assert.rejects(run(function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-15' }); }), new RegExp(a.certificateNo));
  assert.equal(cached(app, a.id), undefined);
  assert.ok(cached(app, b.id));
  assertScreenMatchesDatabase(app);
});

test('bulk use where one certificate was changed elsewhere: that one is reported, the others are used', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app), c = seed(app);
  const theirs = elsewhere(app, b.id, { billNo: 'their note' });
  const inputs = {};
  [a, b, c].forEach(function (r) { inputs[r.id] = { usedDate: '2026-12-15' }; });
  const result = await app.wf.bulkUseCertificates(inputs);
  assert.equal(result.count, 2);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], new RegExp(b.certificateNo));
  assert.deepEqual(cached(app, b.id), theirs, 'their change is kept, and now on this screen');
  assert.equal(cached(app, a.id).status, 'USED');
  assert.equal(cached(app, c.id).status, 'USED');
  assertScreenMatchesDatabase(app);

  await app.wf.undoLastAction();
  assert.deepEqual(cached(app, b.id), theirs, 'the undo leaves it alone too');
  assertScreenMatchesDatabase(app);
});

test('issue of a number another PC issued a moment ago: refused as a duplicate, and their certificate appears', async function () {
  const app = loadWorkflowApp();
  const theirs = { id: 'their-1', category: 'SC_PULSE8', certificateNo: 'SC90001', status: 'ACTIVE', amountA: 55000, issuedDate: '2026-12-15', expiryDate: '2027-12-14', updatedAt: '2026-12-15T01:00:00.000Z' };
  app.db.stores.certificates.set(theirs.id, theirs);   // stored, but this PC has not heard of it
  const result = await app.wf.bulkIssueCertificates([NEW_CERT, Object.assign({}, NEW_CERT, { certificateNo: 'SC90002' })]);
  assert.equal(result.createdIds.length, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].message, app.CertApp.i18n.t('cl.bulkIssue.duplicateCertNo', { certNo: 'SC90001' }));
  assert.equal(app.db.rows('certificates').filter(function (r) { return r.certificateNo === 'SC90001'; }).length, 1, 'the number exists once');
  assert.deepEqual(cached(app, 'their-1'), theirs);
  assertScreenMatchesDatabase(app);
});

test('rename to a number that another PC just took: refused', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  app.db.stores.certificates.set('their-2', { id: 'their-2', certificateNo: 'TAKEN1', status: 'ACTIVE', updatedAt: '2026-12-15T01:00:00.000Z' });
  await assert.rejects(run(function () { return app.wf.correctRecord(a.id, { certificateNo: 'TAKEN1' }); }), /TAKEN1/);
  assert.equal(cached(app, a.id).certificateNo, a.certificateNo);
  assertScreenMatchesDatabase(app);
});

test('expiry extension of a certificate another PC changed first: refused', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' });
  const theirs = elsewhere(app, a.id, { status: 'USED', usedDate: '2026-12-14' });
  await assert.rejects(app.wf.extendExpiry(a.id, { newExpiryDate: '2099-01-01', approvalNo: 'M-1' }), new RegExp(a.certificateNo));
  assert.deepEqual(cached(app, a.id), theirs);
  assert.equal(app.wf.getLastActionLabel(), null);
  assertScreenMatchesDatabase(app);
});

test('when the stored copy cannot be read, nothing is saved', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  app.db.failWhen(failing('getMany', 'certificates'));
  await assert.rejects(run(function () { return app.wf.useCertificate(a.id, { usedDate: '2026-12-15' }); }), /network down/);
  const inputs = {}; inputs[a.id] = { usedDate: '2026-12-15' };
  const result = await app.wf.bulkUseCertificates(inputs);
  assert.equal(result.count, 0);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(cached(app, a.id), a);
  assert.equal(writes(app, 'certificates'), 0);
  assertScreenMatchesDatabase(app);
});

test('a save followed by another on the same certificate is not mistaken for a conflict', async function () {
  const app = loadWorkflowApp();
  await app.wf.bulkIssueCertificates([NEW_CERT]);
  const id = app.CertApp.cache.certificates[0].id;
  await app.wf.correctRecord(id, { billNo: 'note' });
  const inputs = {}; inputs[id] = { usedDate: '2026-12-15' };
  assert.equal((await app.wf.bulkUseCertificates(inputs)).count, 1);
  await app.wf.undoLastAction();
  assert.equal((await app.wf.bulkVoidCertificates([id], { reason: 'MISPRINT' })).count, 1);
  assertScreenMatchesDatabase(app);
});

test('undo after another PC changed one of the certificates: refused as a whole, and their change stays', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  const inputs = {}; inputs[a.id] = { usedDate: '2026-12-15' }; inputs[b.id] = { usedDate: '2026-12-15' };
  await app.wf.bulkUseCertificates(inputs);
  const mine = cached(app, a.id);
  // somebody edits b after this PC's bulk use — and this PC has seen it (realtime), so its screen is current
  const theirs = elsewhere(app, b.id, { billNo: 'edited after the use' });
  app.CertApp.cache.certificates[app.CertApp.cache.certificates.findIndex(function (r) { return r.id === b.id; })] = plain(theirs);
  const before = writes(app, 'certificates');
  await assert.rejects(app.wf.undoLastAction(), new RegExp(b.certificateNo));
  assert.equal(writes(app, 'certificates'), before, 'nothing was written');
  assert.deepEqual(cached(app, a.id), mine);
  assert.deepEqual(cached(app, b.id), theirs);
  assert.ok(app.wf.getLastActionLabel(), 'the undo bar stays, to be dismissed');
  assertScreenMatchesDatabase(app);
});

test('undo of an issue after one of the new certificates was used elsewhere: refused, nothing deleted', async function () {
  const app = loadWorkflowApp();
  const result = await app.wf.bulkIssueCertificates([NEW_CERT, Object.assign({}, NEW_CERT, { certificateNo: 'SC90002' })]);
  elsewhere(app, result.createdIds[0], { status: 'USED', usedDate: '2026-12-15' });
  await assert.rejects(app.wf.undoLastAction(), /SC90001/);
  assert.equal(app.db.rows('certificates').length, 2);
  assert.equal(app.CertApp.cache.certificates.find(function (r) { return r.id === result.createdIds[0]; }).status, 'USED', 'and their use is now on this screen');
  assertScreenMatchesDatabase(app);
});

test('undo of a delete still restores the certificates and their ledger entries', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { status: 'EXPIRED_RECOGNIZED' });
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo });
  await app.wf.bulkDeleteRecords([a.id]);
  assert.equal(app.db.rows('certificates').length, 0);
  await app.wf.undoLastAction();
  assertPutBack(app, a);
  assert.equal(app.db.rows('miscRevenueEntries').length, 1);
  assertScreenMatchesDatabase(app);
});

test('an undo that was interrupted partway can be run again and then finishes', async function () {
  const app = loadWorkflowApp();
  const inputs = {};
  for (let i = 0; i < 450; i++) inputs[seed(app).id] = { usedDate: '2026-12-15' };
  await app.wf.bulkUseCertificates(inputs);
  let certificateWrites = 0;
  app.db.failWhen(function (op, store) { return store === 'certificates' && op === 'putMany' && ++certificateWrites === 2; });
  await assert.rejects(app.wf.undoLastAction(), /network down/);
  const back = app.CertApp.cache.certificates.filter(function (r) { return r.status === 'ACTIVE'; }).length;
  assert.ok(back > 0 && back < 450, 'part of it was put back');
  assertScreenMatchesDatabase(app);

  app.db.failWhen(null);
  await app.wf.undoLastAction();
  assert.ok(app.CertApp.cache.certificates.every(function (r) { return r.status === 'ACTIVE'; }));
  assertScreenMatchesDatabase(app);
});

// ---------- a grace use whose ledger entries did not arrive ----------
// A grace use stores the certificate first and its payout/reversal pair right after. When the
// connection drops in between, the certificate reads "grace used" with nothing in the ledger.
// The ledger sync has to be able to put that right.

// A certificate that was written off (with its entry in the ledger), then grace-used while the
// ledger could not be written.
async function graceUseWithoutLedger(app) {
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09', status: 'EXPIRED_RECOGNIZED', usedDate: '2026-02-01', outletPostingAmountB: 0, arPostingAmountC: 55000 });
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo, type: 'WRITE_OFF', amount: 55000, entryDate: '2026-02-01' });
  app.db.failWhen(failingWrite('miscRevenueEntries'));
  await assert.rejects(run(function () { return app.wf.graceUseExpired(a.id, { graceUseDate: '2026-12-05' }); }), /network down/);
  app.db.failWhen(null);
  assert.equal(cached(app, a.id).status, 'GRACE_USED');
  return a;
}
function ledgerOfCert(app, id) {
  return app.db.rows('miscRevenueEntries').filter(function (e) { return e.certificateId === id; })
    .map(function (e) { return e.type + ' ' + e.entryDate + ' ' + e.amount; }).sort();
}

test('grace use saved without its ledger entries: the ledger sync adds the payout and the reversal', async function () {
  const app = loadWorkflowApp();
  const a = await graceUseWithoutLedger(app);
  const missing = plain(app.wf.findMissingMiscEntries());
  assert.deepEqual(missing.map(function (e) { return e.type; }).sort(), ['GRACE_USE_PAYOUT', 'GRACE_USE_REVERSAL']);

  const result = await app.wf.syncMiscRevenueLedger();
  assert.equal(result.created, 2);
  assert.deepEqual(ledgerOfCert(app, a.id), ['GRACE_USE_PAYOUT 2026-12-05 49500', 'GRACE_USE_REVERSAL 2026-12-05 -49500', 'WRITE_OFF 2026-02-01 55000']);
  app.db.rows('miscRevenueEntries').forEach(function (e) {
    assert.equal(e.certificateNo, a.certificateNo);
    assert.equal(e.category, a.category);
  });
  assertScreenMatchesDatabase(app);

  // nothing left to add, and a second run adds nothing
  assert.equal(app.wf.findMissingMiscEntries().length, 0);
  assert.equal((await app.wf.syncMiscRevenueLedger()).created, 0);
  assert.equal(app.db.rows('miscRevenueEntries').length, 3);
});

test('ledger sync of a grace use can be undone: the pair goes, the write-off stays', async function () {
  const app = loadWorkflowApp();
  const a = await graceUseWithoutLedger(app);
  await app.wf.syncMiscRevenueLedger();
  await app.wf.undoLastAction();
  assert.deepEqual(ledgerOfCert(app, a.id), ['WRITE_OFF 2026-02-01 55000']);
  assertScreenMatchesDatabase(app);
});

test('a grace use with its pair already in the ledger is not given a second one', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09', status: 'EXPIRED_RECOGNIZED', usedDate: '2026-02-01', outletPostingAmountB: 0, arPostingAmountC: 55000 });
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo, type: 'WRITE_OFF', amount: 55000 });
  await app.wf.graceUseExpired(a.id, { graceUseDate: '2026-12-05' });
  assert.equal(app.wf.findMissingMiscEntries().length, 0);
  assert.equal((await app.wf.syncMiscRevenueLedger()).created, 0);
  assert.equal(app.db.rows('miscRevenueEntries').length, 3);
});

test('a certificate imported as already grace-used (no write-off in the ledger) is left as it is', async function () {
  const app = loadWorkflowApp();
  // the old Excel ledger only carries the end result: 90% revenue, 10% misc income
  seed(app, { status: 'GRACE_USED', usedDate: '2023-11-17', graceUseDate: '2023-11-17', outletPostingAmountB: 49500, arPostingAmountC: 5500, sourceRowRef: 'Pulse8!R12' });
  assert.equal(app.wf.findMissingMiscEntries().length, 0);
  assert.equal((await app.wf.syncMiscRevenueLedger()).created, 0);
  assert.equal(app.db.rows('miscRevenueEntries').length, 0);
});

test('ledger sync adds write-offs, refund penalties and grace pairs in one go, each with its own amount and date', async function () {
  const app = loadWorkflowApp();
  const g = await graceUseWithoutLedger(app);
  const w = seed(app, { status: 'EXPIRED_RECOGNIZED', usedDate: '2025-12-31', miscRevPostingDate: '2025-12-31', outletPostingAmountB: 0, arPostingAmountC: 55000 });
  const p = seed(app, { status: 'VOID', voidReason: 'REFUND', refundDate: '2026-03-02', refundAmount: 49500, arPostingAmountC: 5500 });
  assert.equal(app.wf.findMissingMiscEntries().length, 4);
  assert.equal((await app.wf.syncMiscRevenueLedger()).created, 4);
  assert.deepEqual(ledgerOfCert(app, w.id), ['WRITE_OFF 2025-12-31 55000']);
  assert.deepEqual(ledgerOfCert(app, p.id), ['REFUND_PENALTY 2026-03-02 5500']);
  assert.equal(ledgerOfCert(app, g.id).length, 3);
  assertScreenMatchesDatabase(app);
});

// ---------- which rows of a batch did not go through ----------
// After a batch the list screen used to untick every row and throw away the inline edits that
// were typed, also for the rows that had not been changed. Each batch now says which
// certificates were left unchanged (failedIds), so the screen keeps exactly those for another try.

test('bulk use, void and grace use say which certificates were left unchanged', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), used = seed(app, { status: 'USED', usedDate: '2026-11-20', outletPostingAmountB: 55000 }), c = seed(app);
  const inputs = {};
  [a, used, c].forEach(function (r) { inputs[r.id] = { usedDate: '2026-12-15' }; });
  assert.deepEqual(plain((await app.wf.bulkUseCertificates(inputs)).failedIds), [used.id]);

  const d = seed(app);
  assert.deepEqual(plain((await app.wf.bulkVoidCertificates([a.id, d.id], { reason: 'MISPRINT' })).failedIds), [a.id], 'a was just used: it cannot be voided');

  const over = { issuedDate: '2025-01-10', expiryDate: '2026-01-09', status: 'EXPIRED_RECOGNIZED', usedDate: '2026-02-01', outletPostingAmountB: 0, arPostingAmountC: 55000 };
  const e = seed(app, over), f = seed(app);
  assert.deepEqual(plain((await app.wf.bulkGraceUseExpired([e.id, f.id], { graceUseDate: '2026-12-15' })).failedIds), [f.id], 'f was never written off');
});

test('inline edits that could not be stored are reported as left unchanged; stored ones are not', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  const patches = {}; patches[a.id] = { billNo: 'CHK 1' }; patches[b.id] = { billNo: 'CHK 2' };
  app.db.failWhen(failingWrite('certificates'));
  const failed = await app.wf.bulkCorrectRecords(patches, 'typo');
  assert.equal(failed.count, 0);
  assert.deepEqual(plain(failed.failedIds).sort(), [a.id, b.id].sort());

  app.db.failWhen(null);
  const ok = await app.wf.bulkCorrectRecords(patches, 'typo');
  assert.equal(ok.count, 2);
  assert.deepEqual(plain(ok.failedIds), []);
});

test('a certificate that was stored but whose audit entry was not is not offered for another try', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  app.db.failWhen(failingWrite('auditLog'));
  const inputs = {}; inputs[a.id] = { usedDate: '2026-12-15' };
  const result = await app.wf.bulkUseCertificates(inputs);
  assert.equal(result.errors.length, 1, 'the missing audit entry is reported');
  assert.equal(cached(app, a.id).status, 'USED');
  assert.deepEqual(plain(result.failedIds), [], 'but the certificate is used: trying again would be refused');
});

// ---------- a grace use whose write-off never reached the ledger ----------
// Certificates from the old Excel ledger carry their write-off on the certificate only; the
// ledger sync puts it into the ledger — but it skipped certificates that had been grace-used in
// the meantime. Those are left with the reversal (-90%) and no write-off (+100%) to reverse, so
// their misc income reads negative instead of the 10% that is kept.

function graceUsedWithoutWriteOff(app, over) {
  const a = seed(app, Object.assign({ issuedDate: '2022-08-04', expiryDate: '2023-08-03', status: 'GRACE_USED', usedDate: '2023-12-31',
    miscRevPostingDate: '2023-12-31', graceUseDate: '2026-07-30', outletPostingAmountB: 49500, arPostingAmountC: 5500 }, over || {}));
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo, type: 'GRACE_USE_PAYOUT', amount: 49500, entryDate: '2026-07-30' });
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo, type: 'GRACE_USE_REVERSAL', amount: -49500, entryDate: '2026-07-30' });
  return a;
}

test('grace use in the ledger without its write-off: the ledger sync adds the write-off, on the day it was written off', async function () {
  const app = loadWorkflowApp();
  const a = graceUsedWithoutWriteOff(app);
  const missing = plain(app.wf.findMissingMiscEntries());
  assert.deepEqual(missing.map(function (e) { return e.type + ' ' + e.entryDate + ' ' + e.amount; }), ['WRITE_OFF 2023-12-31 55000']);

  assert.equal((await app.wf.syncMiscRevenueLedger()).created, 1);
  assert.deepEqual(ledgerOfCert(app, a.id), ['GRACE_USE_PAYOUT 2026-07-30 49500', 'GRACE_USE_REVERSAL 2026-07-30 -49500', 'WRITE_OFF 2023-12-31 55000']);
  assert.equal(app.CertApp.calculationEngine.netMiscIncome(app.db.rows('miscRevenueEntries')), a.arPostingAmountC, 'misc income is now the 10% that is kept');
  assertScreenMatchesDatabase(app);

  assert.equal(app.wf.findMissingMiscEntries().length, 0);
  assert.equal((await app.wf.syncMiscRevenueLedger()).created, 0);

  await app.wf.undoLastAction();   // nothing left to undo from the second run; the first is gone with it
});

test('grace use with only its reversal in the ledger: one sync restores the write-off and the payout together', async function () {
  const app = loadWorkflowApp();
  const a = seed(app, { issuedDate: '2022-08-04', expiryDate: '2023-08-03', status: 'GRACE_USED', usedDate: '2023-12-31',
    graceUseDate: '2026-07-30', outletPostingAmountB: 49500, arPostingAmountC: 5500 });
  seedMisc(app, { certificateId: a.id, certificateNo: a.certificateNo, type: 'GRACE_USE_REVERSAL', amount: -49500, entryDate: '2026-07-30' });
  assert.equal((await app.wf.syncMiscRevenueLedger()).created, 2);
  assert.deepEqual(ledgerOfCert(app, a.id), ['GRACE_USE_PAYOUT 2026-07-30 49500', 'GRACE_USE_REVERSAL 2026-07-30 -49500', 'WRITE_OFF 2023-12-31 55000']);
  assert.equal(app.wf.findMissingMiscEntries().length, 0, 'nothing is left for a second run');
});

test('a certificate imported as already grace-used, with nothing in the ledger, is still left alone', function () {
  const app = loadWorkflowApp();
  seed(app, { issuedDate: '2022-08-04', expiryDate: '2023-08-03', status: 'GRACE_USED', usedDate: '2023-11-17',
    graceUseDate: '2023-11-17', outletPostingAmountB: 49500, arPostingAmountC: 5500 });
  assert.equal(app.wf.findMissingMiscEntries().length, 0);
});

test('that write-off is dated by the posting date, else by the date the certificate was written off', function () {
  const app = loadWorkflowApp();
  graceUsedWithoutWriteOff(app, { miscRevPostingDate: '2024-12-31', usedDate: '2025-02-27', graceUseDate: '2025-02-27' });
  graceUsedWithoutWriteOff(app, { miscRevPostingDate: null, usedDate: '2025-12-31', graceUseDate: '2026-09-09' });
  assert.deepEqual(plain(app.wf.findMissingMiscEntries()).map(function (e) { return e.entryDate; }), ['2024-12-31', '2025-12-31']);
});
