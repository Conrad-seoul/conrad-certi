/* Overview view: period selector + per-category balance-sheet-style summary table.
   The table header is two rows: each measure (Opening/Issued/Used/Expired→Rev/Void/Ending)
   is one group label spanning its 금액(amount)/건수(qty) pair below it, so amount and count sit
   in separate cells without repeating the measure name in every column header.
   Default period is the current month-to-date (1st of this month → today). */
window.CertApp = window.CertApp || {};
CertApp.viewOverview = (function () {
  var ui = CertApp.ui;
  var t = CertApp.i18n.t;

  // 1st of the current month → today (KST local calendar dates, matching CertApp.today()).
  function currentMonthPeriod() {
    var now = new Date();
    var start = new Date(now.getFullYear(), now.getMonth(), 1);
    return { start: CertApp.formatLocalDate(start), end: CertApp.today() };
  }
  var state = currentMonthPeriod();

  // The next render opens on this period instead of this month: coming back from a list opened by
  // clicking a figure (see figureCell) returns to the period that figure was read in.
  var reopenPeriod = null;
  function showPeriod(start, end) { reopenPeriod = { start: start, end: end }; }

  // Measure groups: each renders as one top-level header cell spanning its amount+qty columns.
  // These are the mutually exclusive movements that tie out as
  //   Opening + Issued − Used − Void/Refund = Ending.
  // The old 만료→잡이익 column is deliberately NOT here: it was a breakdown OF Used, so showing it
  // alongside these invited subtracting it a second time. computeSummary still returns
  // expiredRev*, and the expiry write-off is reported properly (by period, as misc income) in
  // 마감 요약 — see viewPosting.js.
  var GROUPS = [
    { label: 'ov.grpOpening', measure: 'opening', amtKey: 'openingAmt', qtyKey: 'openingQty' },
    { label: 'ov.grpIssued', measure: 'issued', amtKey: 'issuedAmt', qtyKey: 'issuedQty' },
    { label: 'ov.grpUsed', measure: 'used', amtKey: 'usedAmt', qtyKey: 'usedQty' },
    { label: 'ov.grpVoid', measure: 'void', amtKey: 'voidAmt', qtyKey: 'voidQty' },
    { label: 'ov.grpEnding', measure: 'ending', amtKey: 'endingAmt', qtyKey: 'endingQty' }
  ];

  function render(container) {
    state = reopenPeriod || currentMonthPeriod();
    reopenPeriod = null;
    var wrap = ui.el('div', { class: 'view-overview' });

    var controls = ui.el('div', { class: 'panel controls-row' }, [
      ui.el('label', {}, [t('ov.periodStart') + ' ',
        ui.dateInput({ id: 'ov-period-start', value: state.start })]),
      ui.el('label', {}, [t('ov.periodEnd') + ' ',
        ui.dateInput({ id: 'ov-period-end', value: state.end })]),
      ui.el('button', { class: 'btn btn-primary', text: t('common.search'), onclick: function () {
        state.start = ui.dateValue(document.getElementById('ov-period-start'));
        state.end = ui.dateValue(document.getElementById('ov-period-end'));
        renderTable();
      } }),
      ui.refreshButton(),
      // One-page A4 landscape print of this view (see @media print in style.css). The period
      // inputs are hidden in print, so the print header restates the period being printed.
      ui.el('button', { class: 'btn', text: t('ov.print'), onclick: function () {
        state.start = ui.dateValue(document.getElementById('ov-period-start'));
        state.end = ui.dateValue(document.getElementById('ov-period-end'));
        renderTable();
        window.print();
      } })
    ]);
    wrap.appendChild(ui.el('div', { class: 'print-only ov-print-header', id: 'ov-print-header' }));
    wrap.appendChild(controls);

    var cardsRow = ui.el('div', { class: 'summary-cards', id: 'ov-cards' });
    wrap.appendChild(cardsRow);

    var tableWrap = ui.el('div', { class: 'panel table-scroll', id: 'ov-table-wrap' });
    wrap.appendChild(tableWrap);
    // State the identity the columns tie out to, and point at 마감 요약 for the expiry write-off
    // (which lives inside Used here and is reported as misc income there).
    wrap.appendChild(ui.el('div', { class: 'muted', style: 'font-size:11.5px;margin:-6px 2px 12px;line-height:1.6', text: t('ov.balanceNote') }));

    container.appendChild(wrap);
    renderTable();
  }

  function renderTable() {
    var summary = CertApp.calculationEngine.computeSummary(state.start, state.end);
    var cats = Object.keys(CertApp.CATEGORY);
    function emptyTotals() {
      return { openingQty: 0, openingAmt: 0, issuedQty: 0, issuedAmt: 0, usedQty: 0, usedAmt: 0, expiredRevQty: 0, expiredRevAmt: 0, voidQty: 0, voidAmt: 0, endingQty: 0, endingAmt: 0 };
    }
    function addInto(acc, b) { Object.keys(acc).forEach(function (k) { acc[k] += b[k]; }); }
    var totals = emptyTotals();

    // Two families, each followed by its own 소계 row: Gift Certificates, then Service
    // Certificates. categoryKey drives the drill-through to the Certificate List: '' on the 합계
    // row means "no category filter" (the whole ledger). A 소계 row has none — its figures open
    // the list by family (isGift) instead.
    var families = [
      { label: 'ov.subtotalGift', isGift: true },
      { label: 'ov.subtotalService', isGift: false }
    ];
    var rows = [];
    families.forEach(function (fam) {
      var sub = emptyTotals();
      cats.filter(function (cat) { return CertApp.accounting.isGiftCertificate(cat) === fam.isGift; })
        .forEach(function (cat) {
          var b = summary[cat];
          addInto(sub, b);
          addInto(totals, b);
          rows.push(Object.assign({ category: CertApp.CATEGORY_LABEL[cat], categoryKey: cat, isTotal: false }, b));
        });
      rows.push(Object.assign({ category: t(fam.label), categoryKey: null, isGift: fam.isGift, isSubtotal: true, isTotal: false }, sub));
    });
    rows.push(Object.assign({ category: t('ov.total'), categoryKey: '', isTotal: true }, totals));

    renderGroupedTable(document.getElementById('ov-table-wrap'), rows);

    var ph = document.getElementById('ov-print-header');
    if (ph) {
      ph.innerHTML = '';
      ph.appendChild(ui.el('div', { class: 'ov-print-title', text: 'Conrad Seoul · ' + t('ov.printTitle') }));
      ph.appendChild(ui.el('div', { class: 'ov-print-meta', text:
        t('ov.printPeriod') + ': ' + state.start + ' ~ ' + state.end
        + '   ·   ' + t('ov.printedAt') + ': ' + CertApp.today()
        + (CertApp.operator.get() ? ' (' + CertApp.operator.get() + ')' : '') }));
    }

    var cardsEl = document.getElementById('ov-cards');
    cardsEl.innerHTML = '';
    cardsEl.appendChild(ui.el('div', { class: 'summary-card' }, [
      ui.el('div', { class: 'sc-label', text: t('ov.endingBalance') }),
      ui.el('div', { class: 'sc-value', text: ui.formatCurrency(totals.endingAmt) }),
      ui.el('div', { class: 'sc-sub', text: ui.formatNumber(totals.endingQty) + t('common.cases') })
    ]));
    cardsEl.appendChild(ui.el('div', { class: 'summary-card' }, [
      ui.el('div', { class: 'sc-label', text: t('ov.issuedPeriod') }),
      ui.el('div', { class: 'sc-value', text: ui.formatCurrency(totals.issuedAmt) }),
      ui.el('div', { class: 'sc-sub', text: ui.formatNumber(totals.issuedQty) + t('common.cases') })
    ]));
    cardsEl.appendChild(ui.el('div', { class: 'summary-card' }, [
      ui.el('div', { class: 'sc-label', text: t('ov.usedPeriod') }),
      ui.el('div', { class: 'sc-value', text: ui.formatCurrency(totals.usedAmt) }),
      ui.el('div', { class: 'sc-sub', text: ui.formatNumber(totals.usedQty) + t('common.cases') })
    ]));
    var expiryQueue = CertApp.calculationEngine.computeExpiryQueue();
    cardsEl.appendChild(ui.el('div', { class: 'summary-card sc-warn' }, [
      ui.el('div', { class: 'sc-label', text: t('ov.expiryQueue') }),
      ui.el('div', { class: 'sc-value', text: ui.formatNumber(expiryQueue.length) + t('common.cases') }),
      ui.el('div', { class: 'sc-sub', text: t('ov.accountingNeeded') })
    ]));
  }

  // One amount or count. Clicking it opens the Certificate List with exactly the certificates it
  // adds up: the list filters by the same rule computeSummary counts by (calculationEngine
  // inOverviewCell), not by its own status filter, which knows only today's status. A zero has
  // nothing to list and stays plain text.
  function figureCell(row, group, text) {
    var cls = 'col-align-right' + (row.isTotal ? ' ov-total-cell' : '');
    if (!row[group.qtyKey]) return ui.el('td', { class: cls, text: text });
    return ui.el('td', { class: cls }, [ui.el('button', {
      class: 'link-btn figure-link', text: text, title: t('ov.openFigure'),
      onclick: function () {
        CertApp.viewCertificateList.showFiltered({
          category: row.categoryKey || '',
          overviewCell: { measure: group.measure, label: group.label, start: state.start, end: state.end, isGift: row.isGift }
        });
        CertApp.router.go('certlist');
      }
    })]);
  }

  function renderGroupedTable(container, rows) {
    if (!container) return;
    container.innerHTML = '';

    // Row 1: 종류(rowspan 2) + one group label per measure (colspan 2). Row 2: 금액/건수 under each.
    // Header cells are all center-aligned (body cells keep their left/right alignment).
    var groupHeaderCells = [ui.el('th', { class: 'col-align-center', rowspan: '2', text: t('ov.colCategory') })];
    var subHeaderCells = [];
    GROUPS.forEach(function (g) {
      groupHeaderCells.push(ui.el('th', { class: 'col-align-center al-group-th', colspan: '2', text: t(g.label) }));
      subHeaderCells.push(ui.el('th', { class: 'col-align-center al-sub-th', text: t('ov.subAmt') }));
      subHeaderCells.push(ui.el('th', { class: 'col-align-center al-sub-th', text: t('ov.subQty') }));
    });
    var thead = ui.el('thead', {}, [ui.el('tr', {}, groupHeaderCells), ui.el('tr', {}, subHeaderCells)]);

    var tbody = ui.el('tbody');
    rows.forEach(function (r) {
      // 종류 name drills through to the Certificate List filtered to that category (full history,
      // no period). The figures next to it open only the certificates they count (figureCell).
      var nameCell = r.isSubtotal
        ? ui.el('span', { text: r.category })
        : ui.el('button', {
          class: 'link-btn', text: r.category, title: t('ov.viewInList'),
          onclick: function () {
            CertApp.viewCertificateList.showFiltered({ category: r.categoryKey });
            CertApp.router.go('certlist');
          }
        });
      var cells = [ui.el('td', { class: 'col-align-left' + (r.isTotal ? ' ov-total-cell' : '') }, [nameCell])];
      GROUPS.forEach(function (g) {
        cells.push(figureCell(r, g, ui.formatCurrency(r[g.amtKey])));
        cells.push(figureCell(r, g, ui.formatNumber(r[g.qtyKey]) + t('common.cases')));
      });
      tbody.appendChild(ui.el('tr', { class: r.isTotal ? 'ov-total-row' : (r.isSubtotal ? 'ov-subtotal-row' : '') }, cells));
    });

    container.appendChild(ui.el('table', { class: 'data-table' }, [thead, tbody]));
  }

  // onDataChanged: another PC saved something (see router.dataChanged) — recompute the figures for
  // the period already on screen, without resetting it to this month.
  return { render: render, showPeriod: showPeriod, onDataChanged: renderTable };
})();
