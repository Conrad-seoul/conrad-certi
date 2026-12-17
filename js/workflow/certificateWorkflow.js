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
  // individual rows — see withBatch() below. This shared variable is only for the few operations
  // that still log entry by entry (extending an expiry date, deleting, undo). The batches that
  // go through runBatch() carry their own id instead, so two of them running at the same time
  // cannot end up sharing — or losing — a batch id.
  var currentBatchId = null;

  function auditRow(action, before, after, note, batchId) {
    var rec = after || before;
    return {
      certificateId: rec.id,
      certificateNo: rec.certificateNo,
      ts: CertApp.nowIso(),
      action: action,
      actor: CertApp.operator.get() || null,
      note: note || null,
      batchId: batchId || null,
      before: before || null,
      after: after || null
    };
  }

  function logAudit(action, before, after, note) {
    return CertApp.db.put('auditLog', auditRow(action, before, after, note, currentBatchId));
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

  // saveImport(records, report) -> Promise. Stores one import run (see importPipeline.importFile):
  // imported rows go in directly rather than through issueCertificate(), since the import carries
  // its own row-level validation and report.
  //  1. the history entry — FIRST, so that an import which stops partway is still listed under
  //     가져오기 이력 and can be taken back with its 되돌리기 button (undoImportBatch removes the
  //     ids the entry names; the ones that never arrived are simply not there);
  //  2. the certificates;
  //  3. their audit entries, as one batch and in a few requests (one request per row made an
  //     import of the old ledger take tens of minutes).
  // Whether it worked or not, the certificates are then read back from the database, so the
  // screen shows what is actually stored. If nothing of the run arrived, its history entry is
  // taken out again.
  function saveImport(records, report) {
    var batchId = CertApp.uuid();
    function reload() {
      return CertApp.db.getAll('certificates').then(function (all) { CertApp.cache.certificates = all; });
    }
    return CertApp.db.put('importBatches', report).then(function () {
      return CertApp.db.putMany('certificates', records);
    }).then(function () {
      return CertApp.db.putMany('auditLog', records.map(function (rec) {
        return auditRow(CertApp.AUDIT_ACTION.IMPORT, null, clone(rec), null, batchId);
      }));
    }).then(reload, function (err) {
      return reload().then(function () {
        var imported = {};
        records.forEach(function (r) { imported[r.id] = true; });
        var anyArrived = CertApp.cache.certificates.some(function (r) { return imported[r.id]; });
        return anyArrived ? null : CertApp.db.remove('importBatches', report.id);
      }).then(function () { throw err; }, function () { throw err; });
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

  // stamps: certificate id -> the updatedAt this action left on it. The undo checks them, so it
  // never wipes out a change someone made to the same certificate afterwards (see checkUndoable).
  function setLastAction(label, certSnapshots, createdCertIds, createdMiscRevenueIds, miscRevenueSnapshots, stamps) {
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
      miscRevenueSnapshots: miscRevenueSnapshots || [],
      accept: {}
    };
    Object.keys(stamps || {}).forEach(function (id) { lastAction.accept[id] = [stamps[id]]; });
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
    var batchId = CertApp.uuid();
    return checkUndoable(action).then(function () { return runUndo(action, batchId); }).catch(function (err) {
      // The undo did not (fully) reach the database, or was refused: keep offering it, so it can
      // be run again (or dismissed).
      if (!lastAction) lastAction = action;
      throw err;
    });
  }

  // An undo puts back what this PC's last action changed. If one of those certificates has been
  // changed again since — by anyone, on any PC — putting the old state back would silently wipe
  // that out, so the undo is refused as a whole and nothing is written. What the action left
  // behind is recognised by the updatedAt it stamped (action.accept; an earlier, interrupted
  // attempt of this same undo adds its own stamp there).
  function checkUndoable(action) {
    var ids = Object.keys(action.accept);
    if (!ids.length) return Promise.resolve();
    var created = {};
    action.createdCertIds.forEach(function (id) { created[id] = true; });
    return CertApp.db.getMany('certificates', ids).then(function (rows) {
      var stored = {};
      rows.forEach(function (r) { stored[r.id] = r; });
      var changed = [];
      ids.forEach(function (id) {
        var now = stored[id];
        if (now && action.accept[id].indexOf(now.updatedAt) !== -1) return;
        if (!now && created[id]) return;   // issued by this action and already gone: nothing left to undo
        var known = now || findRecordOrNull(id);
        changed.push(known ? known.certificateNo : id);
        if (now) cachePut(CertApp.cache.certificates, now); else dropFromCache(id);
      });
      if (!changed.length) return;
      screenChanged();
      throw new Error(CertApp.i18n.t('undo.conflict', { certNo: changed[0], n: changed.length }));
    });
  }

  // Each step changes the cache only once the database has taken it — see "cache follows the
  // database" below. Records and audit entries go out in batches (storeMany), not one request
  // each: an undo covers as many certificates as the action it reverts.
  function runUndo(action, batchId) {
    var ops = [];

    if (action.certSnapshots.length) {
      // Put back as it was — except updatedAt, which says when the row was last written. Every
      // write sets it, an undo included: it is how another PC that was disconnected meanwhile
      // finds the rows it has to fetch again (see db-cloud.js resync).
      var now = CertApp.nowIso();
      var restored = action.certSnapshots.map(function (snap) {
        var copy = clone(snap);
        copy.updatedAt = now;
        if (action.accept[copy.id]) action.accept[copy.id].push(now);   // see checkUndoable
        return copy;
      });
      var undoAudits = restored.map(function (copy) {
        var current = findRecordOrNull(copy.id);
        return auditRow(CertApp.AUDIT_ACTION.UNDO, current ? clone(current) : null, clone(copy), null, batchId);
      });
      ops.push(storeMany('certificates', restored).then(function () {
        return storeMany('auditLog', undoAudits);
      }));
    }

    if (action.createdCertIds.length) {
      var certIdSet = {};
      action.createdCertIds.forEach(function (id) { certIdSet[id] = true; });
      var removedSnaps = CertApp.cache.certificates.filter(function (r) { return certIdSet[r.id]; }).map(clone);
      ops.push(CertApp.db.removeMany('certificates', action.createdCertIds).then(function () {
        CertApp.cache.certificates = CertApp.cache.certificates.filter(function (r) { return !certIdSet[r.id]; });
        return storeMany('auditLog', removedSnaps.map(function (snap) { return auditRow(CertApp.AUDIT_ACTION.UNDO, snap, null, null, batchId); }));
      }));
    }

    if (action.miscRevenueSnapshots.length) ops.push(storeMany('miscRevenueEntries', action.miscRevenueSnapshots));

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

  // ---------- nobody else changed it first ----------
  // A change is built on the copy this PC holds. If another PC has changed, deleted or issued the
  // same certificate meanwhile and this PC has not heard of it (it was disconnected, or the two
  // saves are seconds apart), saving anyway would silently wipe out the other change — the later
  // save used to win, whole record. So right before writing, the stored copies are read and
  // compared with what each change was built on (updatedAt, which every write sets):
  //  - changed elsewhere: refused, and the stored copy is put on screen;
  //  - deleted elsewhere: refused, and it leaves the screen;
  //  - a new number (issue, or a rename) that is already stored: refused as a duplicate, and the
  //    certificate holding it appears on screen.
  // checkFresh(changes) -> Promise<Array<Error|null>>, one verdict per change. One or two reads
  // for the whole lot. This closes the gap from "since this PC last heard" (hours, for one that
  // slept) down to the moment between this read and the write; closing that last moment too
  // would need a rule inside the database itself.
  function checkFresh(changes) {
    var ids = [], numbers = [];
    changes.forEach(function (c) {
      if (c.before) ids.push(c.rec.id);
      if (!c.before || c.renamed) numbers.push(c.rec.certificateNo);
    });
    return Promise.all([
      ids.length ? CertApp.db.getMany('certificates', ids) : [],
      numbers.length ? CertApp.db.getManyBy('certificates', 'certificateNo', numbers) : []
    ]).then(function (read) {
      var stored = {};
      read[0].forEach(function (r) { stored[r.id] = r; });
      var touched = false;
      var verdicts = changes.map(function (c) {
        if (c.before) {
          var now = stored[c.rec.id];
          if (!now) {
            dropFromCache(c.rec.id);
            touched = true;
            return new Error(CertApp.i18n.t('wf.conflict.deleted', { certNo: c.before.certificateNo }));
          }
          if ((now.updatedAt || null) !== (c.before.updatedAt || null)) {
            cachePut(CertApp.cache.certificates, now);
            touched = true;
            return new Error(CertApp.i18n.t('wf.conflict.changed', { certNo: c.before.certificateNo }));
          }
        }
        if (!c.before || c.renamed) {
          var holders = read[1].filter(function (r) { return r.certificateNo === c.rec.certificateNo && r.id !== c.rec.id; });
          if (holders.length) {
            holders.forEach(function (r) { cachePut(CertApp.cache.certificates, r); });
            touched = true;
            return new Error(CertApp.i18n.t('cl.bulkIssue.duplicateCertNo', { certNo: c.rec.certificateNo }));
          }
        }
        return null;
      });
      if (touched) screenChanged();
      return verdicts;
    });
  }

  // A certificate that turned out to be deleted elsewhere: off the screen, with its ledger entries.
  function dropFromCache(id) {
    CertApp.cache.certificates = CertApp.cache.certificates.filter(function (r) { return r.id !== id; });
    CertApp.cache.miscRevenue = CertApp.cache.miscRevenue.filter(function (e) { return e.certificateId !== id; });
  }

  // The cache changed without a save of this PC's own behind it: have the screen redraw.
  function screenChanged() {
    if (CertApp.router && CertApp.router.dataChanged) CertApp.router.dataChanged();
  }

  function persist(rec) {
    rec.updatedAt = CertApp.nowIso();
    return CertApp.db.put('certificates', rec).then(function () {
      cachePut(CertApp.cache.certificates, rec);
      return rec;
    });
  }

  // storeMany(store, records) -> Promise. Many records in few requests: SAVE_CHUNK per request,
  // one request after another. Each chunk goes into the cache as soon as the database has taken
  // it, so when the connection drops partway the screen shows exactly the part that was stored.
  var SAVE_CHUNK = 200;
  var CACHE_OF = { certificates: 'certificates', miscRevenueEntries: 'miscRevenue' };
  function storeMany(store, records) {
    var chain = Promise.resolve();
    function send(part) {
      return CertApp.db.putMany(store, part).then(function () {
        var key = CACHE_OF[store];
        if (key) part.forEach(function (r) { cachePut(CertApp.cache[key], r); });
      });
    }
    for (var i = 0; i < records.length; i += SAVE_CHUNK) {
      (function (part) { chain = chain.then(function () { return send(part); }); })(records.slice(i, i + SAVE_CHUNK));
    }
    return chain;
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

  // ---------- a change is planned first, then saved ----------
  // Every business change is first PLANNED: checked against the rules and built on a copy of the
  // record, together with what goes with it —
  //     { before, rec, ledgerEntries, action, note }
  // — with nothing written yet (the plan* functions; they throw when the change is not allowed).
  // saveOne() then stores one plan, and saveChanges() stores many plans in a few requests.

  function saveOne(change) {
    return checkFresh([change]).then(function (verdicts) {
      if (verdicts[0]) throw verdicts[0];
      return persist(change.rec);
    }).then(function () {
      return afterSaved(change.ledgerEntries, change.action, change.before, clone(change.rec), change.note);
    }).then(function () { return change.rec; });
  }

  // saveChanges(changes, batchId) -> Promise<outcomes>, one per change and in the same order:
  //     { saved, ledgerSaved, error }
  // Never rejects. SAVE_CHUNK changes at a time: first the check that nobody else changed them
  // (checkFresh), then their certificates in one request, then — only once those are stored —
  // their ledger entries in one request and their audit entries in another, side by side. So a
  // batch is a handful of requests whatever its size, where one request per certificate and per
  // audit entry made a few hundred rows take minutes.
  //  - changed, deleted or already issued elsewhere: that row is refused (saved false, error set)
  //    and the rest of the chunk goes ahead;
  //  - the certificate request failed: none of that chunk changed (saved false, error set);
  //  - the certificates are stored but the ledger or audit request failed: saved true and error
  //    set — the screen shows the change, and the caller reports what is missing.
  function saveChanges(changes, batchId) {
    var outcomes = changes.map(function () { return { saved: false, ledgerSaved: false, error: null }; });

    // part: the rows of one chunk that passed the check; mine: their outcomes.
    function store(part, mine) {
      var now = CertApp.nowIso();
      part.forEach(function (c) { c.rec.updatedAt = now; });
      return CertApp.db.putMany('certificates', part.map(function (c) { return c.rec; })).then(function () {
        part.forEach(function (c) { cachePut(CertApp.cache.certificates, c.rec); });
        mine.forEach(function (o) { o.saved = true; });
        var ledger = [];
        part.forEach(function (c) { ledger = ledger.concat(c.ledgerEntries || []); });
        var ledgerSave = !ledger.length ? Promise.resolve()
          : CertApp.db.putMany('miscRevenueEntries', ledger).then(function () {
            ledger.forEach(function (e) { cachePut(CertApp.cache.miscRevenue, e); });
            mine.forEach(function (o) { o.ledgerSaved = true; });
          });
        var audits = part.map(function (c) { return auditRow(c.action, c.before, clone(c.rec), c.note, batchId); });
        return settle([ledgerSave, CertApp.db.putMany('auditLog', audits)]);
      });
    }

    function saveChunk(start) {
      var asked = changes.slice(start, start + SAVE_CHUNK);
      var askedOutcomes = outcomes.slice(start, start + SAVE_CHUNK);
      return checkFresh(asked).then(function (verdicts) {
        var part = [], mine = [];
        asked.forEach(function (c, k) {
          if (verdicts[k]) askedOutcomes[k].error = verdicts[k];
          else { part.push(c); mine.push(askedOutcomes[k]); }
        });
        return part.length ? store(part, mine) : null;
      }).catch(function (err) {
        // The check could not be read, or a write failed: every row of the chunk that was not
        // already refused is reported — as untouched, or as stored but missing its ledger/audit entry.
        err = err || new Error('Save failed.');
        askedOutcomes.forEach(function (o) {
          if (o.error) return;
          o.error = o.saved ? new Error(CertApp.i18n.t('wf.followUpFailed', { msg: err.message })) : err;
        });
      });
    }

    var chain = Promise.resolve();
    for (var start = 0; start < changes.length; start += SAVE_CHUNK) {
      (function (s) { chain = chain.then(function () { return saveChunk(s); }); })(start);
    }
    return chain.then(function () { return outcomes; });
  }

  // runBatch(rows[, batchId]) -> Promise<results>, one per row and in the same order:
  //     { change, saved, ledgerSaved, error }
  // rows[i] = { keys, plan }: plan() returns the row's change or throws. Each row stands on its
  // own — one that is not allowed, or whose certificate another save still holds (see claim), is
  // reported in its result and the others go ahead. The rows that go ahead hold their
  // certificates until the whole batch is stored.
  function runBatch(rows, batchId) {
    batchId = batchId || CertApp.uuid();
    var results = rows.map(function () { return { change: null, saved: false, ledgerSaved: false, error: null }; });
    var accepted = [], held = [];
    rows.forEach(function (row, i) {
      try {
        var change = row.plan();
        if (saving['reset:all']) throw new Error(CertApp.i18n.t('wf.resetRunning'));
        var taken = row.keys.filter(function (k) { return saving[k]; })[0];
        if (taken) throw new Error(CertApp.i18n.t('wf.stillSaving', { certNo: certNoOfClaim(taken) }));
        row.keys.forEach(function (k) { saving[k] = true; held.push(k); });
        results[i].change = change;
        accepted.push(i);
      } catch (err) { results[i].error = err; }
    });
    function release() { held.forEach(function (k) { delete saving[k]; }); }
    return saveChanges(accepted.map(function (i) { return results[i].change; }), batchId).then(function (outcomes) {
      release();
      accepted.forEach(function (i, k) {
        results[i].saved = outcomes[k].saved;
        results[i].ledgerSaved = outcomes[k].ledgerSaved;
        results[i].error = outcomes[k].error;
      });
      return results;
    }, function (err) { release(); throw err; });
  }

  // What a batch reports, and what its undo covers. A row is DONE when everything about it was
  // stored. The undo covers every row whose certificate was stored — also one whose ledger or
  // audit entry then failed, because its certificate did change and must be revertible.
  function finishBatch(results, verbKey) {
    var stored = results.filter(function (r) { return r.saved; });
    var createdMiscIds = [];
    stored.forEach(function (r) {
      if (r.ledgerSaved) r.change.ledgerEntries.forEach(function (e) { createdMiscIds.push(e.id); });
    });
    if (stored.length) {
      var label = CertApp.i18n.t('cl.toast.bulkDone', { n: stored.length, verb: CertApp.i18n.t(verbKey) });
      var issued = stored.filter(function (r) { return !r.change.before; });
      var stamps = {};
      stored.forEach(function (r) { stamps[r.change.rec.id] = r.change.rec.updatedAt; });
      if (issued.length === stored.length) setLastAction(label, [], stored.map(function (r) { return r.change.rec.id; }), createdMiscIds, [], stamps);
      else setLastAction(label, stored.map(function (r) { return r.change.before; }), [], createdMiscIds, [], stamps);
    }
    return {
      done: results.filter(function (r) { return !r.error; }),
      errors: results.filter(function (r) { return r.error; }).map(function (r) { return r.error.message; })
    };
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

  function planIssue(input) {
    if (!input.certificateNo) throw new Error('Certificate No. is required.');
    if (!input.category) throw new Error('Category is required.');
    if (input.amountA === null || input.amountA === undefined || input.amountA <= 0) {
      throw new Error('Amount must be a positive number.');
    }
    // Checked against the live cache. A number repeated within one bulk-issue batch is not in
    // the cache yet (the batch is stored in one go) — bulkIssueCertificates catches that itself.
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

    return { before: null, rec: rec, ledgerEntries: [], action: CertApp.AUDIT_ACTION.ISSUE, note: null };
  }

  function issueCertificate(input) {
    return claim(['no:' + input.certificateNo], function () { return saveOne(planIssue(input)); });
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
  function planUse(id, input) {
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
    return { before: before, rec: rec, ledgerEntries: [], action: CertApp.AUDIT_ACTION.USE, note: null };
  }

  function useCertificate(id, input) {
    return claim(['id:' + id], function () { return saveOne(planUse(id, input)); });
  }

  // voidCertificate(id, {reason: 'MISPRINT'|'REFUND', refundDate}) -> Promise<CertificateRecord>
  function planVoid(id, input) {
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
    return { before: before, rec: rec, ledgerEntries: ledgerEntries, action: CertApp.AUDIT_ACTION.VOID, note: null };
  }

  function voidCertificate(id, input) {
    return claim(['id:' + id], function () { return saveOne(planVoid(id, input)); });
  }

  // recognizeExpiry(id, asOfDate) -> Promise<CertificateRecord>
  // Write-off for a certificate nobody claimed. GC posts 100% straight to revenue (B);
  // SC posts 100% to misc income (C) since no service was ever delivered — see accounting.js.
  function planRecognize(id, asOfDate) {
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

    return { before: before, rec: rec, ledgerEntries: ledgerEntries, action: CertApp.AUDIT_ACTION.EXPIRE_RECOGNIZE, note: null };
  }

  function recognizeExpiry(id, asOfDate) {
    return claim(['id:' + id], function () { return saveOne(planRecognize(id, asOfDate)); });
  }

  // bulkYearEndRecognition(asOfDate) -> Promise<CertificateRecord[]>
  function bulkYearEndRecognition(asOfDate) {
    asOfDate = asOfDate || todayIso();
    var ids = CertApp.calculationEngine.computeExpiryQueue(asOfDate).map(function (item) { return item.record.id; });
    return bulkRecognizeExpiry(ids, asOfDate).then(function (out) {
      if (out.errors.length) throw new Error(out.errors[0]);
      return out.results;
    });
  }

  // graceUseExpired(id, {graceUseDate, note}) -> Promise<CertificateRecord>
  // Customer shows up (up to 5 years from issue) to use an SC certificate that was already
  // written off at year-end (100% sitting in AR Posting/misc income). Releases 90% of that
  // back into real revenue and permanently keeps 10% as misc income. GC never reaches this
  // state (no grace concept — see accounting.js), so it's blocked here.
  function planGraceUse(id, input) {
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

    var pair = graceEntries(rec, graceUseDate, payoutAmount, input && input.note);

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
    return { before: before, rec: rec, ledgerEntries: pair, action: CertApp.AUDIT_ACTION.GRACE_USE, note: null };
  }

  // The two ledger entries of a grace use: the payout (the 90% released to revenue) and the
  // reversal that takes the same amount back out of misc income.
  function graceEntries(rec, graceUseDate, payoutAmount, note) {
    function entry(type, amount, noteKey) {
      return {
        id: CertApp.uuid(), certificateId: rec.id, certificateNo: rec.certificateNo, category: rec.category,
        entryDate: graceUseDate, type: type, amount: amount,
        note: note || CertApp.i18n.t(noteKey, { certNo: rec.certificateNo })
      };
    }
    return [
      entry('GRACE_USE_PAYOUT', payoutAmount, 'mr.gracePayoutNote'),
      entry('GRACE_USE_REVERSAL', -payoutAmount, 'mr.graceReversalNote')
    ];
  }

  function graceUseExpired(id, input) {
    return claim(['id:' + id], function () { return saveOne(planGraceUse(id, input)); });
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
          return saveOne({ before: before, rec: rec, ledgerEntries: [], action: CertApp.AUDIT_ACTION.EXTEND_EXPIRY, note: note });
        });
      }).then(function (rec) {
        var stamps = {};
        stamps[rec.id] = rec.updatedAt;
        setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: 1, verb: CertApp.i18n.t('eq.extend.verb') }), snaps, [], [], [], stamps);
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
  function planCorrect(id, patch, note) {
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

    return {
      before: before, rec: rec, ledgerEntries: [], action: CertApp.AUDIT_ACTION.CORRECT, note: note,
      renamed: certNoChanged, oldCertNo: oldCertNo
    };
  }

  // Renaming a record's certificateNo may have resolved a duplicate — if exactly one other record
  // still carries the OLD number (the sibling this one used to collide with) and that sibling is
  // flagged needsReview, the duplicate that flagged it no longer exists, so clear it too rather
  // than leaving it stuck in the "needs review" filter for a problem that's already fixed. If 2+
  // others still share the old number, a real conflict remains among them, so their flags are
  // left alone. Called once the rename itself is stored; returns the sibling's change, or null.
  function planSiblingFix(change) {
    if (!change.renamed) return null;
    var others = CertApp.cache.certificates.filter(function (r) { return r.id !== change.rec.id && r.certificateNo === change.oldCertNo; });
    if (others.length !== 1 || !others[0].needsReview) return null;
    var before = clone(others[0]);
    var rec = clone(before);
    rec.needsReview = false;
    return {
      before: before, rec: rec, ledgerEntries: [], action: CertApp.AUDIT_ACTION.CORRECT,
      note: CertApp.i18n.t('cl.autoResolvedDupNote', { certNo: change.rec.certificateNo })
    };
  }

  // The certificate itself, plus its new number while a rename is on its way.
  function correctKeys(id, patch) {
    var rec = findRecordOrNull(id);
    var renames = patch.certificateNo !== undefined && rec && patch.certificateNo !== rec.certificateNo;
    return ['id:' + id].concat(renames ? ['no:' + patch.certificateNo] : []);
  }

  function correctRecord(id, patch, note) {
    return claim(correctKeys(id, patch), function () {
      var change = planCorrect(id, patch, note);
      return saveOne(change).then(function () {
        var fix = planSiblingFix(change);
        return fix ? saveOne(fix) : null;
      }).then(function () { return change.rec; });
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
      var batchId = CertApp.uuid();

      // Ledger entries first, then the certificates; each leaves the cache only once the database
      // has dropped it. If the second step fails the certificates are still listed, so the delete
      // can simply be run again — the other order would strand ledger entries of certificates
      // that no longer exist, with no screen to remove them from.
      // The audit entries follow as one batch in a few requests: a category reset or an import
      // undo deletes thousands of certificates, and one request each, all at once, could not be
      // relied on to get through.
      return CertApp.db.removeMany('miscRevenueEntries', miscIdsToRemove).then(function () {
        CertApp.cache.miscRevenue = CertApp.cache.miscRevenue.filter(function (e) { return !miscIdSet[e.id]; });
        return CertApp.db.removeMany('certificates', ids);
      }).then(function () {
        CertApp.cache.certificates = CertApp.cache.certificates.filter(function (r) { return !idSet[r.id]; });
        return CertApp.db.putMany('auditLog', deletedSnaps.map(function (snap) {
          return auditRow(CertApp.AUDIT_ACTION.DELETE, snap, null, null, batchId);
        }));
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
    var now = CertApp.nowIso();
    var flagged = snaps.map(function (snap) {
      var copy = clone(snap);   // a copy: the cache gets it once it is saved
      copy.needsReview = true;
      copy.updatedAt = now;
      return copy;
    });
    var flagStamps = {};
    flagged.forEach(function (copy) { flagStamps[copy.id] = now; });
    return storeMany('certificates', flagged).then(function () {
      setLastAction(CertApp.i18n.t('cl.toast.bulkDone', { n: toFlag.length, verb: CertApp.i18n.t('wf.verb.flagDup') }), snaps, [], [], [], flagStamps);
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
    return runBatch(toFix.map(function (x) {
      return { keys: ['id:' + x.rec.id], plan: function () {
        var before = clone(x.rec);
        var fixed = clone(before);   // a copy: the cache gets it once it is saved
        fixed.status = x.correct;
        fixed.graceUseDate = x.correct === CertApp.STATUS.GRACE_USED ? (fixed.graceUseDate || fixed.usedDate) : null;
        return { before: before, rec: fixed, ledgerEntries: [], action: CertApp.AUDIT_ACTION.CORRECT, note: CertApp.i18n.t('ie.reclassify.note') };
      } };
    })).then(function (results) {
      var summary = finishBatch(results, 'ie.reclassify.verb');
      // A repair that did not go through completely is reported as failed; what was stored is
      // on screen and covered by the undo, and running the repair again picks up the rest.
      var failed = results.filter(function (r) { return r.error; })[0];
      if (failed) throw failed.error;
      var grace = summary.done.filter(function (r) { return r.change.rec.status === CertApp.STATUS.GRACE_USED; }).length;
      return { count: summary.done.length, used: summary.done.length - grace, grace: grace };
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

  // ---------- bulk variants: plan every row, store them together, record ONE undoable action ----------
  // Each row is checked on its own (one bad row doesn't abort the rest) — errors are collected
  // and returned alongside the successes — and the rows that pass are stored together in a few
  // requests (see runBatch / saveChanges). The undo keeps the "before" state of every row whose
  // certificate was stored (see finishBatch).

  // bulkCorrectRecords({id: patch, ...}, note) -> Promise<{count, errors, failedIds}>
  // note is an optional free-text reason recorded on each row's audit entry (see logAudit) —
  // lets the person saving explain WHY, not just show what changed.
  function bulkCorrectRecords(patchesById, note) {
    var ids = Object.keys(patchesById);
    var batchId = CertApp.uuid();
    var newNos = {};   // numbers this batch is renaming records to: two rows cannot take the same one
    return runBatch(ids.map(function (id) {
      return { keys: correctKeys(id, patchesById[id]), plan: function () {
        var change = planCorrect(id, patchesById[id], note);
        if (change.renamed) {
          if (newNos[change.rec.certificateNo]) throw new Error(CertApp.i18n.t('cl.bulkIssue.duplicateCertNo', { certNo: change.rec.certificateNo }));
          newNos[change.rec.certificateNo] = true;
        }
        return change;
      } };
    }), batchId).then(function (results) {
      // Second, small batch: records whose duplicate was just renamed away (see planSiblingFix).
      var fixes = [], seen = {};
      results.forEach(function (r) {
        var fix = r.saved ? planSiblingFix(r.change) : null;
        if (fix && !seen[fix.rec.id]) { seen[fix.rec.id] = true; fixes.push(fix); }
      });
      var siblings = !fixes.length ? Promise.resolve()
        : runBatch(fixes.map(function (fix) { return { keys: ['id:' + fix.rec.id], plan: function () { return fix; } }; }), batchId);
      return siblings.then(function () {
        var summary = finishBatch(results, 'wf.verb.correct');
        return { count: summary.done.length, errors: summary.errors, failedIds: unchangedIds(ids, results) };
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
    var ids = Object.keys(inputsById);
    return runBatch(ids.map(function (id) {
      return { keys: ['id:' + id], plan: function () { return planUse(id, inputsById[id]); } };
    })).then(function (results) {
      var summary = finishBatch(results, 'cl.verb.use');
      return { count: summary.done.length, errors: summary.errors, failedIds: unchangedIds(ids, results) };
    });
  }

  // The ids of a batch (in the order given) whose certificate was left unchanged — refused, or
  // not stored. The list screen keeps exactly these ticked, and what was typed into them, for
  // another try. A certificate that was stored but whose ledger or audit entry was not is not
  // among them: it has changed, so trying again would only be refused.
  function unchangedIds(ids, results) {
    return ids.filter(function (id, i) { return !results[i].saved; });
  }

  // bulkVoidCertificates([id, ...], {reason, refundDate}) -> Promise<{count, errors, failedIds}>
  function bulkVoidCertificates(ids, input) {
    return runBatch(ids.map(function (id) {
      return { keys: ['id:' + id], plan: function () { return planVoid(id, input); } };
    })).then(function (results) {
      var summary = finishBatch(results, 'cl.verb.void');   // undo also removes the refund-penalty bookings
      return { count: summary.done.length, errors: summary.errors, failedIds: unchangedIds(ids, results) };
    });
  }

  // bulkIssueCertificates([input, ...]) -> Promise<{createdIds, errors, failed}>
  // failed lists the inputs that were not issued as {index, certificateNo, message} — index into
  // inputsArray — so the issue form can keep exactly those rows for another try.
  function bulkIssueCertificates(inputsArray) {
    var numbers = {};   // numbers already taken by an earlier row of this same batch
    return runBatch(inputsArray.map(function (input) {
      return { keys: ['no:' + input.certificateNo], plan: function () {
        if (numbers[input.certificateNo]) throw new Error(CertApp.i18n.t('cl.bulkIssue.duplicateCertNo', { certNo: input.certificateNo }));
        var change = planIssue(input);
        numbers[input.certificateNo] = true;
        return change;
      } };
    })).then(function (results) {
      finishBatch(results, 'cl.verb.issue');
      var createdIds = [], errors = [], failed = [];
      results.forEach(function (r, index) {
        if (!r.error) { createdIds.push(r.change.rec.id); return; }
        var certNo = inputsArray[index].certificateNo;
        errors.push(certNo + ': ' + r.error.message);
        failed.push({ index: index, certificateNo: certNo, message: r.error.message });
      });
      return { createdIds: createdIds, errors: errors, failed: failed };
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
    return runBatch(ids.map(function (id) {
      return { keys: ['id:' + id], plan: function () { return planRecognize(id, asOfDate); } };
    })).then(function (results) {
      var summary = finishBatch(results, 'wf.verb.recognize');
      return { results: summary.done.map(function (r) { return r.change.rec; }), errors: summary.errors };
    });
  }

  // bulkGraceUseExpired([id, ...], {graceUseDate, note}) -> Promise<{results, errors, failedIds}>
  function bulkGraceUseExpired(ids, input) {
    return runBatch(ids.map(function (id) {
      // input.byId carries per-certificate overrides (비고/특이사항 edited in the dialog);
      // everything else in `input` (e.g. graceUseDate) is shared across the batch.
      var perId = (input && input.byId && input.byId[id]) || {};
      var merged = Object.assign({}, input, perId);
      return { keys: ['id:' + id], plan: function () { return planGraceUse(id, merged); } };
    })).then(function (results) {
      var summary = finishBatch(results, 'cl.verb.grace');
      return { results: summary.done.map(function (r) { return r.change.rec; }), errors: summary.errors, failedIds: unchangedIds(ids, results) };
    });
  }

  // ---------- 잡이익 원장 동기화 ----------
  // The ledger entries the certificates call for but the ledger does not hold.
  //  - A write-off or a refund penalty that lives on the certificate: imported records carry the
  //    misc income (C) on the certificate but were never written into the ledger; and a
  //    certificate can be stored while its ledger entry is not (the connection dropped in between).
  //  - The payout/reversal pair of a grace use that was stored without it, for the same reason.
  //    Only for a certificate whose write-off is in the ledger: one that was imported as already
  //    grace-used shows just the end result (90% revenue, 10% misc income) and never had ledger
  //    entries — those are left as they are.
  //  - The write-off of a certificate that was grace-used here before its write-off had been put
  //    into the ledger (it came from the old Excel ledger, and the sync used to skip grace-used
  //    certificates). Without it the ledger holds the reversal (-90%) with nothing to reverse,
  //    and that certificate's misc income reads negative instead of the 10% that is kept.

  // The single write-off / refund-penalty entry a certificate should have, by its state.
  function expectedMiscEntryType(rec) {
    if ((rec.arPostingAmountC || 0) <= 0) return null;
    if (rec.status === CertApp.STATUS.EXPIRED_RECOGNIZED) return 'WRITE_OFF';
    if (rec.status === CertApp.STATUS.VOID && rec.voidReason === CertApp.VOID_REASON.REFUND) return 'REFUND_PENALTY';
    return null;
  }

  // missingLedgerEntries(ledger) -> the entries to create, given the ledger as it is. The entry
  // date comes from the record's own posting/resolution date, so it lands in the right period.
  function missingLedgerEntries(ledger) {
    var present = {};   // certificateId -> { type: true }
    ledger.forEach(function (e) { (present[e.certificateId] = present[e.certificateId] || {})[e.type] = true; });
    var rate = Math.round(CertApp.accounting.REFUND_PENALTY_RATE * 100);
    var entries = [];
    CertApp.cache.certificates.forEach(function (r) {
      var has = present[r.id] || {};
      var type = expectedMiscEntryType(r);
      function entry(entryType, entryDate, amount, note) {
        return {
          id: CertApp.uuid(), certificateId: r.id, certificateNo: r.certificateNo, category: r.category,
          entryDate: entryDate, type: entryType, amount: amount, note: note
        };
      }
      if (type && !has[type]) {
        entries.push(entry(type, r.miscRevPostingDate || r.refundDate || r.usedDate || r.issuedDate || todayIso(), r.arPostingAmountC || 0,
          type === 'REFUND_PENALTY'
            ? CertApp.i18n.t('mr.refundPenaltyNote', { pct: rate, refund: ((r.refundAmount || 0)).toLocaleString('ko-KR') })
            : CertApp.i18n.t('mr.writeOffNote')));
      }
      if (r.status !== CertApp.STATUS.GRACE_USED) return;
      // The whole sale price was written off (see accounting.computeWriteOffSplit), on the
      // posting date the certificate carries — else the day it was written off (its usedDate).
      var writeOffInLedger = !!has.WRITE_OFF;
      if (!writeOffInLedger && has.GRACE_USE_REVERSAL && (r.amountA || 0) > 0) {
        entries.push(entry('WRITE_OFF', r.miscRevPostingDate || r.usedDate || r.graceUseDate, r.amountA, CertApp.i18n.t('mr.writeOffNote')));
        writeOffInLedger = true;
      }
      if (writeOffInLedger && (r.outletPostingAmountB || 0) > 0) {
        graceEntries(r, r.graceUseDate || todayIso(), r.outletPostingAmountB, null).forEach(function (e) {
          if (!has[e.type]) entries.push(e);
        });
      }
    });
    return entries;
  }

  // What the sync would create right now, going by what is on screen (for its confirm dialog).
  function findMissingMiscEntries() {
    return missingLedgerEntries(CertApp.cache.miscRevenue);
  }

  // syncMiscRevenueLedger() -> Promise<{ created }>. Creates the missing entries. Idempotent
  // (what is already there is not created again) and undoable (the created entries are tracked
  // as the last action).
  function syncMiscRevenueLedger() {
    // Read the ledger fresh from the DB (source of truth) rather than trusting the in-memory
    // cache, which could still be loading or stale — building the "already present" map from an
    // empty cache would treat every entry as missing and duplicate the whole ledger. Reconcile
    // the fetched rows into the cache too, so the map and the cache agree.
    return CertApp.db.getAll('miscRevenueEntries').then(function (ledger) {
      var byId = {};
      CertApp.cache.miscRevenue.forEach(function (e) { byId[e.id] = e; });
      ledger.forEach(function (e) { if (!byId[e.id]) { CertApp.cache.miscRevenue.push(e); byId[e.id] = e; } });

      var entries = missingLedgerEntries(ledger);
      if (entries.length === 0) return { created: 0 };
      return storeMany('miscRevenueEntries', entries).then(function () {
        setLastAction(CertApp.i18n.t('mr.sync.undoLabel', { n: entries.length }), [], [], entries.map(function (e) { return e.id; }));
        return { created: entries.length };
      });
    });
  }

  // ---------- taking back today's issue or use (any user) ----------
  // A general user cannot edit a certificate (that is admin only, see access.js), so a mistaken
  // issue or use could be put right only from the undo bar — which only the PC that did it shows,
  // and only until its next action or a reload. Here a certificate issued or used TODAY can be
  // taken back by anyone, from its detail panel and with a reason, as long as it is still exactly
  // as that issue or use left it:
  //  - a use: the certificate is put back as it was just before (the use's audit entry holds it);
  //  - an issue: the certificate is deleted, so its number can be issued again correctly (the
  //    audit log keeps what was issued).
  // Anything older, or changed since, is for an admin to correct. The other certificates of the
  // same action (one bulk use or bulk issue: one batchId) can be taken back together with it.
  var TAKE_BACK_ACTIONS = [CertApp.AUDIT_ACTION.USE, CertApp.AUDIT_ACTION.ISSUE];

  // The same record, apart from when it was last written.
  function sameContent(a, b) {
    if (!a || !b) return false;
    var keys = {};
    Object.keys(a).concat(Object.keys(b)).forEach(function (k) { keys[k] = true; });
    return Object.keys(keys).every(function (k) {
      if (k === 'updatedAt') return true;
      return JSON.stringify(a[k] === undefined ? null : a[k]) === JSON.stringify(b[k] === undefined ? null : b[k]);
    });
  }

  function madeToday(entry) { return !!entry.ts && CertApp.formatLocalDate(new Date(entry.ts)) === todayIso(); }

  // The newest issue or use of today that the certificate still shows exactly as it left it. An
  // issue followed by a use that was taken back again counts: the certificate is as issued.
  function takeBackEntry(rec, entries) {
    if (!rec) return null;
    return entries.filter(function (e) {
      if (TAKE_BACK_ACTIONS.indexOf(e.action) === -1 || e.certificateId !== rec.id || !e.after || !madeToday(e)) return false;
      if (e.action === CertApp.AUDIT_ACTION.USE && !e.before) return false;
      return sameContent(rec, e.after);
    }).sort(function (a, b) { return a.ts < b.ts ? 1 : -1; })[0] || null;
  }

  // For the detail panel, from what it has already read: null, or { kind: 'USE'|'ISSUE', ts, actor }.
  function takeBackInfo(rec, entries) {
    var entry = takeBackEntry(rec, entries || []);
    return entry ? { kind: entry.action, ts: entry.ts, actor: entry.actor || null } : null;
  }

  // What was just read from the database is what the screen shows.
  function showStored(id, rec) {
    var mine = findRecordOrNull(id);
    if (rec && (!mine || mine.updatedAt !== rec.updatedAt)) { cachePut(CertApp.cache.certificates, rec); screenChanged(); }
    else if (!rec && mine) { dropFromCache(id); screenChanged(); }
  }

  // Reads, fresh from the database, what can be taken back for this certificate:
  //     null, or { entry, rec, others: [{ entry, rec }] }
  function readTakeBack(certificateId) {
    return Promise.all([
      CertApp.db.getMany('certificates', [certificateId]),
      CertApp.db.getAllBy('auditLog', 'certificateId', certificateId)
    ]).then(function (read) {
      var rec = read[0][0] || null;
      showStored(certificateId, rec);
      var entry = takeBackEntry(rec, read[1]);
      if (!entry) return null;
      var plan = { entry: entry, rec: rec, others: [] };
      if (!entry.batchId) return plan;
      return CertApp.db.getAllBy('auditLog', 'batchId', entry.batchId).then(function (batch) {
        var mates = {};
        batch.forEach(function (e) {
          if (e.certificateId && e.certificateId !== certificateId && e.action === entry.action) mates[e.certificateId] = e;
        });
        var ids = Object.keys(mates);
        if (!ids.length) return plan;
        return CertApp.db.getMany('certificates', ids).then(function (rows) {
          rows.forEach(function (r) {
            if (takeBackEntry(r, [mates[r.id]])) plan.others.push({ entry: mates[r.id], rec: r });
          });
          plan.others.sort(function (a, b) { return a.rec.certificateNo < b.rec.certificateNo ? -1 : 1; });
          return plan;
        });
      });
    });
  }

  // takeBackOptions(certificateId) -> Promise<null | { kind, certificateNo, ts, actor, others: [{ id, certificateNo }] }>
  function takeBackOptions(certificateId) {
    return readTakeBack(certificateId).then(function (plan) {
      if (!plan) return null;
      return {
        kind: plan.entry.action, certificateNo: plan.rec.certificateNo, ts: plan.entry.ts, actor: plan.entry.actor || null,
        others: plan.others.map(function (o) { return { id: o.rec.id, certificateNo: o.rec.certificateNo }; })
      };
    });
  }

  // takeBack(certificateId, { reason, withOthers }) -> Promise<{ count, errors }>. Everything is
  // read again first, so what is taken back is what the database holds at this moment; the write
  // itself is checked once more (checkFresh). Rejects when nothing was taken back.
  function takeBack(certificateId, options) {
    options = options || {};
    var reason = String(options.reason || '').trim();
    if (!reason) return Promise.reject(new Error(CertApp.i18n.t('tb.reasonRequired')));
    return readTakeBack(certificateId).then(function (plan) {
      if (!plan) throw new Error(CertApp.i18n.t('tb.notAvailable'));
      var items = [{ entry: plan.entry, rec: plan.rec }].concat(options.withOthers ? plan.others : []);
      var isUse = plan.entry.action === CertApp.AUDIT_ACTION.USE;
      var note = CertApp.i18n.t(isUse ? 'tb.note.USE' : 'tb.note.ISSUE', { reason: reason });
      return claimOrReject(items.map(function (it) { return 'id:' + it.rec.id; }), function () {
        return isUse ? putBackUses(items, note) : removeIssues(items, note);
      });
    }).then(function (out) {
      forgetLastActionOf(out.ids);
      if (!out.count) throw new Error(out.errors[0] || CertApp.i18n.t('tb.notAvailable'));
      return { count: out.count, errors: out.errors };
    });
  }

  function putBackUses(items, note) {
    var changes = items.map(function (it) {
      return { before: it.rec, rec: clone(it.entry.before), ledgerEntries: [], action: CertApp.AUDIT_ACTION.UNDO, note: note };
    });
    return saveChanges(changes, CertApp.uuid()).then(function (outcomes) {
      var ids = [], errors = [];
      outcomes.forEach(function (o, i) {
        if (o.saved) ids.push(items[i].rec.id);
        if (o.error) errors.push(o.error.message);
      });
      return { count: ids.length, ids: ids, errors: errors };
    });
  }

  function removeIssues(items, note) {
    var batchId = CertApp.uuid();
    return checkFresh(items.map(function (it) { return { before: it.rec, rec: it.rec }; })).then(function (verdicts) {
      var go = [], errors = [];
      items.forEach(function (it, i) {
        if (verdicts[i]) errors.push(verdicts[i].message); else go.push(it.rec);
      });
      if (!go.length) return { count: 0, ids: [], errors: errors };
      var ids = go.map(function (r) { return r.id; });
      var gone = {};
      ids.forEach(function (id) { gone[id] = true; });
      return CertApp.db.removeMany('certificates', ids).then(function () {
        CertApp.cache.certificates = CertApp.cache.certificates.filter(function (r) { return !gone[r.id]; });
        var done = { count: go.length, ids: ids, errors: errors };
        return storeMany('auditLog', go.map(function (r) { return auditRow(CertApp.AUDIT_ACTION.UNDO, clone(r), null, note, batchId); }))
          .then(function () { return done; }, function (err) {
            done.errors = errors.concat([CertApp.i18n.t('tb.logFailed', { msg: err.message })]);
            return done;
          });
      });
    });
  }

  // The undo bar must not offer to undo what has just been taken back here.
  function forgetLastActionOf(ids) {
    if (!lastAction || !ids || !ids.length) return;
    var hit = ids.some(function (id) { return lastAction.accept[id] || lastAction.createdCertIds.indexOf(id) !== -1; });
    if (hit) lastAction = null;
  }

  return {
    takeBackInfo: takeBackInfo,
    takeBackOptions: takeBackOptions,
    takeBack: takeBack,
    findMissingMiscEntries: findMissingMiscEntries,
    syncMiscRevenueLedger: syncMiscRevenueLedger,
    saveImport: saveImport,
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
