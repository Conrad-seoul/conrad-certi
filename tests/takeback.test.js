'use strict';
/* Taking back today's issue or use — for every user, not only an admin.

   A general user cannot edit a certificate, so a mistaken issue or use could be fixed only from
   the undo bar: shown on the PC that did it, and only until the next action or a reload. Now a
   certificate issued or used TODAY, and not changed since, can be taken back from its detail
   panel by anyone, with a reason:
   - a use: the certificate is put back exactly as it was just before;
   - an issue: the certificate is deleted, so the number can be issued again correctly.
   The other certificates of the same action (a bulk use or issue) can be taken back with it. */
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
function byId(a, b) { return a.id < b.id ? -1 : 1; }
function assertScreenMatchesDatabase(app) {
  assert.deepEqual(plain(app.CertApp.cache.certificates).sort(byId), app.db.rows('certificates').sort(byId), 'certificates on screen = in the database');
}
function cached(app, id) { return plain(app.CertApp.cache.certificates.find(function (r) { return r.id === id; }) || null); }
function stored(app, id) { return app.db.rows('certificates').find(function (r) { return r.id === id; }) || null; }
// Back as it was, apart from when it was last written.
function assertPutBack(app, original) {
  const now = stored(app, original.id);
  assert.ok(now.updatedAt > original.updatedAt, 'the row is stamped as written just now');
  assert.deepEqual(Object.assign({}, now, { updatedAt: original.updatedAt }), original);
}
function audits(app, action) { return app.db.rows('auditLog').filter(function (e) { return !action || e.action === action; }); }
function writes(app) { return app.db.calls.filter(function (c) { return /^(put|putMany|remove|removeMany)$/.test(c.op); }).length; }
function useToday(app, ids) {
  const inputs = {};
  ids.forEach(function (id, i) { inputs[id] = { usedDate: '2026-12-17', billNo: 'CHK ' + (i + 1) }; });
  return app.wf.bulkUseCertificates(inputs);
}
// The audit entries of this certificate now read as if written the day before.
function madeYesterday(app, certificateId) {
  const d = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  app.db.stores.auditLog.forEach(function (e) { if (e.certificateId === certificateId) e.ts = d; });
}
function elsewhere(app, id, over) {
  const next = Object.assign({}, app.db.stores.certificates.get(id), over, { updatedAt: '2026-12-17T09:00:00.000Z' });
  app.db.stores.certificates.set(id, next);
  return plain(next);
}
const REASON = { reason: '다른 증서를 잘못 선택함' };

// ---------- a use ----------

test('a use made today is offered for taking back, with who did it and when', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  const options = plain(await app.wf.takeBackOptions(a.id));
  assert.equal(options.kind, 'USE');
  assert.equal(options.certificateNo, a.certificateNo);
  assert.equal(options.actor, 'Tester (Finance)');
  assert.ok(options.ts);
  assert.deepEqual(options.others, []);
});

test('taking back a use puts the certificate back exactly as it was, and says so in the audit log', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  assert.equal(stored(app, a.id).status, 'USED');

  const out = plain(await app.wf.takeBack(a.id, REASON));
  assert.deepEqual(out, { count: 1, errors: [] });
  assertPutBack(app, a);
  assertScreenMatchesDatabase(app);

  const undo = audits(app, 'UNDO');
  assert.equal(undo.length, 1);
  assert.equal(undo[0].certificateId, a.id);
  assert.equal(undo[0].before.status, 'USED');
  assert.equal(undo[0].after.status, 'ACTIVE');
  assert.match(undo[0].note, /사용 처리 되돌리기/);
  assert.match(undo[0].note, /다른 증서를 잘못 선택함/);
  assert.equal(undo[0].actor, 'Tester (Finance)');

  assert.equal(await app.wf.takeBackOptions(a.id), null, 'nothing left to take back');
});

test('a reason is required, and without one nothing is written', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  const before = writes(app);
  await assert.rejects(app.wf.takeBack(a.id, { reason: '   ' }), function (err) { return /사유/.test(err.message); });
  assert.equal(writes(app), before);
  assert.equal(stored(app, a.id).status, 'USED');
});

test('a use from before today is not offered: that is for an admin to correct', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  madeYesterday(app, a.id);
  assert.equal(await app.wf.takeBackOptions(a.id), null);
  const before = writes(app);
  await assert.rejects(app.wf.takeBack(a.id, REASON), function (err) { return /되돌릴 수 없습니다/.test(err.message); });
  assert.equal(writes(app), before);
});

test('a use that was changed afterwards (here, on another PC) is not offered, and the screen shows their version', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  const theirs = elsewhere(app, a.id, { billNo: 'CHK 99' });
  assert.equal(await app.wf.takeBackOptions(a.id), null);
  const before = writes(app);
  await assert.rejects(app.wf.takeBack(a.id, REASON));
  assert.equal(writes(app), before, 'nothing written');
  assert.deepEqual(cached(app, a.id), theirs);
});

