/* Reporting engine: pure functions over CertApp.cache.certificates, mirrors the
   payroll app's calculateForecast() pattern (calc separated from rendering). */
window.CertApp = window.CertApp || {};
CertApp.calculationEngine = (function () {

  function dayBefore(isoDate) {
    var d = new Date(isoDate + 'T00:00:00');
    d.setDate(d.getDate() - 1);
    var y = d.getFullYear(), m = ('0' + (d.getMonth() + 1)).slice(-2), day = ('0' + d.getDate()).slice(-2);
    return y + '-' + m + '-' + day;
  }

  // An empty start or end is treated as unbounded on that side (period filters default to
  // cleared/"show everything" — see viewOverview.js / viewCertificateList.js).
  function inRange(dateStr, start, end) {
    if (!dateStr) return false;
    if (start && dateStr < start) return false;
    if (end && dateStr > end) return false;
    return true;
  }

  // Point-in-time reconstruction: was this certificate still "outstanding" as of asOfDate?
  // Never restates a closed period when reprinted later — see plan.md for rationale.
  function effectiveStatusAsOf(record, asOfDate) {
    if (record.voidReason === CertApp.VOID_REASON.MISPRINT) return 'EXCLUDED';
    if (!record.issuedDate || record.issuedDate > asOfDate) return 'EXCLUDED';
    // A used certificate leaves the balance on its used date — the same date the Used column
    // counts it on. A leftover balance handed back later (refundDate after usedDate, e.g.
    // CG126997/8: used 08-31, refunded 09-01) is only cash handling, and reading it first kept
    // the certificate in the 08-31 balance after it had already been counted as used. A voided
    // certificate leaves on its refund date.
    var terminalDate = record.status === CertApp.STATUS.VOID
      ? (record.refundDate || record.usedDate || record.graceUseDate)
      : (record.usedDate || record.refundDate || record.graceUseDate);
    if (terminalDate) return terminalDate > asOfDate ? 'ACTIVE' : record.status;
    // No terminal date recorded. Imported VOID rows never carry a void/refund date, but a
    // voided certificate is NOT part of the outstanding balance — treat it as VOID as-of any
    // date rather than letting a dateless void linger as ACTIVE forever (which double-counted
    // e.g. Pulse8 001531–001540: zero-value voids that inflated the outstanding qty by 10 while
    // the amount still reconciled). Genuinely open records stay ACTIVE.
    return record.status === CertApp.STATUS.VOID ? CertApp.STATUS.VOID : 'ACTIVE';
  }

  // The date a voided certificate leaves the ledger, for placing it in a period. A refund leaves
  // on its refund date. A misprint (오발행) never circulated — effectiveStatusAsOf excludes it as
  // of every date — so it is dated on its issue date: it then shows in 발행 and Void of the same
  // period and the two cancel out. Null for a non-void, or a void with no date at all (a REFUND
  // missing its refund date, a misprint with no issue date), which can't be placed in any period.
  function voidDate(record) {
    if (record.voidReason === CertApp.VOID_REASON.MISPRINT) return record.issuedDate || null;
    if (record.voidReason === CertApp.VOID_REASON.REFUND || record.status === CertApp.STATUS.VOID) {
      return record.refundDate || null;
    }
    return null;
  }

  function isVoided(record) {
    return record.status === CertApp.STATUS.VOID ||
      record.voidReason === CertApp.VOID_REASON.MISPRINT || record.voidReason === CertApp.VOID_REASON.REFUND;
  }

  function emptyBucket() {
    return {
      openingQty: 0, openingAmt: 0,
      issuedQty: 0, issuedAmt: 0,
      usedQty: 0, usedAmt: 0,
      expiredRevQty: 0, expiredRevAmt: 0,
      voidQty: 0, voidAmt: 0,
      endingQty: 0, endingAmt: 0
    };
  }

  // Is this certificate part of one Overview figure (opening / issued / used / void / ending) for
  // the period? computeSummary adds up from this, and the Certificate List opened from a figure
  // filters by it (inOverviewCell), so the two cannot disagree.
  // periodStart/periodEnd may be '' (cleared) — an empty start means "no meaningful Opening
  // Balance" (nothing before an undefined start, so that figure stays 0); an empty end means
  // "as of today" for Ending Balance, which is the sensible reading of an open-ended period.
  function countsIn(measure, r, periodStart, periodEnd) {
    switch (measure) {
      case 'opening':
        return !!periodStart && effectiveStatusAsOf(r, dayBefore(periodStart)) === 'ACTIVE';
      case 'issued':
        // A void with no usable date is left out of 발행 as well as Void, so it never enters the
        // period without a matching exit. Every other certificate counts as issued on its issue
        // date, including one voided later in the same period (it then also shows in Void).
        return inRange(r.issuedDate, periodStart, periodEnd) && !(isVoided(r) && !voidDate(r));
      case 'used':
        return inRange(r.usedDate, periodStart, periodEnd) &&
          (r.status === CertApp.STATUS.USED || r.status === CertApp.STATUS.EXPIRED_RECOGNIZED || r.status === CertApp.STATUS.GRACE_USED);
      case 'void':
        return isVoided(r) && inRange(voidDate(r), periodStart, periodEnd);
      case 'ending':
        return effectiveStatusAsOf(r, periodEnd || CertApp.today()) === 'ACTIVE';
    }
    return false;
  }

  // cell: { measure, start, end, isGift } — one figure of the Overview table. isGift true/false is
  // a 소계 row (one family); left out, every kind counts. A certificate of a kind the table has no
  // row for is in no figure.
  function inOverviewCell(r, cell) {
    if (!CertApp.CATEGORY[r.category]) return false;
    if (typeof cell.isGift === 'boolean' && CertApp.accounting.isGiftCertificate(r.category) !== cell.isGift) return false;
    return countsIn(cell.measure, r, cell.start, cell.end);
  }

  // computeSummary(periodStart, periodEnd) -> { [category]: bucket, ... }
  function computeSummary(periodStart, periodEnd, records) {
    records = records || CertApp.cache.certificates;
    var summary = {};
    Object.keys(CertApp.CATEGORY).forEach(function (cat) { summary[cat] = emptyBucket(); });

    records.forEach(function (r) {
      var bucket = summary[r.category];
      if (!bucket) return;
      var amt = r.amountA || 0;
      ['opening', 'issued', 'used', 'void', 'ending'].forEach(function (measure) {
        if (!countsIn(measure, r, periodStart, periodEnd)) return;
        bucket[measure + 'Qty'] += 1; bucket[measure + 'Amt'] += amt;
        if (measure === 'used' && r.status === CertApp.STATUS.EXPIRED_RECOGNIZED) {
          bucket.expiredRevQty += 1; bucket.expiredRevAmt += amt;
        }
      });
    });

    return summary;
  }

  // Virtual EXPIRED_PENDING queue: ACTIVE certs whose expiryDate has passed asOfDate,
  // never physically stored — see schema.js VIRTUAL_STATUS.
  function computeExpiryQueue(asOfDate, records) {
    records = records || CertApp.cache.certificates;
    asOfDate = asOfDate || CertApp.today();
    return records
      // Require a real issue date AND a positive face value: an unissued pre-printed stub
      // (blank issue date, 0 amount, a nonsense 1900-12-30 expiry) is not a genuine pending
      // expiry and must never surface here — a safety net independent of the import-time skip
      // (see importPipeline.js isUnissuedStub) so stale data already in the DB can't pollute
      // the queue either.
      .filter(function (r) {
        return r.status === CertApp.STATUS.ACTIVE && r.issuedDate && r.amountA > 0 &&
          r.expiryDate && r.expiryDate < asOfDate;
      })
      .map(function (r) {
        var split = CertApp.accounting.computeWriteOffSplit(r.amountA || 0, r.category);
        return {
          record: r,
          daysOverdue: Math.round((new Date(asOfDate) - new Date(r.expiryDate)) / 86400000),
          previewOutletPostingAmountB: split.outletPostingAmountB,
          previewArPostingAmountC: split.arPostingAmountC
        };
      })
      .sort(function (a, b) { return a.record.expiryDate < b.record.expiryDate ? -1 : 1; });
  }

  // computePostingSummary(periodStart, periodEnd) -> GL posting lines for month-end close: the
  // P&L movements (revenue recognized, misc income by kind, cash refunded) plus issuance, each
  // placed in the period by its own accounting date. Reads misc income straight from the ledger
  // (see syncMiscRevenueLedger) so 잡이익 전환/환원/위약금 net out exactly as posted, and adds a
  // per-category breakdown of the revenue/misc/refund lines for a GL-ready table.
  function computePostingSummary(periodStart, periodEnd, records, miscRevenue) {
    records = records || CertApp.cache.certificates;
    miscRevenue = miscRevenue || CertApp.cache.miscRevenue;
    function line() { return { qty: 0, amt: 0 }; }
    var out = {
      issued: line(), revenue: line(), refundCash: line(),
      writeOff: line(), refundPenalty: line(), graceReversal: line(), gracePayout: line(),
      miscIncomeNet: 0,
      byCategory: {}
    };
    Object.keys(CertApp.CATEGORY).forEach(function (c) {
      out.byCategory[c] = { revenue: 0, miscIncome: 0, refundCash: 0 };
    });

    records.forEach(function (r) {
      var cat = out.byCategory[r.category];
      // 발행: face value entering circulation in the period (misprints never circulated).
      if (inRange(r.issuedDate, periodStart, periodEnd) && r.voidReason !== CertApp.VOID_REASON.MISPRINT) {
        out.issued.qty += 1; out.issued.amt += (r.amountA || 0);
      }
      // 매출 인식: real revenue posted to Outlet(B) when a cert is used in the period. For a grace
      // use that is the day the customer came (graceUseDate): its usedDate is the day of the
      // write-off, when nothing was revenue yet.
      var revenueDate = r.status === CertApp.STATUS.GRACE_USED ? (r.graceUseDate || r.usedDate) : r.usedDate;
      if (inRange(revenueDate, periodStart, periodEnd) &&
        (r.status === CertApp.STATUS.USED || r.status === CertApp.STATUS.GRACE_USED)) {
        var b = r.outletPostingAmountB || 0;
        out.revenue.qty += 1; out.revenue.amt += b;
        if (cat) cat.revenue += b;
      }
      // 환불 현금: cash handed back in the period (penalty refund or partly-spent balance refund).
      if (inRange(r.refundDate, periodStart, periodEnd) && (r.refundAmount || 0) > 0) {
        out.refundCash.qty += 1; out.refundCash.amt += (r.refundAmount || 0);
        if (cat) cat.refundCash += (r.refundAmount || 0);
      }
    });

    // 잡이익: taken from the ledger by entry date, so each posting (write-off / refund penalty /
    // grace reversal) lands in the period it was actually booked. Every kind has its own line;
    // the total and the per-category figure count what moved misc income (see miscIncomeAmount).
    var TYPE_LINE = { WRITE_OFF: 'writeOff', REFUND_PENALTY: 'refundPenalty', GRACE_USE_REVERSAL: 'graceReversal', GRACE_USE_PAYOUT: 'gracePayout' };
    miscRevenue.forEach(function (e) {
      if (!inRange(e.entryDate, periodStart, periodEnd)) return;
      var key = TYPE_LINE[e.type];
      if (key) { out[key].qty += 1; out[key].amt += (e.amount || 0); }
      var income = miscIncomeAmount(e);
      out.miscIncomeNet += income;
      var cat = out.byCategory[e.category];
      if (cat) cat.miscIncome += income;
    });

    return out;
  }

  // By how much a ledger entry moves the misc income account. A grace use is recorded as a
  // pair: the reversal takes the 90% out of misc income (negative), and the payout is that same
  // money arriving as revenue. The payout is in the ledger so the trail is complete, but it is
  // not misc income — counting it would cancel the reversal, and misc income would never go
  // down. The revenue itself is counted from the certificate (see 매출 인식 above).
  function miscIncomeAmount(entry) {
    return entry.type === 'GRACE_USE_PAYOUT' ? 0 : (entry.amount || 0);
  }
  function netMiscIncome(entries) {
    return entries.reduce(function (sum, e) { return sum + miscIncomeAmount(e); }, 0);
  }

  return {
    effectiveStatusAsOf: effectiveStatusAsOf,
    computeSummary: computeSummary,
    inOverviewCell: inOverviewCell,
    computeExpiryQueue: computeExpiryQueue,
    computePostingSummary: computePostingSummary,
    miscIncomeAmount: miscIncomeAmount,
    netMiscIncome: netMiscIncome,
    dayBefore: dayBefore
  };
})();
