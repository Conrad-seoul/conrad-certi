/* Data-integrity / reconciliation checker (pure). Scans every certificate against a set of
   high-confidence rules and returns the records that violate each one, so the systematic
   mis-bookings we used to hunt by hand (write-off amounts sitting in 매출 instead of 잡이익,
   refunds with no refund date, outstanding certs carrying resolution data, ...) surface with one
   click. Each rule is deliberately narrow to avoid drowning the real problems in noise —
   miscRevPostingDate being blank on old imports, for instance, is common and NOT flagged.

   run(records) -> [{ id, certificateNo, category, code, severity, currentValues }]
   severity: 'error' (breaks reconciliation / contradictory) | 'warn' (missing info, still usable).
   The human-readable label per code comes from i18n key 'ic.check.<code>' (see i18n.js). */
window.CertApp = window.CertApp || {};
CertApp.integrityCheck = (function () {
  var STATUS = CertApp.STATUS, VOID_REASON = CertApp.VOID_REASON;
  function num(v) { return v || 0; }
  function acc() { return CertApp.accounting; }

  // Each rule: { code, severity, test(rec) -> bool }. test() returns true when the record IS a
  // violation of that rule.
  var RULES = [
    { code: 'variance_nonzero', severity: 'error', test: function (r) {
      // Only a RESOLVED certificate must reconcile A = B + C + refund. An outstanding (ACTIVE)
      // cert's face value is legitimately unallocated, so variance = A there is expected, not a
      // break. Plain/misprint voids are out of circulation with no P&L, so they're excluded too;
      // a REFUND void, though, must reconcile (penalty + refunded cash = face).
      var mustReconcile = r.status === STATUS.USED || r.status === STATUS.GRACE_USED ||
        r.status === STATUS.EXPIRED_RECOGNIZED ||
        (r.status === STATUS.VOID && r.voidReason === VOID_REASON.REFUND);
      // Sub-won tolerance: some imported amounts carry float noise (e.g. 418000.00000000006),
      // which is a harmless display artifact, not a real discrepancy. All genuine amounts are
      // whole won, so anything at or above half a won is a true reconciliation break.
      return mustReconcile && Math.abs(acc().varianceABC(r)) >= 0.5;
    } },
    { code: 'recognized_revenue', severity: 'error', test: function (r) {
      // 만료 인식(잡이익 전환)은 100% 잡이익(C)이어야 함 — 매출(B)에 금액이 있으면 오분개.
      return r.status === STATUS.EXPIRED_RECOGNIZED && num(r.outletPostingAmountB) > 0;
    } },
    { code: 'refund_revenue', severity: 'error', test: function (r) {
      // 환불 처리 건에 매출(B)이 잡혀 있으면 안 됨 (서비스 미제공).
      return r.status === STATUS.VOID && r.voidReason === VOID_REASON.REFUND && num(r.outletPostingAmountB) > 0;
    } },
    { code: 'used_no_date', severity: 'error', test: function (r) {
      return (r.status === STATUS.USED || r.status === STATUS.GRACE_USED) && !r.usedDate;
    } },
    { code: 'active_dirty', severity: 'error', test: function (r) {
      // 유효(ACTIVE)인데 사용/환불/잡이익 등 해소 정보가 남아 있음.
      return r.status === STATUS.ACTIVE &&
        (!!r.usedDate || !!r.refundDate || !!r.graceUseDate || num(r.arPostingAmountC) > 0 || num(r.refundAmount) > 0);
    } },
    { code: 'refund_no_date', severity: 'warn', test: function (r) {
      return r.status === STATUS.VOID && r.voidReason === VOID_REASON.REFUND && !r.refundDate;
    } },
    { code: 'active_no_amount', severity: 'warn', test: function (r) {
      // 발행된 유효 증서인데 금액(A)이 없음 (미발행 스텁이 아니라 실제 발행일이 있는 경우만).
      return r.status === STATUS.ACTIVE && !!r.issuedDate && !(num(r.amountA) > 0);
    } }
  ];

  function fmt(v) {
    if (v === null || v === undefined || v === '') return '–';
    if (typeof v === 'number') return v.toLocaleString('ko-KR');
    return String(v);
  }
  // Compact "A=… B=… C=… D=… 차액=…" snapshot so a finding is understandable without opening the
  // record; dates are appended only when relevant to the flagged rule set.
  function snapshot(r) {
    return 'A=' + fmt(r.amountA) + ' · 매출(B)=' + fmt(r.outletPostingAmountB) +
      ' · 잡이익(C)=' + fmt(r.arPostingAmountC) + ' · 환불액(D)=' + fmt(r.refundAmount) +
      ' · 차액=' + fmt(CertApp.accounting.varianceABC(r));
  }

  function run(records) {
    records = records || CertApp.cache.certificates;
    var findings = [];
    records.forEach(function (r) {
      RULES.forEach(function (rule) {
        var ok = false;
        try { ok = rule.test(r); } catch (e) { ok = false; }
        if (ok) {
          findings.push({
            id: r.id, certificateNo: r.certificateNo, category: r.category,
            code: rule.code, severity: rule.severity, currentValues: snapshot(r)
          });
        }
      });
    });
    // errors first, then by code, then cert number — the most serious rise to the top.
    findings.sort(function (a, b) {
      if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
      if (a.code !== b.code) return a.code < b.code ? -1 : 1;
      return String(a.certificateNo).localeCompare(String(b.certificateNo));
    });
    return findings;
  }

  function codes() { return RULES.map(function (r) { return { code: r.code, severity: r.severity }; }); }

  // ---------- 만료일 규칙 재계산 (one-off maintenance scan) ----------
  // Certificates registered before 2026-07-30 carry an expiry one day too late: the term used to
  // end ON the N-year anniversary instead of the day before it (see CertApp.defaultExpiryDate).
  // This finds exactly those rows and nothing else — a row qualifies only when its stored expiry
  // matches the OLD rule's output to the day, so an expiry that was typed by hand, carried in
  // from an import file, or granted by an approved extension is left untouched.
  //
  // scanLegacyExpiry(records) -> { fixable: [item], review: [item] }
  //   item = { id, certificateNo, category, status, from, to }
  function scanLegacyExpiry(records) {
    records = records || CertApp.cache.certificates;
    var fixable = [], review = [];
    records.forEach(function (r) {
      if (!r.issuedDate || !r.expiryDate) return;
      if (r.mateApprovalNo) return;                       // expiry deliberately extended, with approval
      var correct = CertApp.defaultExpiryDate(r.issuedDate, r.category);
      if (!correct || r.expiryDate === correct) return;    // already right
      if (r.expiryDate !== CertApp.legacyExpiryDate(r.issuedDate, r.category)) return;  // some other expiry
      var item = { id: r.id, certificateNo: r.certificateNo, category: r.category,
        status: r.status, from: r.expiryDate, to: correct };
      // Pulling the expiry a day earlier turns a use (or 판정 보류) recorded ON the old expiry date
      // from on-time into late — the one case where this correction would retroactively re-label
      // money that is already booked. Those few are held back for a person to decide.
      var terminalDate = r.usedDate || r.graceUseDate;
      if (terminalDate && terminalDate === r.expiryDate) review.push(item);
      else fixable.push(item);
    });
    return { fixable: fixable, review: review };
  }

  // ---------- 잡이익 전환 재분류 (one-off maintenance scan) ----------
  // The year-end sweep note ("To Revenue on 20211231") and the "a customer really redeemed this"
  // signal (a check number), exactly as the importer reads them — see importPipeline.deriveStatus.
  var RECOGNITION_NOTE = /TO\s*REVENUE|MISC\s*REV|RECOGNI[SZ]E|TO\s*MISC/;
  var CHECK_NUMBER = /CHK\s*\d/;

  // The write-off date the sweep note carries ("To Revenue on 20211231" -> 2021-12-31), used as
  // the misc-income posting date so the 잡이익 원장 lands in the period the write-off belongs to.
  function writeOffDateFromNote(note) {
    var m = /(20\d{2})(\d{2})(\d{2})/.exec(note || '');
    if (!m || m[2] < '01' || m[2] > '12' || m[3] < '01' || m[3] > '31') return null;
    return m[1] + '-' + m[2] + '-' + m[3];
  }

  // Certificates closed by the year-end sweep but stored as a redemption with the money sitting in
  // real outlet revenue (B) — an older importer read "amount posted + a used date" as a use, even
  // though that date is just the sweep date. They belong in misc income: status
  // EXPIRED_RECOGNIZED with 100% in AR Posting (C), which also makes the badge read MISC INCOME
  // while the 5-year Grace Use window is open and MISC (FINAL) once it has passed — derived from
  // the issue date at display time (see CertApp.displayStatusLabelForRecord), never stored, so it
  // stays right as time passes.
  // Rows carrying a check number are genuine redemptions and are deliberately left alone — the
  // mirror image of certificateWorkflow.reclassifyMisimportedExpiries, which repairs the opposite
  // mistake (a real redemption stored as a write-off).
  //
  // scanMisbookedWriteOffs(records) -> [{ id, certificateNo, category, issuedDate, amountA,
  //   fromB, outletPostingAmountB, arPostingAmountC, miscRevPostingDate, isFinal }]
  function scanMisbookedWriteOffs(records) {
    records = records || CertApp.cache.certificates;
    var out = [];
    records.forEach(function (r) {
      if (r.status !== STATUS.USED) return;
      var note = String(r.billNo || '').toUpperCase();
      if (!RECOGNITION_NOTE.test(note) || CHECK_NUMBER.test(note)) return;
      if (!(num(r.outletPostingAmountB) > 0)) return;
      var split = acc().computeWriteOffSplit(r.amountA, r.category);
      out.push({
        id: r.id, certificateNo: r.certificateNo, category: r.category,
        issuedDate: r.issuedDate, amountA: r.amountA,
        fromB: r.outletPostingAmountB,
        outletPostingAmountB: split.outletPostingAmountB,
        arPostingAmountC: split.arPostingAmountC,
        miscRevPostingDate: r.miscRevPostingDate || writeOffDateFromNote(note) || r.usedDate || null,
        isFinal: CertApp.isPastGraceWindow(r)
      });
    });
    return out;
  }

  // ---------- 사용 상태 재분류 (가져오기/내보내기 → 잘못 분류된 만료건 확인) ----------
  // misclassifiedUse(r) -> null (the stored status fits) | { to, reason }. Two things are checked:
  //   1. Records wrongly stored as EXPIRED_RECOGNIZED by an older importer — those that actually
  //      posted real outlet revenue (Outlet Posting B > 0) and carry a check number, not just a
  //      year-end "To Revenue on ..." recognition note — were really redemptions. The check
  //      number is the only reliable "a customer redeemed it" signal, matching the importer.
  //   2. The USED vs GRACE_USED split itself, by the timing rule the importer uses: a redemption
  //      that posted misc income (C > 0) AND was used AFTER the certificate's expiry date reads
  //      as a grace use; anything else is a plain USED. (The penalty is "up to 10%", so timing —
  //      not an exact 90/10 amount — is the signal.)
  // Rule 2 is a guess made for the old Excel rows, which do not say whether a certificate had been
  // written off before the customer came. A late use entered in this app (사용 처리 after expiry)
  // is stored as USED on purpose and carries the same amounts, so it is picked up here as well:
  // that is why the finding says whether a write-off is in the ledger, and why nothing is changed
  // until a person has looked at the list.
  function misclassifiedUse(r) {
    var redeemed = r.status === STATUS.EXPIRED_RECOGNIZED && num(r.outletPostingAmountB) > 0 &&
      CHECK_NUMBER.test(String(r.billNo || '').toUpperCase());
    if (!redeemed && r.status !== STATUS.USED && r.status !== STATUS.GRACE_USED) return null;
    var hasMisc = num(r.arPostingAmountC) > 0;
    var isLate = !!r.usedDate && !!r.expiryDate && r.usedDate > r.expiryDate;
    var to = hasMisc && isLate ? STATUS.GRACE_USED : STATUS.USED;
    if (to === r.status) return null;
    return { to: to, reason: redeemed ? 'redeemed' : (to === STATUS.GRACE_USED ? 'late' : (hasMisc ? 'inTime' : 'noMisc')) };
  }

  // scanMisclassifiedUses(records, ledger) -> [{ record, to, reason, writtenOffBefore }]
  function scanMisclassifiedUses(records, ledger) {
    records = records || CertApp.cache.certificates;
    ledger = ledger || CertApp.cache.miscRevenue;
    var writtenOff = {};
    ledger.forEach(function (e) { if (e.type === 'WRITE_OFF') writtenOff[e.certificateId] = true; });
    var out = [];
    records.forEach(function (r) {
      var found = misclassifiedUse(r);
      if (found) out.push({ record: r, to: found.to, reason: found.reason, writtenOffBefore: !!writtenOff[r.id] });
    });
    return out.sort(function (a, b) { return String(a.record.certificateNo).localeCompare(String(b.record.certificateNo)); });
  }

  return {
    run: run, codes: codes, scanLegacyExpiry: scanLegacyExpiry, scanMisbookedWriteOffs: scanMisbookedWriteOffs,
    misclassifiedUse: misclassifiedUse, scanMisclassifiedUses: scanMisclassifiedUses
  };
})();