test('an imported certificate, a void or a write-off is not offered — only an issue or a use', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app, { issuedDate: '2025-01-10', expiryDate: '2026-01-09' });
  await app.wf.bulkVoidCertificates([a.id], { reason: 'MISPRINT' });
  await app.wf.recognizeExpiry(b.id, '2026-12-17');
  assert.equal(stored(app, a.id).status, 'VOID');
  assert.equal(await app.wf.takeBackOptions(a.id), null);
  assert.equal(await app.wf.takeBackOptions(b.id), null);
});

// ---------- an issue ----------

test('an issue made today can be taken back: the certificate goes, and its number can be issued again', async function () {
  const app = loadWorkflowApp();
  const res = await app.wf.bulkIssueCertificates([{ certificateNo: 'SC90001', category: 'SC_PULSE8', amountA: 55000, issuedDate: '2026-12-17' }]);
  const id = res.createdIds[0];
  const issued = stored(app, id);
  const options = plain(await app.wf.takeBackOptions(id));
  assert.equal(options.kind, 'ISSUE');

  assert.deepEqual(plain(await app.wf.takeBack(id, REASON)), { count: 1, errors: [] });
  assert.equal(stored(app, id), null);
  assert.equal(cached(app, id), null);
  const undo = audits(app, 'UNDO');
  assert.equal(undo.length, 1);
  assert.deepEqual(undo[0].before, issued, 'the audit log keeps what was issued');
  assert.equal(undo[0].after, null);
  assert.match(undo[0].note, /발행 되돌리기/);
  assertScreenMatchesDatabase(app);

  const again = await app.wf.bulkIssueCertificates([{ certificateNo: 'SC90001', category: 'SC_PULSE8', amountA: 60000, issuedDate: '2026-12-17' }]);
  assert.equal(again.createdIds.length, 1);
});

test('issued and used by mistake: take back the use, then the issue', async function () {
  const app = loadWorkflowApp();
  const res = await app.wf.bulkIssueCertificates([{ certificateNo: 'SC90002', category: 'SC_PULSE8', amountA: 55000, issuedDate: '2026-12-17' }]);
  const id = res.createdIds[0];
  await useToday(app, [id]);
  assert.equal(plain(await app.wf.takeBackOptions(id)).kind, 'USE');
  await app.wf.takeBack(id, REASON);
  assert.equal(plain(await app.wf.takeBackOptions(id)).kind, 'ISSUE');
  await app.wf.takeBack(id, REASON);
  assert.equal(stored(app, id), null);
  assertScreenMatchesDatabase(app);
});

test('an issue whose certificate was changed since is not offered', async function () {
  const app = loadWorkflowApp();
  const res = await app.wf.bulkIssueCertificates([{ certificateNo: 'SC90003', category: 'SC_PULSE8', amountA: 55000, issuedDate: '2026-12-17' }]);
  const id = res.createdIds[0];
  elsewhere(app, id, { amountA: 60000 });
  assert.equal(await app.wf.takeBackOptions(id), null);
});

// ---------- the rest of the same action ----------

test('a bulk use: the others of the same action are offered too, and can be taken back with it', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app), c = seed(app), d = seed(app);
  await useToday(app, [a.id, b.id, c.id]);
  await useToday(app, [d.id]);   // a separate action: not among the others
  const options = plain(await app.wf.takeBackOptions(b.id));
  assert.deepEqual(options.others.map(function (o) { return o.certificateNo; }).sort(), [a.certificateNo, c.certificateNo].sort());

  assert.deepEqual(plain(await app.wf.takeBack(b.id, Object.assign({ withOthers: true }, REASON))), { count: 3, errors: [] });
  [a, b, c].forEach(function (r) { assertPutBack(app, r); });
  assert.equal(stored(app, d.id).status, 'USED', 'the other action is left as it is');
  const undo = audits(app, 'UNDO');
  assert.equal(undo.length, 3);
  assert.equal(new Set(undo.map(function (e) { return e.batchId; })).size, 1, 'one action in the audit log');
  assertScreenMatchesDatabase(app);
});

test('without asking for the others, only this certificate is taken back', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  await useToday(app, [a.id, b.id]);
  assert.equal(plain(await app.wf.takeBack(a.id, REASON)).count, 1);
  assertPutBack(app, a);
  assert.equal(stored(app, b.id).status, 'USED');
  assert.deepEqual(plain(await app.wf.takeBackOptions(b.id)).others, [], 'a is no longer among b\'s others');
});

test('one of the others changed since: it is left out, the rest go back', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app), c = seed(app);
  await useToday(app, [a.id, b.id, c.id]);
  elsewhere(app, c.id, { billNo: 'CHK 99' });
  const options = plain(await app.wf.takeBackOptions(a.id));
  assert.deepEqual(options.others.map(function (o) { return o.id; }), [b.id]);
  assert.equal(plain(await app.wf.takeBack(a.id, Object.assign({ withOthers: true }, REASON))).count, 2);
  assertPutBack(app, a);
  assertPutBack(app, b);
  assert.equal(stored(app, c.id).billNo, 'CHK 99');
});

