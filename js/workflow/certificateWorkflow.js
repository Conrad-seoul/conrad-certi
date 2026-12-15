/* Sole mutation point for certificate records. Every write to CertApp.cache.certificates
   (and the derived miscRevenueEntries store) goes through here, persisting only the changed
   record(s) — never a full re-serialize — and updating the in-memory cache once the database
   has taken them (see "cache follows the database" below). */
window.CertApp = window.CertApp || {};
CertApp.certificateWorkflow = (function () {

  // ---------- single-level "undo last action" ----------
  // Every bulk* function below snapshots what it's about to change before mutating, so the
  // most recent bulk operation (edit/use/void/issue/delete/recognize/grace-use) can be
  // reverted as one unit. Only one action is remembered — a new one overwrites the last.
  var lastAction = null;

  function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

  // issueCertificate/useCertificate/voidCertificate/etc. validate synchronously (throw
  // immediately rather than rejecting a promise) — calling one directly inside a chained
  // .then() means a synchronous throw happens BEFORE its own .then()/.catch() can even be
  // attached, so it skips right past the per-row .catch() every bulk* function below relies
  // on for "one bad row doesn't abort the batch." Wrapping the call itself as the body of a
  // .then() callback (via Promise.resolve().then(fn)) normalizes a synchronous throw into a
  // real promise rejection, so the following .catch() actually catches it.
  function safeCall(fn) {
    return Promise.resolve().then(fn);
  }

  // ---------- audit log ----------
  // Every business mutation writes one entry with full before/after snapshots (never just a
  // diff — keeps the log self-contained for compliance review even if display logic changes
  // later). Not mirrored into an in-memory cache like certificates/miscRevenue: the Audit Log
  // view and Certificate Detail panel both just fetch fresh from IndexedDB on open, matching
  // the existing import-history pattern in viewImportExport.js.
  // Every logAudit() call made while a bulk operation's promise chain is running shares this
  // id, so the Audit Log view can group "19,145 rows imported" as one batch instead of 19,145
  // individual rows — see withBatch() below. A single shared module variable rather than
  // threading an explicit id through every function signature: safe because the UI only ever
  // runs one bulk operation at a time (a confirm modal blocks further action until it
  // resolves), so chains never actually interleave in practice.
  var currentBatchId = null;

  function logAudit(action, before, after, note) {
    var rec = after || before;
    return CertApp.db.put('auditLog', {
      certificateId: rec.id,
      certificateNo: rec.certificateNo,
      ts: CertApp.nowIso(),
      action: action,
      actor: CertApp.operator.get() || null,
      note: note || null,
      batchId: currentBatchId,
      before: before || null,
      after: after || null
    });
  }

  // Runs fn() (which returns a promise) with a fresh batchId active for logAudit() calls made
  // during its execution, clearing it again once fn()'s promise settles either way.
  function withBatch(fn) {
    currentBatchId = CertApp.uuid();
    return fn().then(function (result) {
      currentBatchId = null;
      return result;
    }, function (err) {
      currentBatchId = null;
      throw err;
    });
  }

  // logBulkImport(records) -> Promise — called from viewImportExport.js after a successful
  // import, since imported rows are inserted directly via db.putMany rather than through
  // issueCertificate() (import already carries its own row-level validation/report).
  function logBulkImport(records) {
    return withBatch(function () {
      var chain = Promise.resolve();
      records.forEach(function (rec) {
        chain = chain.then(function () { return logAudit(CertApp.AUDIT_ACTION.IMPORT, null, clone(rec)); });
      });
      return chain;
    });
  }

  function snapshotCertsByIds(ids) {
    return ids.map(function (id) {
      var rec = CertApp.cache.certificates.find(function (r) { return r.id === id; });
      return rec ? clone(rec) : null;
    }).filter(Boolean);
  }

  // Short "SC001, SC002 +3 more" preview of which certificates an action touched, so the undo
  // bar can show at a glance what will be reverted without opening the Audit Log.
  var CERT_PREVIEW_MAX = 3;
  function formatCertPreview(nos) {
    if (nos.length === 0) return '';
    if (nos.length <= CERT_PREVIEW_MAX) return nos.join(', ');
    return nos.slice(0, CERT_PREVIEW_MAX).join(', ') + ' ' + CertApp.i18n.t('undo.andMore', { n: nos.length - CERT_PREVIEW_MAX });
  }

  function setLastAction(label, certSnapshots, createdCertIds, createdMiscRevenueIds, miscRevenueSnapshots) {
    certSnapshots = certSnapshots || [];
    createdCertIds = createdCertIds || [];
    var nos = certSnapshots.map(function (s) { return s.certificateNo; }).filter(Boolean);
    if (nos.length === 0 && createdCertIds.length) {
      nos = createdCertIds.map(function (id) {
        var r = CertApp.cache.certificates.find(function (r) { return r.id === id; });
        return r ? r.certificateNo : null;
      }).filter(Boolean);
    }
    lastAction = {
      label: label,
      certPreview: formatCertPreview(nos),
      certSnapshots: certSnapshots,
      createdCertIds: createdCertIds,
      createdMiscRevenueIds: createdMiscRevenueIds || [],
      miscRevenueSnapshots: miscRevenueSnapshots || []
    };
  }

  function getLastActionLabel() { return lastAction ? lastAction.label : null; }
  function getLastActionDetail() { return lastAction ? lastAction.certPreview : null; }

  // Clears the pending undo without reverting anything — lets the user dismiss the undo bar
  // once they're satisfied with an action, instead of it lingering until some later action
  // happens to overwrite it.
  function dismissLastAction() { lastAction = null; }

  function undoLastAction() {
    if (!lastAction) return Promise.reject(new Error(CertApp.i18n.t('undo.none')));
    var action = lastAction;
    lastAction = null;
    return withBatch(function () { return runUndo(action); }).catch(function (err) {
      // The undo did not (fully) reach the database: keep offering it, so it can be run again.
      if (!lastAction) lastAction = action;
      throw err;
    });
  }

  // Each step changes the cache only once the database has taken it — see "cache follows the
  // database" below.
  function runUndo(action) {
    var ops = [];

    action.certSnapshots.forEach(function (snap) {
      var current = findRecordOrNull(snap.id);
      var beforeUndo = current ? clone(current) : null;
      ops.push(CertApp.db.put('certificates', snap).then(function () {
        cachePut(CertApp.cache.certificates, snap);
        return logAudit(CertApp.AUDIT_ACTION.UNDO, beforeUndo, clone(snap));
      }));
    });

    if (action.createdCertIds.length) {
      var certIdSet = {};
      action.createdCertIds.forEach(function (id) { certIdSet[id] = true; });
      var removedSnaps = CertApp.cache.certificates.filter(function (r) { return certIdSet[r.id]; }).map(clone);
      ops.push(CertApp.db.removeMany('certificates', action.createdCertIds).then(function () {
        CertApp.cache.certificates = CertApp.cache.certificates.filter(function (r) { return !certIdSet[r.id]; });
        return Promise.all(removedSnaps.map(function (snap) { return logAudit(CertApp.AUDIT_ACTION.UNDO, snap, null); }));
      }));
    }

    action.miscRevenueSnapshots.forEach(function (snap) {
      ops.push(CertApp.db.put('miscRevenueEntries', snap).then(function () {
        cachePut(CertApp.cache.miscRevenue, snap);
      }));
    });

    if (action.createdMiscRevenueIds.length) {
      var mrIdSet = {};
      action.createdMiscRevenueIds.forEach(function (id) { mrIdSet[id] = true; });
      ops.push(CertApp.db.removeMany('miscRevenueEntries', action.createdMiscRevenueIds).then(function () {
        CertApp.cache.miscRevenue = CertApp.cache.miscRevenue.filter(function (e) { return !mrIdSet[e.id]; });
      }));
    }

    return settle(ops).then(function () { return action.label; });
  }

  function findRecord(id) {
    var rec = findRecordOrNull(id);
    if (!rec) throw new Error('Certificate not found: ' + id);
    return rec;
  }

  // Same lookup for callers that skip missing rows instead of failing the whole operation — e.g.
  // recalcExpiryDates, where another PC may have deleted a record since the scan ran.
  function findRecordOrNull(id) {
    return CertApp.cache.certificates.find(function (r) { return r.id === id; }) || null;
  }

  function assertTransition(rec, toStatus) {
    if (!CertApp.canTransition(rec.status, toStatus)) {
      throw new Error('Invalid transition: ' + rec.status + ' -> ' + toStatus + ' (certificate ' + rec.certificateNo + ')');
    }
  }

  // ---------- cache follows the database ----------
  // The cache is what every screen draws from. It is changed only AFTER the database has taken a
  // write, never before: each function below works on a copy of the record, saves the copy, and
  // only then puts it into the cache. When a save fails the cache was never touched, so the screen
  // keeps showing what is actually stored instead of a change that never landed.
  function cachePut(arr, record) {
    var i = arr.findIndex(function (r) { return r.id === record.id; });
    if (i === -1) arr.push(record); else arr[i] = record;
  }

  // Waits for every write to finish — also when one of them fails, so that nothing is still in
  // flight when the caller moves on — and then reports the first failure.
  function settle(promises) {
    return Promise.all(promises.map(function (p) {
      return p.then(function () { return null; }, function (err) { return err || new Error('Save failed.'); });
    })).then(function (errors) {
      var first = errors.filter(Boolean)[0];
      if (first) throw first;
    });
  }

  function persist(rec) {
    rec.updatedAt = CertApp.nowIso();
    return CertApp.db.put('certificates', rec).then(function () {
      cachePut(CertApp.cache.certificates, rec);
      return rec;
    });
  }

  // What follows a saved certificate: its misc income ledger entries (if the change booked any)
  // and its audit entry. They are sent only once the certificate itself is stored — a failed
  // certificate save must not leave a ledger entry behind for a change that did not happen — and
  // they do not depend on each other, so they go out together.
  function afterSaved(ledgerEntries, action, before, after, note) {
    var ledger = !ledgerEntries.length ? Promise.resolve()
      : CertApp.db.putMany('miscRevenueEntries', ledgerEntries).then(function () {
        ledgerEntries.forEach(function (e) { cachePut(CertApp.cache.miscRevenue, e); });
      });
    return settle([ledger, logAudit(action, before, after, note)]);
  }

  function todayIso() {
    return CertApp.today();
  }

  // "발행: {operator}" for the 비고 column on a newly issued certificate — the operator's name
  // only. The seller Opera ID used to be appended here; it added noise without identifying anyone
  // the audit log doesn't already record, so 비고 now carries just the issuer.
  function issuerNote() {
    var operatorName = CertApp.operator.get();
    return operatorName ? CertApp.i18n.t('cl.bulkIssue.issuedBy', { name: operatorName }) : null;
  }

  // issueCertificate(input) -> Promise<CertificateRecord>
  // ---------- one change at a time per certificate ----------
  // Because a change shows in the cache only once it is saved, a second request for the same
  // certificate made in the meantime — a double click, or the same batch started again while the
  // first is still running — would find the record looking untouched, pass every check below and
  // be saved a second time: two audit entries, two ledger bookings, or two certificates with one
  // number. So each change claims its certificate (by id; by number while it is being issued,
  // when it has no id anyone else could know) until it has completely finished, ledger and audit
  // entries included, and a second request for it in the meantime is refused.
  var saving = {};

  function certNoOfClaim(key) {
    if (key.indexOf('no:') === 0) return key.slice(3);
    var rec = findRecordOrNull(key.slice(3));
    return rec ? rec.certificateNo : key.slice(3);
  }

  // claim(keys, start) -> start()'s promise. start begins the change. Refusal is a throw, like
  // the validation errors of the functions that use it (see safeCall).
  function claim(keys, start) {
    // 'reset:all' is held by resetAllData while it empties the ledger: nothing else may start then.
    if (saving['reset:all']) throw new Error(CertApp.i18n.t('wf.resetRunning'));
    var taken = keys.filter(function (k) { return saving[k]; })[0];
    if (taken) throw new Error(CertApp.i18n.t('wf.stillSaving', { certNo: certNoOfClaim(taken) }));
    keys.forEach(function (k) { saving[k] = true; });
    function release() { keys.forEach(function (k) { delete saving[k]; }); }
    var promise;
    try { promise = start(); } catch (err) { release(); throw err; }
    return promise.then(function (value) { release(); return value; }, function (err) { release(); throw err; });
  }

  // The same, for functions that report every failure through their promise.
  function claimOrReject(keys, start) {
    try { return claim(keys, start); } catch (err) { return Promise.reject(err); }
  }

  function issueCertificate(input) {
    return claim(['no:' + input.certificateNo], function () {
      if (!input.certificateNo) throw new Error('Certificate No. is required.');
      if (!input.category) throw new Error('Category is required.');
      if (input.amountA === null || input.amountA === undefined || input.amountA <= 0) {
        throw new Error('Amount must be a positive number.');
      }
      // Checked against the live cache, which already includes any earlier row from the same
      // bulk-issue batch (a batch issues one row at a time, and each row is in the cache as soon
      // as its save has finished — see persist), so this also catches duplicates within one batch.
      var dup = CertApp.cache.certificates.some(function (r) { return r.certificateNo === input.certificateNo; });
      if (dup) throw new Error(CertApp.i18n.t('cl.bulkIssue.duplicateCertNo', { certNo: input.certificateNo }));
      var issuedDate = input.issuedDate || todayIso();
      var expiryDate = input.expiryDate || defaultExpiryDate(issuedDate, input.category);
      var now = CertApp.nowIso();

      var rec = {
        id: CertApp.uuid(),
        category: input.category,
        certificateNo: input.certificateNo,
        issuedDate: issuedDate,
        expiryDate: expiryDate,
        status: CertApp.STATUS.ACTIVE,
        dc: null,
        amountA: input.amountA,
        paymentType: input.paymentType || null,
        certificateDetail: input.certificateDetail || null,
        usedDate: null,
        outletPostingAmountB: null,
        miscRevPostingDate: null,
        arPostingAmountC: null,
        // Note column: whatever the issue form supplied — which is pre-filled with "발행: {담당자}"
        // (see issuerNote) and stays editable, so the issuer is traceable straight from the ledger
        // while still allowing a hand-written note. Falls back to the issuer line if left blank.
        billNo: (input.billNo && String(input.billNo).trim()) || issuerNote(),
        sellerOperaId: input.sellerOperaId || null,
        voidReason: null,
        refundDate: null,
        refundAmount: null,
        graceUseDate: null,
        mateApprovalNo: null,
        // Second free-text note (right of billNo): discount applied / cash-receipt issued, etc.
        discountReceiptNote: input.discountReceiptNote || null,
        needsReview: false,
        sourceRowRef: null,
        createdAt: now,
        updatedAt: now
      };

      return persist(rec).then(function () {
        return logAudit(CertApp.AUDIT_ACTION.ISSUE, null, clone(rec));
      }).then(function () { return rec; });
    });
  }

  // The N-year term rule (and the "last valid day = anniversary − 1 day" part of it) lives in
  // schema.js so issuing here, importing, and the new-issue form can't drift apart.
  function defaultExpiryDate(issuedDate, category) {
    return CertApp.defaultExpiryDate(issuedDate, category);
  }

  // useCertificate(id, {usedDate, outletPostingAmountB, arPostingAmountC, billNo}) -> Promise<CertificateRecord>
  // If usedDate falls after the certificate's (nominal, for SC) expiryDate and the caller
  // didn't explicitly supply amounts, auto-applies the 90/10 late-use split — real service
  // was still delivered, just at a lateness penalty (see accounting.js header comment).
  function useCertificate(id, input) {
    return claim(['id:' + id], function () {
      var before = clone(findRecord(id));
      var rec = clone(before);   // a copy: the cache gets it once it is saved
      assertTransition(rec, CertApp.STATUS.USED);
      var usedDate = input.usedDate || todayIso();
      var isLateUse = !CertApp.accounting.isGiftCertificate(rec.category) && rec.expiryDate && usedDate > rec.expiryDate;

      if (input.outletPostingAmountB !== undefined && input.outletPostingAmountB !== null) {
        rec.outletPostingAmountB = input.outletPostingAmountB;
        rec.arPostingAmountC = (input.arPostingAmountC !== undefined && input.arPostingAmountC !== null) ? input.arPostingAmountC : (rec.arPostingAmountC || 0);
      } else if (isLateUse) {
        var split = CertApp.accounting.computeLateUseSplit(rec.amountA || 0);
        rec.outletPostingAmountB = split.outletPostingAmountB;
        rec.arPostingAmountC = split.arPostingAmountC;
      } else {
        rec.outletPostingAmountB = rec.amountA;
        rec.arPostingAmountC = 0;
      }

      rec.usedDate = usedDate;
      rec.billNo = input.billNo || rec.billNo;
      // Posting date for the misc income booked at use time (late use splits 10% into C) — kept
      // separate from usedDate since the two can land in different accounting periods.
      if (input.miscRevPostingDate) rec.miscRevPostingDate = input.miscRevPostingDate;
      // Balance refund on a partly-spent 금액권: the consumed part is already in B above, and the
      // untouched balance is handed back as cash. Recording it here (rather than leaving it as an
      // A-B gap) keeps varianceABC at 0 — the voucher is fully settled, not still outstanding.
      if (input.refundAmount !== undefined && input.refundAmount !== null) {
        rec.refundAmount = input.refundAmount;
        rec.refundDate = input.refundDate || usedDate;
      }
      rec.status = CertApp.STATUS.USED;
      return persist(rec).then(function () {
        return logAudit(CertApp.AUDIT_ACTION.USE, before, clone(rec));
      }).then(function () { return rec; });
    });
  }

  // voidCertificate(id, {reason: 'MISPRINT'|'REFUND', refundDate}) -> Promise<CertificateRecord>
  function voidCertificate(id, input) {
    return claim(['id:' + id], function () {
      var before = clone(findRecord(id));
      var rec = clone(before);   // a copy: the cache gets it once it is saved
      if (rec.status === CertApp.STATUS.USED) {
        throw new Error('Cannot void/refund a certificate that has already been used (certificate ' + rec.certificateNo + ').');
      }
      assertTransition(rec, CertApp.STATUS.VOID);
      var reason = input.reason === CertApp.VOID_REASON.REFUND ? CertApp.VOID_REASON.REFUND : CertApp.VOID_REASON.MISPRINT;
      rec.status = CertApp.STATUS.VOID;
      rec.voidReason = reason;
      var ledgerEntries = [];
      if (reason === CertApp.VOID_REASON.REFUND) {
        rec.refundDate = input.refundDate || todayIso();
        // Refund with a retained penalty: book the penalty to AR Posting(C) as misc income and
        // leave amountA at face value. The cash handed back is stored in refundAmount (NOT left as
        // an implicit remainder) so varianceABC still nets to 0 — a refunded certificate is fully
        // accounted for, not an open balance. Also recorded in the Misc Revenue ledger, same as a
        // write-off, so the misc income balance shows where it actually came from.
        if (input.applyPenalty) {
          var split = CertApp.accounting.computeRefundSplit(rec.amountA);
          rec.outletPostingAmountB = split.outletPostingAmountB;
          rec.arPostingAmountC = split.arPostingAmountC;
          rec.refundAmount = split.refundAmount;
          if (split.arPostingAmountC > 0) {
            var penaltyEntry = {
              id: CertApp.uuid(), certificateId: rec.id, certificateNo: rec.certificateNo, category: rec.category,
              entryDate: rec.refundDate, type: 'REFUND_PENALTY', amount: split.arPostingAmountC,
              note: CertApp.i18n.t('mr.refundPenaltyNote', {
                pct: Math.round(CertApp.accounting.REFUND_PENALTY_RATE * 100),
                refund: (split.refundAmount || 0).toLocaleString('ko-KR')
              })
            };
            ledgerEntries.push(penaltyEntry);
          }
        } else {
          // Plain refund, no penalty retained: the whole face value went back to the guest, so it
          // is refunded cash rather than an unaccounted balance — same reason as above.
          rec.refundAmount = rec.amountA || 0;
        }
      }
      return persist(rec).then(function () {
        return afterSaved(ledgerEntries, CertApp.AUDIT_ACTION.VOID, before, clone(rec));
      }).then(function () { return rec; });
    });
  }

  // recognizeExpiry(id, asOfDate) -> Promise<CertificateRecord>
  // Write-off for a certificate nobody claimed. GC posts 100% straight to revenue (B);
  // SC posts 100% to misc income (C) since no service was ever delivered — see accounting.js.
  function recognizeExpiry(id, asOfDate) {
    return claim(['id:' + id], function () {
      var before = clone(findRecord(id));
      var rec = clone(before);   // a copy: the cache gets it once it is saved
      assertTransition(rec, CertApp.STATUS.EXPIRED_RECOGNIZED);
      asOfDate = asOfDate || todayIso();
      if (!rec.expiryDate || rec.expiryDate >= asOfDate) {
        throw new Error('Certificate ' + rec.certificateNo + ' has not expired as of ' + asOfDate + '.');
      }
      var split = CertApp.accounting.computeWriteOffSplit(rec.amountA || 0, rec.category);
      rec.outletPostingAmountB = split.outletPostingAmountB;
      rec.arPostingAmountC = split.arPostingAmountC;
      rec.usedDate = asOfDate;
      rec.status = CertApp.STATUS.EXPIRED_RECOGNIZED;

      // Only Service Certificates route write-off money into misc income (GC goes 100% to real
      // revenue — see accounting.js) — record that booking in the Misc Revenue ledger itself,
      // not just as a field on the certificate, so the ledger shows where the balance actually
      // came from, not only later Grace Use reversals against it.
      var ledgerEntries = [];
      if (split.arPostingAmountC > 0) {
        ledgerEntries.push({
          id: CertApp.uuid(), certificateId: rec.id, certificateNo: rec.certificateNo, category: rec.category,
          entryDate: asOfDate, type: 'WRITE_OFF', amount: split.arPostingAmountC,
          note: CertApp.i18n.t('mr.writeOffNote')
        });
      }

      return persist(rec).then(function () {
        return afterSaved(ledgerEntries, CertApp.AUDIT_ACTION.EXPIRE_RECOGNIZE, before, clone(rec));
      }).then(function () { return rec; });
    });
  }

  // bulkYearEndRecognition(asOfDate) -> Promise<CertificateRecord[]>
  function bulkYearEndRecognition(asOfDate) {
    asOfDate = asOfDate || todayIso();
    var queue = CertApp.calculationEngine.computeExpiryQueue(asOfDate);
    var chain = Promise.resolve();
    var results = [];
    queue.forEach(function (item) {
      chain = chain.then(function () {
        return recognizeExpiry(item.record.id, asOfDate).then(function (rec) { results.push(rec); });
      });
    });
    return chain.then(function () { return results; });
  }

  // graceUseExpired(id, {graceUseDate, note}) -> Promise<CertificateRecord>
  // Customer shows up (up to 5 years from issue) to use an SC certificate that was already
  // written off at year-end (100% sitting in AR Posting/misc income). Releases 90% of that
  // back into real revenue and permanently keeps 10% as misc income. GC never reaches this
  // state (no grace concept — see accounting.js), so it's blocked here.
  function graceUseExpired(id, input) {
    return claim(['id:' + id], function () {
      var before = clone(findRecord(id));
      var rec = clone(before);   // a copy: the cache gets it once it is saved
      if (CertApp.accounting.isGiftCertificate(rec.category)) {
        throw new Error('Gift Certificates do not have a grace-use period (certificate ' + rec.certificateNo + ').');
      }
      // Past the 5-year window a write-off is MISC (FINAL) — permanent, no reversal. The bulk UI
      // already filters these out; guard here too so a direct call can't reverse a final record.
      if (CertApp.isPastGraceWindow(rec)) {
        throw new Error(CertApp.i18n.t('wf.graceUse.pastWindow', { certNo: rec.certificateNo }));
      }
      assertTransition(rec, CertApp.STATUS.GRACE_USED);
      var graceUseDate = (input && input.graceUseDate) || todayIso();
      var split = CertApp.accounting.computeLateUseSplit(rec.amountA || 0);
      var payoutAmount = split.outletPostingAmountB; // 90% released from misc income back to revenue

      var payoutEntry = {
        id: CertApp.uuid(), certificateId: rec.id, certificateNo: rec.certificateNo, category: rec.category,
        entryDate: graceUseDate, type: 'GRACE_USE_PAYOUT', amount: payoutAmount,
        note: (input && input.note) || CertApp.i18n.t('mr.gracePayoutNote', { certNo: rec.certificateNo })
      };
      var reversalEntry = {
        id: CertApp.uuid(), certificateId: rec.id, certificateNo: rec.certificateNo, category: rec.category,
        entryDate: graceUseDate, type: 'GRACE_USE_REVERSAL', amount: -payoutAmount,
        note: (input && input.note) || CertApp.i18n.t('mr.graceReversalNote', { certNo: rec.certificateNo })
      };

      // Reflect the final resolved state directly on the record too (90% revenue / 10% misc
      // income, variance back to 0), not just in the Misc Revenue audit trail.
      rec.outletPostingAmountB = split.outletPostingAmountB;
      rec.arPostingAmountC = split.arPostingAmountC;
      rec.status = CertApp.STATUS.GRACE_USED;
      rec.graceUseDate = graceUseDate;
      // The dialog shows the record's existing 비고/특이사항 pre-filled and editable, so a grace use
      // can correct them in the same step; only overwrite what the caller actually passed.
      if (input && input.billNo !== undefined) rec.billNo = input.billNo;
      if (input && input.discountReceiptNote !== undefined) rec.discountReceiptNote = input.discountReceiptNote;

      // The payout/reversal pair goes to the ledger in one write, so it is never half there.
      return persist(rec).then(function () {
        return afterSaved([payoutEntry, reversalEntry], CertApp.AUDIT_ACTION.GRACE_USE, before, clone(rec));
      }).then(function () { return rec; });
    });
  }

  // extendExpiry(id, {newExpiryDate, approvalNo, note}) -> Promise<CertificateRecord>
  // Extends the validity period of a certificate that is past its expiry date (still ACTIVE,
  // sitting in the Expiry Queue) once a manager ("Mate") has approved it. Requires a Mate
  // Approval # — recorded on the record (mateApprovalNo) AND in the audit note so the approval
  // is always traceable. Status stays ACTIVE; only expiryDate moves forward, so the certificate
  // drops out of the expiry queue and can be used normally again. Single-level undoable.
  function extendExpiry(id, input) {
    return withBatch(function () {
      var snaps = snapshotCertsByIds([id]);
      return safeCall(function () {
        return claim(['id:' + id], function () {
          var before = clone(findRecord(id));
          var rec = clone(before);   // a copy: the cache gets it once it is saved
          if (rec.status !== CertApp.STATUS.ACTIVE) {
            throw new Error(CertApp.i18n.t('eq.extend.notActive', { certNo: rec.certificateNo }));
          }
          var approvalNo = ((input && input.approvalNo) || '').trim();
          if (!approvalNo) throw new Error(CertApp.i18n.t('eq.extend.needApproval'));
          var newExpiry = input && input.newExpiryDate;
          if (!newExpiry) throw new Error(CertApp.i18n.t('eq.extend.needDate'));
          if (newExpiry <= todayIso()) throw new Error(CertApp.i18n.t('eq.extend.dateMustBeFuture'));

          rec.expiryDate = newExpiry;
          rec.mateApprovalNo = approvalNo;
          var note = (input && input.note) || CertApp.i18n.t('eq.extend.auditNote', {
            approvalNo: approvalNo, from: before.expiryDate || '–', to: newExpiry
          });
          return persist(rec).then(function () {
            return logAudit(CertApp.AUDIT_ACTION.EXTEND_EXPIRY, before, clone(rec), note);
          }).then(function () { return rec; });
        });
      }).then(function (rec) {
        setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: 1, verb: CertApp.i18n.t('eq.extend.verb') }), snaps);
        return rec;
      });
    });
  }

  // correctRecord(id, patch) -> Promise<CertificateRecord>
  // Manual data-quality correction for import-flagged (needsReview) rows, or a quick fix
  // from the Certificate List — bypasses the normal lifecycle state machine on purpose
  // (this corrects a record directly, it isn't a new business event) and always clears
  // needsReview once saved. patch may include any editable ledger field: certificateNo,
  // status, amountA, paymentType, issuedDate, expiryDate, usedDate, outletPostingAmountB,
  // miscRevPostingDate, arPostingAmountC, refundAmount, voidReason, refundDate, graceUseDate,
  // certificateDetail, billNo. amountA (face value) is only ever changed when explicitly in the
  // patch — a status change, including to VOID, never alters it.
  function correctRecord(id, patch, note) {
    return claim(['id:' + id].concat(patch.certificateNo ? ['no:' + patch.certificateNo] : []), function () {
      var before = clone(findRecord(id));
      var rec = clone(before);   // a copy: the cache gets it once it is saved
      var oldCertNo = rec.certificateNo;
      var certNoChanged = false;
      if (patch.certificateNo !== undefined && patch.certificateNo !== rec.certificateNo) {
        var dup = CertApp.cache.certificates.some(function (r) { return r.id !== id && r.certificateNo === patch.certificateNo; });
        if (dup) throw new Error(CertApp.i18n.t('cl.bulkIssue.duplicateCertNo', { certNo: patch.certificateNo }));
        rec.certificateNo = patch.certificateNo;
        certNoChanged = true;
      }
      if (patch.status !== undefined) {
        if (!CertApp.STATUS[patch.status]) throw new Error('Unknown status: ' + patch.status);
        rec.status = patch.status;
      }
      // amountA is the certificate's face value and is never auto-zeroed — not even on VOID. A
      // void/refund preserves the face value (the refunded cash lives in refundAmount and the
      // record still reconciles to 0 via varianceABC); zeroing it here silently wiped the sale and
      // broke refund reconciliation whenever a VOID row was inline-edited without touching amountA.
      if (patch.amountA !== undefined) {
        rec.amountA = patch.amountA;
      }
      if (patch.paymentType !== undefined) rec.paymentType = patch.paymentType;
      if (patch.issuedDate !== undefined) rec.issuedDate = patch.issuedDate;
      if (patch.expiryDate !== undefined) rec.expiryDate = patch.expiryDate;
      if (patch.usedDate !== undefined) rec.usedDate = patch.usedDate;
      if (patch.outletPostingAmountB !== undefined) rec.outletPostingAmountB = patch.outletPostingAmountB;
      if (patch.miscRevPostingDate !== undefined) rec.miscRevPostingDate = patch.miscRevPostingDate;
      if (patch.arPostingAmountC !== undefined) rec.arPostingAmountC = patch.arPostingAmountC;
      if (patch.voidReason !== undefined) rec.voidReason = patch.voidReason;
      if (patch.refundDate !== undefined) rec.refundDate = patch.refundDate;
      if (patch.refundAmount !== undefined) rec.refundAmount = patch.refundAmount;
      if (patch.graceUseDate !== undefined) rec.graceUseDate = patch.graceUseDate;
      if (patch.certificateDetail !== undefined) rec.certificateDetail = patch.certificateDetail;
      if (patch.billNo !== undefined) rec.billNo = patch.billNo;
      if (patch.discountReceiptNote !== undefined) rec.discountReceiptNote = patch.discountReceiptNote;
      rec.needsReview = false;

      // Renaming this record's certificateNo may have resolved a duplicate — if exactly one
      // other record still carries the OLD number (the sibling this one used to collide with)
      // and that sibling is flagged needsReview, the duplicate that flagged it no longer
      // exists, so clear it too rather than leaving it stuck in the "needs review" filter for
      // a problem that's already fixed. If 2+ others still share the old number, a real
      // conflict remains among them, so their flags are left alone.
      var resolvedSiblingId = null;
      if (certNoChanged) {
        var stillSharingOldNo = CertApp.cache.certificates.filter(function (r) { return r.id !== id && r.certificateNo === oldCertNo; });
        if (stillSharingOldNo.length === 1 && stillSharingOldNo[0].needsReview) {
          resolvedSiblingId = stillSharingOldNo[0].id;
        }
      }

      return persist(rec).then(function () {
        return logAudit(CertApp.AUDIT_ACTION.CORRECT, before, clone(rec), note);
      }).then(function () {
        var siblingNow = resolvedSiblingId ? findRecordOrNull(resolvedSiblingId) : null;
        if (!siblingNow) return null;
        var siblingBefore = clone(siblingNow);
        var sibling = clone(siblingBefore);
        sibling.needsReview = false;
        return persist(sibling).then(function () {
          return logAudit(CertApp.AUDIT_ACTION.CORRECT, siblingBefore, clone(sibling), CertApp.i18n.t('cl.autoResolvedDupNote', { certNo: rec.certificateNo }));
        });
      }).then(function () { return rec; });
    });
  }

  // deleteRecords(ids) -> Promise<void>
  // Permanently removes whole certificate rows (and any Misc Revenue entries tied to them)
  // from both the in-memory cache and IndexedDB. Used for single-row delete, category-scoped
  // reset, and per-import-batch undo — see undoImportBatch below.
  function deleteRecords(ids) {
    if (!ids || ids.length === 0) return Promise.resolve();
    return claimOrReject(ids.map(function (id) { return 'id:' + id; }), function () {
      var idSet = {};
      ids.forEach(function (id) { idSet[id] = true; });

      var deletedSnaps = CertApp.cache.certificates.filter(function (r) { return idSet[r.id]; }).map(clone);
      var miscIdsToRemove = CertApp.cache.miscRevenue.filter(function (e) { return idSet[e.certificateId]; }).map(function (e) { return e.id; });
      var miscIdSet = {};
      miscIdsToRemove.forEach(function (id) { miscIdSet[id] = true; });

      return withBatch(function () {
        // Ledger entries first, then the certificates; each leaves the cache only once the database
        // has dropped it. If the second step fails the certificates are still listed, so the delete
        // can simply be run again — the other order would strand ledger entries of certificates
        // that no longer exist, with no screen to remove them from.
        return CertApp.db.removeMany('miscRevenueEntries', miscIdsToRemove).then(function () {
          CertApp.cache.miscRevenue = CertApp.cache.miscRevenue.filter(function (e) { return !miscIdSet[e.id]; });
          return CertApp.db.removeMany('certificates', ids);
        }).then(function () {
          CertApp.cache.certificates = CertApp.cache.certificates.filter(function (r) { return !idSet[r.id]; });
          return Promise.all(deletedSnaps.map(function (snap) { return logAudit(CertApp.AUDIT_ACTION.DELETE, snap, null); }));
        });
      });
    });
  }

  function deleteRecord(id) {
    return deleteRecords([id]);
  }

  // flagDuplicateCertificateNumbers() -> Promise<{count, groups}>
  // Data-hygiene sweep: any certificateNo shared by more than one record (across all
  // categories/statuses — a real certificate number should never repeat) gets every one of
  // those records flagged needsReview, so they surface in Certificate List's "needs review
  // only" filter for a human to reconcile. Undoable like the other bulk actions below.
  function flagDuplicateCertificateNumbers() {
    var groups = {};
    CertApp.cache.certificates.forEach(function (r) {
      if (!r.certificateNo) return;
      (groups[r.certificateNo] = groups[r.certificateNo] || []).push(r);
    });
    var toFlag = [];
    var newlyFlaggedGroupCount = 0;
    Object.keys(groups).forEach(function (certNo) {
      var group = groups[certNo];
      // Only counts/flags groups with at least one record not already flagged — most
      // duplicate certNos left in the cache were already flagged by the import-time dedup
      // pass (see importPipeline.js dedupeReversalPairs), so re-running this shouldn't
      // report them again as "newly found."
      if (group.length > 1 && group.some(function (r) { return !r.needsReview; })) {
        toFlag = toFlag.concat(group);
        newlyFlaggedGroupCount++;
      }
    });
    if (toFlag.length === 0) return Promise.resolve({ count: 0, groups: 0 });

    var snaps = toFlag.map(clone);
    var ops = snaps.map(function (snap) {
      var flagged = clone(snap);   // a copy: the cache gets it once it is saved
      flagged.needsReview = true;
      return persist(flagged);
    });
    return settle(ops).then(function () {
      setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: toFlag.length, verb: CertApp.i18n.t('wf.verb.flagDup') }), snaps);
      return { count: toFlag.length, groups: newlyFlaggedGroupCount };
    });
  }

  // reclassifyMisimportedExpiries() -> Promise<{count, used, grace}>
  // Data repair that brings every REDEEMED record's stored status in line with the current
  // classification rules, without a re-import. Two things are corrected:
  //   1. Records wrongly stored as EXPIRED_RECOGNIZED by an older importer — those that actually
  //      posted real outlet revenue (Outlet Posting B > 0) and carry a genuine bill reference,
  //      not a year-end "To Revenue on ..." recognition note — were really redemptions.
  //   2. The USED vs GRACE_USED split itself, by the timing rule: a redemption that posted an AR
  //      Posting misc-income penalty (C > 0) AND was used AFTER the certificate's expiry date is
  //      a grace use (GRACE_USED); anything else is a plain USED. (The penalty is "up to 10%",
  //      so timing — not an exact 90/10 amount — is the reliable signal.)
  // Genuine write-offs (B = 0, or carrying a recognition note) are left untouched. Undoable.
  function reclassifyMisimportedExpiries() {
    var checkNo = /CHK\s*\d/;
    function correctStatus(r) {
      var isGrace = (r.arPostingAmountC || 0) > 0 && r.usedDate && r.expiryDate && r.usedDate > r.expiryDate;
      return isGrace ? CertApp.STATUS.GRACE_USED : CertApp.STATUS.USED;
    }
    function isCandidate(r) {
      // an already-redeemed record whose USED/GRACE_USED label may need re-checking...
      if (r.status === CertApp.STATUS.USED || r.status === CertApp.STATUS.GRACE_USED) return true;
      // ...or an expiry write-off that's really a redemption — identified ONLY by a check number
      // in the bill (the reliable "a customer redeemed it" signal, matching the importer). A
      // write-off carrying just an "EXPIRED" / "To Revenue" note and no check number is a genuine
      // unredeemed write-off and is left as-is.
      if (r.status !== CertApp.STATUS.EXPIRED_RECOGNIZED || !(r.outletPostingAmountB > 0)) return false;
      return checkNo.test(String(r.billNo || '').toUpperCase());
    }
    var toFix = [];
    CertApp.cache.certificates.forEach(function (r) {
      if (!isCandidate(r)) return;
      var correct = correctStatus(r);
      if (correct !== r.status) toFix.push({ rec: r, correct: correct });
    });
    if (toFix.length === 0) return Promise.resolve({ count: 0, used: 0, grace: 0 });
    var snaps = toFix.map(function (x) { return clone(x.rec); });
    var usedCount = 0, graceCount = 0;
    return withBatch(function () {
      var chain = Promise.resolve();
      toFix.forEach(function (x, i) {
        chain = chain.then(function () {
          var fixed = clone(snaps[i]);   // a copy: the cache gets it once it is saved
          fixed.status = x.correct;
          if (x.correct === CertApp.STATUS.GRACE_USED) { fixed.graceUseDate = fixed.graceUseDate || fixed.usedDate; graceCount++; }
          else { fixed.graceUseDate = null; usedCount++; }
          return persist(fixed).then(function () {
            return logAudit(CertApp.AUDIT_ACTION.CORRECT, snaps[i], clone(fixed), CertApp.i18n.t('ie.reclassify.note'));
          });
        });
      });
      return chain;
    }).then(function () {
      setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: toFix.length, verb: CertApp.i18n.t('ie.reclassify.verb') }), snaps);
      return { count: toFix.length, used: usedCount, grace: graceCount };
    });
  }

  // undoImportBatch(batchId) -> Promise<number> (count of records removed)
  // Removes exactly the certificates created by one import run (tracked via the batch's
  // recordIds — see importPipeline.js) and the batch record itself.
  function undoImportBatch(batchId) {
    return CertApp.db.get('importBatches', batchId).then(function (batch) {
      if (!batch) throw new Error('Import batch not found: ' + batchId);
      var ids = batch.recordIds || [];
      return deleteRecords(ids).then(function () {
        return CertApp.db.remove('importBatches', batchId);
      }).then(function () { return ids.length; });
    });
  }

  // resetAllData() -> Promise<{certificates, miscRevenue}> — "전체 데이터 초기화".
  // Drops every certificate, every misc income ledger entry and the import history. The audit
  // log and the settings (meta: backup settings, price list) are kept on purpose, and the reset
  // itself is written to the audit log — so the one action that wipes the ledger can never also
  // wipe the record of who did it and when.
  // Same order and cache rule as deleteRecords: ledger entries first, then certificates, each
  // leaving the screen only once the database has dropped it, so a reset that stops halfway can
  // simply be run again. Refused while any other save is still on its way, because that save
  // would otherwise put its certificate back after the reset.
  function resetAllData() {
    var busy = Object.keys(saving)[0];
    if (busy) return Promise.reject(new Error(CertApp.i18n.t('wf.stillSaving', { certNo: certNoOfClaim(busy) })));
    var RESET = 'reset:all';
    saving[RESET] = true;
    var counts = { certificates: CertApp.cache.certificates.length, miscRevenue: CertApp.cache.miscRevenue.length };
    function release() { delete saving[RESET]; }
    return CertApp.db.clear('miscRevenueEntries').then(function () {
      CertApp.cache.miscRevenue = [];
      return CertApp.db.clear('certificates');
    }).then(function () {
      CertApp.cache.certificates = [];
      lastAction = null;   // nothing left that an undo could put back
      return CertApp.db.clear('importBatches');
    }).then(function () {
      return CertApp.db.put('auditLog', {
        certificateId: null, certificateNo: null, ts: CertApp.nowIso(),
        action: CertApp.AUDIT_ACTION.RESET_ALL, actor: CertApp.operator.get() || null,
        note: CertApp.i18n.t('wf.resetAll.note', { certs: counts.certificates, misc: counts.miscRevenue }),
        batchId: null, before: null, after: null
      });
    }).then(function () { release(); return counts; }, function (err) { release(); throw err; });
  }

  // ---------- bulk variants: snapshot first, mutate, record ONE undoable action ----------
  // Each item is applied independently (one bad row doesn't abort the rest) — errors are
  // collected and returned alongside the successes, and only the successful ids' "before"
  // state is kept for undo (nothing to undo for a row that never actually changed).

  // bulkCorrectRecords({id: patch, ...}, note) -> Promise<{count, errors}>
  // note is an optional free-text reason recorded on each row's audit entry (see logAudit) —
  // lets the person saving explain WHY, not just show what changed.
  function bulkCorrectRecords(patchesById, note) {
    return withBatch(function () {
      var ids = Object.keys(patchesById);
      var snaps = snapshotCertsByIds(ids);
      var succeededIds = [];
      var errors = [];
      var chain = Promise.resolve();
      ids.forEach(function (id) {
        chain = chain.then(function () {
          return safeCall(function () { return correctRecord(id, patchesById[id], note); }).then(function () { succeededIds.push(id); })
            .catch(function (err) { errors.push(err.message); });
        });
      });
      return chain.then(function () {
        var succeededSnaps = snaps.filter(function (s) { return succeededIds.indexOf(s.id) !== -1; });
        if (succeededIds.length) setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: succeededIds.length, verb: CertApp.i18n.t('wf.verb.correct') }), succeededSnaps);
        return { count: succeededIds.length, errors: errors };
      });
    });
  }

  // applyBulkPatch([{id, patch}], note) -> Promise<{count}>
  // Shared writer for the one-off repairs in 정합성 점검 (만료일 규칙 재계산, 잡이익 전환 재분류).
  //
  // Deliberately not routed through bulkCorrectRecords, for two reasons:
  //  - an eligible set can be the whole imported history (~19k rows); one round-trip per record
  //    each way would be tens of thousands of sequential requests, so this writes via putMany;
  //  - correctRecord() clears needsReview, which is right when a person edits a row but wrong
  //    here — a mechanical repair is not a review of the record.
  // Like correctRecord it bypasses the lifecycle state machine on purpose: these repairs fix what
  // a record always should have been, they are not new business events.
  // Cache is updated only after the write succeeds, so a failed request leaves the in-memory
  // ledger matching the database rather than showing changes that never landed.
  function applyBulkPatch(items, note) {
    return withBatch(function () {
      var rows = [], audits = [];
      (items || []).forEach(function (item) {
        var rec = findRecordOrNull(item.id);
        if (!rec) return;
        var fields = Object.keys(item.patch).filter(function (f) { return rec[f] !== item.patch[f]; });
        if (!fields.length) return;
        var next = clone(rec);
        // Compact before/after — only the fields this repair touches, plus the identity the audit
        // views key on. The Audit Log view loads every entry it can find, so two full record
        // snapshots per row would bloat the log without recording anything the field-by-field
        // diff doesn't already show (see auditUtil.diffFields).
        var before = { id: rec.id, certificateNo: rec.certificateNo };
        var after = { id: rec.id, certificateNo: rec.certificateNo };
        fields.forEach(function (f) {
          before[f] = rec[f];
          after[f] = item.patch[f];
          next[f] = item.patch[f];
        });
        next.updatedAt = CertApp.nowIso();
        rows.push(next);
        audits.push({
          certificateId: rec.id, certificateNo: rec.certificateNo, ts: CertApp.nowIso(),
          action: CertApp.AUDIT_ACTION.CORRECT, actor: CertApp.operator.get() || null,
          note: note || null, batchId: currentBatchId, before: before, after: after
        });
      });
      if (!rows.length) return Promise.resolve({ count: 0 });
      return CertApp.db.putMany('certificates', rows)
        .then(function () { return CertApp.db.putMany('auditLog', audits); })
        .then(function () {
          rows.forEach(function (next) {
            var i = CertApp.cache.certificates.findIndex(function (r) { return r.id === next.id; });
            if (i !== -1) CertApp.cache.certificates[i] = next;
          });
          return { count: rows.length };
        });
    });
  }

  // recalcExpiryDates([{id, to}], note) — 만료일 규칙 재계산: rewrites expiryDate on records still
  // carrying the pre-2026-07-30 term rule (see integrityCheck.scanLegacyExpiry).
  function recalcExpiryDates(items, note) {
    return applyBulkPatch((items || []).map(function (i) {
      return { id: i.id, patch: { expiryDate: i.to } };
    }), note);
  }

  // reclassifyWriteOffs(items, note) — 잡이익 전환 재분류: moves a year-end sweep that was stored as
  // a redemption into misc income, 100% in AR Posting (C) per accounting.computeWriteOffSplit (see
  // integrityCheck.scanMisbookedWriteOffs). usedDate is deliberately left as it is: on these rows
  // it holds the write-off date, which point-in-time balance reconstruction needs to close the
  // certificate in the right period (see calculationEngine.effectiveStatusAsOf).
  function reclassifyWriteOffs(items, note) {
    return applyBulkPatch((items || []).map(function (i) {
      return { id: i.id, patch: {
        status: CertApp.STATUS.EXPIRED_RECOGNIZED,
        outletPostingAmountB: i.outletPostingAmountB,
        arPostingAmountC: i.arPostingAmountC,
        miscRevPostingDate: i.miscRevPostingDate
      } };
    }), note);
  }

  // bulkUseCertificates({id: {usedDate, outletPostingAmountB, arPostingAmountC, billNo}, ...}) -> Promise<{count, errors}>
  function bulkUseCertificates(inputsById) {
    return withBatch(function () {
      var ids = Object.keys(inputsById);
      var snaps = snapshotCertsByIds(ids);
      var succeededIds = [];
      var errors = [];
      var chain = Promise.resolve();
      ids.forEach(function (id) {
        chain = chain.then(function () {
          return safeCall(function () { return useCertificate(id, inputsById[id]); }).then(function () { succeededIds.push(id); })
            .catch(function (err) { errors.push(err.message); });
        });
      });
      return chain.then(function () {
        var succeededSnaps = snaps.filter(function (s) { return succeededIds.indexOf(s.id) !== -1; });
        if (succeededIds.length) setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: succeededIds.length, verb: CertApp.i18n.t('cl.verb.use') }), succeededSnaps);
        return { count: succeededIds.length, errors: errors };
      });
    });
  }

  // bulkVoidCertificates([id, ...], {reason, refundDate}) -> Promise<{count, errors}>
  function bulkVoidCertificates(ids, input) {
    return withBatch(function () {
      var snaps = snapshotCertsByIds(ids);
      var succeededIds = [];
      var createdMiscIds = [];   // refund-penalty bookings, so undo removes them too
      var errors = [];
      var chain = Promise.resolve();
      ids.forEach(function (id) {
        chain = chain.then(function () {
          var beforeLen = CertApp.cache.miscRevenue.length;
          return safeCall(function () { return voidCertificate(id, input); }).then(function () {
            succeededIds.push(id);
            CertApp.cache.miscRevenue.slice(beforeLen).forEach(function (e) { createdMiscIds.push(e.id); });
          }).catch(function (err) { errors.push(err.message); });
        });
      });
      return chain.then(function () {
        var succeededSnaps = snaps.filter(function (s) { return succeededIds.indexOf(s.id) !== -1; });
        if (succeededIds.length) setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: succeededIds.length, verb: CertApp.i18n.t('cl.verb.void') }), succeededSnaps, [], createdMiscIds);
        return { count: succeededIds.length, errors: errors };
      });
    });
  }

  // bulkIssueCertificates([input, ...]) -> Promise<{createdIds, errors, failed}>
  // failed lists the inputs that were not issued as {index, certificateNo, message} — index into
  // inputsArray — so the issue form can keep exactly those rows for another try.
  function bulkIssueCertificates(inputsArray) {
    return withBatch(function () {
      var createdIds = [];
      var errors = [];
      var failed = [];
      var chain = Promise.resolve();
      inputsArray.forEach(function (input, index) {
        chain = chain.then(function () {
          return safeCall(function () { return issueCertificate(input); }).then(function (rec) { createdIds.push(rec.id); })
            .catch(function (err) {
              errors.push(input.certificateNo + ': ' + err.message);
              failed.push({ index: index, certificateNo: input.certificateNo, message: err.message });
            });
        });
      });
      return chain.then(function () {
        if (createdIds.length) setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: createdIds.length, verb: CertApp.i18n.t('cl.verb.issue') }), [], createdIds);
        return { createdIds: createdIds, errors: errors, failed: failed };
      });
    });
  }

  // bulkDeleteRecords([id, ...]) -> Promise<number>
  function bulkDeleteRecords(ids) {
    var certSnaps = snapshotCertsByIds(ids);
    var idSet = {};
    ids.forEach(function (id) { idSet[id] = true; });
    var miscSnaps = CertApp.cache.miscRevenue.filter(function (e) { return idSet[e.certificateId]; }).map(clone);
    return deleteRecords(ids).then(function () {
      setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: ids.length, verb: CertApp.i18n.t('cl.verb.delete') }), certSnaps, [], [], miscSnaps);
      return ids.length;
    });
  }

  // bulkRecognizeExpiry([id, ...], asOfDate) -> Promise<{results, errors}>
  function bulkRecognizeExpiry(ids, asOfDate) {
    return withBatch(function () {
      var snaps = snapshotCertsByIds(ids);
      var createdMiscIds = [];
      var chain = Promise.resolve();
      var results = [];
      var errors = [];
      ids.forEach(function (id) {
        chain = chain.then(function () {
          var beforeLen = CertApp.cache.miscRevenue.length;
          return safeCall(function () { return recognizeExpiry(id, asOfDate); }).then(function (r) {
            results.push(r);
            CertApp.cache.miscRevenue.slice(beforeLen).forEach(function (e) { createdMiscIds.push(e.id); });
          }).catch(function (err) { errors.push(err.message); });
        });
      });
      return chain.then(function () {
        var resultIds = results.map(function (r) { return r.id; });
        var succeededSnaps = snaps.filter(function (s) { return resultIds.indexOf(s.id) !== -1; });
        if (results.length) setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: results.length, verb: CertApp.i18n.t('wf.verb.recognize') }), succeededSnaps, [], createdMiscIds);
        return { results: results, errors: errors };
      });
    });
  }

  // bulkGraceUseExpired([id, ...], {graceUseDate, note}) -> Promise<{results, errors}>
  function bulkGraceUseExpired(ids, input) {
    return withBatch(function () {
      var snaps = snapshotCertsByIds(ids);
      var createdMiscIds = [];
      var chain = Promise.resolve();
      var results = [];
      var errors = [];
      ids.forEach(function (id) {
        chain = chain.then(function () {
          var beforeLen = CertApp.cache.miscRevenue.length;
          // input.byId carries per-certificate overrides (비고/특이사항 edited in the dialog);
          // everything else in `input` (e.g. graceUseDate) is shared across the batch.
          var perId = (input && input.byId && input.byId[id]) || {};
          var merged = Object.assign({}, input, perId);
          return safeCall(function () { return graceUseExpired(id, merged); }).then(function (rec) {
            results.push(rec);
            CertApp.cache.miscRevenue.slice(beforeLen).forEach(function (e) { createdMiscIds.push(e.id); });
          }).catch(function (err) { errors.push(err.message); });
        });
      });
      return chain.then(function () {
        var resultIds = results.map(function (r) { return r.id; });
        var succeededSnaps = snaps.filter(function (s) { return resultIds.indexOf(s.id) !== -1; });
        if (results.length) setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: results.length, verb: CertApp.i18n.t('cl.verb.grace') }), succeededSnaps, [], createdMiscIds);
        return { results: results, errors: errors };
      });
    });
  }

  // Which misc-income ledger entry a certificate SHOULD have, given its resolved state — used by
  // the ledger-sync below to backfill entries for imported records that carry misc income (C) on
  // the certificate but were never written into the Misc Revenue ledger. Grace-used certs are
  // excluded: their payout/reversal pair is booked by graceUseExpired, not a single write-off.
  function expectedMiscEntryType(rec) {
    if ((rec.arPostingAmountC || 0) <= 0) return null;
    if (rec.status === CertApp.STATUS.EXPIRED_RECOGNIZED) return 'WRITE_OFF';
    if (rec.status === CertApp.STATUS.VOID && rec.voidReason === CertApp.VOID_REASON.REFUND) return 'REFUND_PENALTY';
    return null;
  }

  // Records whose certificate carries misc income (C) but have no matching ledger entry yet.
  function findMissingMiscEntries() {
    var present = {}; // certificateId -> { type: true }
    CertApp.cache.miscRevenue.forEach(function (e) { (present[e.certificateId] = present[e.certificateId] || {})[e.type] = true; });
    return CertApp.cache.certificates.filter(function (r) {
      var type = expectedMiscEntryType(r);
      return type && !(present[r.id] && present[r.id][type]);
    });
  }

  // syncMiscRevenueLedger() -> Promise<{ created }>. Backfills the Misc Revenue ledger from the
  // certificate records so the 잡이익 원장 fully reflects every write-off / refund penalty that
  // lives on a certificate. Idempotent (skips certs that already have their entry) and undoable
  // (the created entries are tracked as the last action). Reads the entry date from the record's
  // own posting/resolution date so the ledger lands in the right period.
  function syncMiscRevenueLedger() {
    return withBatch(function () {
      // Read the ledger fresh from the DB (source of truth) rather than trusting the in-memory
      // cache, which could still be loading or stale — building the "already present" map from an
      // empty cache would treat every entry as missing and duplicate the whole ledger. Reconcile
      // the fetched rows into the cache too, so the map and the cache agree.
      return CertApp.db.getAll('miscRevenueEntries').then(function (ledger) {
        var byId = {};
        CertApp.cache.miscRevenue.forEach(function (e) { byId[e.id] = e; });
        ledger.forEach(function (e) { if (!byId[e.id]) { CertApp.cache.miscRevenue.push(e); byId[e.id] = e; } });

        var present = {};
        ledger.forEach(function (e) { (present[e.certificateId] = present[e.certificateId] || {})[e.type] = true; });
        var missing = CertApp.cache.certificates.filter(function (r) {
          var type = expectedMiscEntryType(r);
          return type && !(present[r.id] && present[r.id][type]);
        });
        if (missing.length === 0) return { created: 0 };
        var rate = Math.round(CertApp.accounting.REFUND_PENALTY_RATE * 100);
        var entries = missing.map(function (r) {
          var type = expectedMiscEntryType(r);
          var amount = r.arPostingAmountC || 0;
          var note = type === 'REFUND_PENALTY'
            ? CertApp.i18n.t('mr.refundPenaltyNote', { pct: rate, refund: ((r.refundAmount || 0)).toLocaleString('ko-KR') })
            : CertApp.i18n.t('mr.writeOffNote');
          return {
            id: CertApp.uuid(), certificateId: r.id, certificateNo: r.certificateNo, category: r.category,
            entryDate: r.miscRevPostingDate || r.refundDate || r.usedDate || r.issuedDate || todayIso(),
            type: type, amount: amount, note: note
          };
        });
        return CertApp.db.putMany('miscRevenueEntries', entries).then(function () {
          entries.forEach(function (e) { cachePut(CertApp.cache.miscRevenue, e); });
          setLastAction(CertApp.i18n.t('mr.sync.undoLabel', { n: entries.length }), [], [], entries.map(function (e) { return e.id; }));
          return { created: entries.length };
        });
      });
    });
  }

  return {
    findMissingMiscEntries: findMissingMiscEntries,
    syncMiscRevenueLedger: syncMiscRevenueLedger,
    logBulkImport: logBulkImport,
    flagDuplicateCertificateNumbers: flagDuplicateCertificateNumbers,
    reclassifyMisimportedExpiries: reclassifyMisimportedExpiries,
    issueCertificate: issueCertificate,
    useCertificate: useCertificate,
    voidCertificate: voidCertificate,
    recognizeExpiry: recognizeExpiry,
    bulkYearEndRecognition: bulkYearEndRecognition,
    graceUseExpired: graceUseExpired,
    extendExpiry: extendExpiry,
    correctRecord: correctRecord,
    deleteRecord: deleteRecord,
    deleteRecords: deleteRecords,
    undoImportBatch: undoImportBatch,
    resetAllData: resetAllData,
    bulkCorrectRecords: bulkCorrectRecords,
    recalcExpiryDates: recalcExpiryDates,
    reclassifyWriteOffs: reclassifyWriteOffs,
    bulkUseCertificates: bulkUseCertificates,
    bulkVoidCertificates: bulkVoidCertificates,
    bulkIssueCertificates: bulkIssueCertificates,
    bulkDeleteRecords: bulkDeleteRecords,
    bulkRecognizeExpiry: bulkRecognizeExpiry,
    bulkGraceUseExpired: bulkGraceUseExpired,
    getLastActionLabel: getLastActionLabel,
    getLastActionDetail: getLastActionDetail,
    dismissLastAction: dismissLastAction,
    undoLastAction: undoLastAction
  };
})();