test('a bulk issue: taken back together', async function () {
  const app = loadWorkflowApp();
  const res = await app.wf.bulkIssueCertificates([
    { certificateNo: 'SC90011', category: 'SC_PULSE8', amountA: 55000, issuedDate: '2026-12-17' },
    { certificateNo: 'SC90012', category: 'SC_PULSE8', amountA: 55000, issuedDate: '2026-12-17' },
    { certificateNo: 'SC90013', category: 'SC_PULSE8', amountA: 55000, issuedDate: '2026-12-17' }
  ]);
  const options = plain(await app.wf.takeBackOptions(res.createdIds[1]));
  assert.equal(options.kind, 'ISSUE');
  assert.equal(options.others.length, 2);
  assert.equal(plain(await app.wf.takeBack(res.createdIds[1], Object.assign({ withOthers: true }, REASON))).count, 3);
  assert.equal(app.db.rows('certificates').length, 0);
  assertScreenMatchesDatabase(app);
});

// ---------- safety ----------

test('changed on another PC between opening the dialog and pressing 되돌리기: refused, nothing written', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  assert.ok(await app.wf.takeBackOptions(a.id));
  // The other PC writes right after this PC has read what to take back, before it writes.
  const realGetAllBy = app.db.getAllBy;
  app.db.getAllBy = function (s, f, v) {
    return realGetAllBy.call(app.db, s, f, v).then(function (rows) {
      if (s === 'auditLog') elsewhere(app, a.id, { billNo: 'CHK 99' });
      return rows;
    });
  };
  const before = writes(app);
  await assert.rejects(app.wf.takeBack(a.id, REASON), function (err) { return /다른 PC/.test(err.message); });
  assert.equal(writes(app), before, 'nothing written');
  assert.equal(cached(app, a.id).billNo, 'CHK 99', 'their version is on screen');
});

test('pressed twice: taken back once', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  const results = await Promise.allSettled([app.wf.takeBack(a.id, REASON), app.wf.takeBack(a.id, REASON)]);
  assert.equal(results.filter(function (r) { return r.status === 'fulfilled'; }).length, 1);
  assert.equal(audits(app, 'UNDO').length, 1);
  assertPutBack(app, a);
});

test('the connection drops: nothing changes on screen, and it can be tried again', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  const usedCopy = cached(app, a.id);
  app.db.failWhen(function (op, s) { return s === 'certificates' && op === 'putMany'; });
  await assert.rejects(app.wf.takeBack(a.id, REASON));
  assert.deepEqual(cached(app, a.id), usedCopy);
  assertScreenMatchesDatabase(app);
  app.db.failWhen(null);
  assert.equal(plain(await app.wf.takeBack(a.id, REASON)).count, 1);
  assertPutBack(app, a);
});

test('after taking back, the undo bar no longer offers to undo that same action', async function () {
  const app = loadWorkflowApp();
  const a = seed(app);
  await useToday(app, [a.id]);
  assert.ok(app.wf.getLastActionLabel());
  await app.wf.takeBack(a.id, REASON);
  assert.equal(app.wf.getLastActionLabel(), null);
});

test('the undo bar of an unrelated action stays', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  await useToday(app, [a.id]);
  await useToday(app, [b.id]);
  const label = app.wf.getLastActionLabel();
  await app.wf.takeBack(a.id, REASON);
  assert.equal(app.wf.getLastActionLabel(), label);
});

test('the detail panel can tell from what it already read whether to show the button', async function () {
  const app = loadWorkflowApp();
  const a = seed(app), b = seed(app);
  await useToday(app, [a.id]);
  const entriesOf = function (id) { return app.db.rows('auditLog').filter(function (e) { return e.certificateId === id; }); };
  assert.equal(app.wf.takeBackInfo(cached(app, a.id), entriesOf(a.id)).kind, 'USE');
  assert.equal(app.wf.takeBackInfo(cached(app, a.id), entriesOf(a.id)).actor, 'Tester (Finance)');
  assert.equal(app.wf.takeBackInfo(cached(app, b.id), entriesOf(b.id)), null);
  assert.equal(app.wf.takeBackInfo(null, entriesOf(a.id)), null, 'a deleted certificate');
});

test('an issue changed on another PC between opening the dialog and pressing 되돌리기: refused, their certificate stays', async function () {
  const app = loadWorkflowApp();
  const res = await app.wf.bulkIssueCertificates([{ certificateNo: 'SC90021', category: 'SC_PULSE8', amountA: 55000, issuedDate: '2026-12-17' }]);
  const id = res.createdIds[0];
  const realGetAllBy = app.db.getAllBy;
  app.db.getAllBy = function (s, f, v) {
    return realGetAllBy.call(app.db, s, f, v).then(function (rows) {
      if (s === 'auditLog') elsewhere(app, id, { amountA: 60000 });
      return rows;
    });
  };
  const before = writes(app);
  await assert.rejects(app.wf.takeBack(id, REASON), function (err) { return /다른 PC/.test(err.message); });
  assert.equal(writes(app), before, 'nothing written');
  assert.equal(stored(app, id).amountA, 60000);
  assert.equal(cached(app, id).amountA, 60000, 'their version is on screen');
});
