/* Certificate Detail panel: full field snapshot + audit history timeline for one certificate,
   opened from a certificate number link in Certificate List / Audit Log / Expiry Queue.
   Reads this certificate's entries straight from the auditLog store (not cached in memory — see
   certificateWorkflow.js logAudit) so it always reflects everything ever recorded, including
   for certificates that have since been deleted (reconstructed from the last snapshot). */
window.CertApp = window.CertApp || {};
CertApp.ui = CertApp.ui || {};

CertApp.ui.openCertificateDetail = function (certificateId) {
  var ui = CertApp.ui;
  var au = CertApp.auditUtil;
  var t = CertApp.i18n.t;

  CertApp.db.getAllBy('auditLog', 'certificateId', certificateId).then(function (found) {
    var entries = found.slice().sort(function (a, b) { return a.ts < b.ts ? 1 : -1; }); // newest first

    var rec = CertApp.cache.certificates.find(function (r) { return r.id === certificateId; });
    var isDeleted = !rec;
    if (!rec) {
      // Reconstruct the last known state from the log so a deleted certificate can still be reviewed.
      var lastWithState = entries.find(function (e) { return e.after || e.before; });
      rec = lastWithState ? (lastWithState.after || lastWithState.before) : null;
    }
    if (!rec) {
      ui.toast(t('common.noData'), 'warn');
      return;
    }

    var miscEntries = CertApp.cache.miscRevenue.filter(function (e) { return e.certificateId === certificateId; });

    renderPanel(rec, entries, miscEntries, isDeleted);
  }).catch(function (err) {
    console.error('[CertApp] certificate detail failed', err);
    ui.toast(err.message, 'error');
  });

  function fieldCell(labelKey, value) {
    return ui.el('div', {}, [
      ui.el('div', { class: 'cd-field-label', text: t(labelKey) }),
      ui.el('div', { class: 'cd-field-value', text: value === null || value === undefined || value === '' ? '–' : String(value) })
    ]);
  }

  function hhmm(ts) {
    var d = new Date(ts);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  function takeBackBox(rec, info) {
    return ui.el('div', { class: 'cd-takeback' }, [
      ui.el('span', { text: t('tb.box.' + info.kind, { time: hhmm(info.ts), by: info.actor ? t('tb.by', { actor: info.actor }) : '' }) }),
      ui.el('button', { class: 'btn btn-small', text: t('tb.button.' + info.kind), onclick: function (e) { onTakeBack(rec, e.currentTarget); } })
    ]);
  }

  // What can be taken back is read again from the database (it may have changed since the panel
  // opened), together with the other certificates of the same action.
  function onTakeBack(rec, button) {
    ui.busyWhile([button], CertApp.certificateWorkflow.takeBackOptions(rec.id)).then(function (options) {
      if (!options) {
        ui.toast(t('tb.notAvailable'), 'warn');
        CertApp.ui.openCertificateDetail(rec.id);   // as it is now
        return;
      }
      openTakeBackDialog(rec, options);
    }).catch(function (err) { ui.toast(err.message, 'error'); });
  }

  function openTakeBackDialog(rec, options) {
    var kind = options.kind;
    var reason = ui.el('input', { type: 'text', placeholder: t('tb.reasonPlaceholder'), maxlength: '200', style: 'width:100%' });
    var withOthers = null;
    var body = [ui.el('div', {}, [t('tb.body.' + kind, { certNo: options.certificateNo })])];
    if (kind === CertApp.AUDIT_ACTION.ISSUE) body.push(ui.el('div', { class: 'warn-text', style: 'margin-top:8px' }, [t('tb.issuePaperNote')]));
    if (options.others.length) {
      var nos = options.others.map(function (o) { return o.certificateNo; });
      var list = nos.slice(0, 5).join(', ') + (nos.length > 5 ? ' ' + t('undo.andMore', { n: nos.length - 5 }) : '');
      withOthers = ui.el('input', { type: 'checkbox' });
      body.push(ui.el('label', { class: 'cd-takeback-others' }, [withOthers, ui.el('span', { text: t('tb.others', { n: nos.length, list: list }) })]));
    }
    body.push(ui.el('div', { style: 'margin-top:12px' }, [ui.el('label', { text: t('tb.reason') }), reason]));
    ui.openModal(t('tb.title.' + kind, { certNo: options.certificateNo }), body, function () {
      if (!reason.value.trim()) { ui.toast(t('tb.reasonRequired'), 'warn'); reason.focus(); return false; }
      return CertApp.certificateWorkflow.takeBack(rec.id, { reason: reason.value, withOthers: !!(withOthers && withOthers.checked) }).then(function (out) {
        if (out.errors.length) ui.toast(t('tb.partial', { n: out.count, m: out.errors.length, msg: out.errors[0] }), 'warn');
        else ui.toast(t('tb.done', { n: out.count }), 'success');
        if (CertApp.router && CertApp.router.dataChanged) CertApp.router.dataChanged();
        // a use taken back: the certificate is still there, shown as it is now
        if (kind === CertApp.AUDIT_ACTION.USE) CertApp.ui.openCertificateDetail(rec.id);
      }).catch(function (err) { ui.toast(err.message, 'error'); });
    }, t('tb.confirm'));
    setTimeout(function () { reason.focus(); }, 0);
  }

  function renderPanel(rec, entries, miscEntries, isDeleted) {
    var body = [];

    if (isDeleted) {
      body.push(ui.el('div', { class: 'cd-notice', text: t('cd.deletedNotice') }));
    }

    body.push(ui.el('div', { class: 'cert-detail-header' }, [
      ui.el('span', { class: 'cd-certno', text: rec.certificateNo }),
      ui.statusBadge(rec.status, rec),
      ui.el('span', { class: 'muted', text: CertApp.CATEGORY_LABEL[rec.category] || rec.category })
    ]));

    // 오늘 한 발행 · 사용 처리 되돌리기 — for every user, not only an admin (see
    // certificateWorkflow.js takeBack): shown while the certificate is still exactly as today's
    // issue or use left it.
    var takeBack = isDeleted ? null : CertApp.certificateWorkflow.takeBackInfo(rec, entries);
    if (takeBack) body.push(takeBackBox(rec, takeBack));

    // "유효기간 연장" action — available whenever the certificate is still ACTIVE, which
    // includes EXPIRED (past expiry but not yet converted to misc income). Deliberately NOT
    // shown for USED / VOID / EXPIRED_RECOGNIZED (already-closed) records; extendExpiry also
    // guards this. Lets an expired cert browsed from the Certificate List be extended here,
    // not just from the Expiry Queue.
    if (!isDeleted && rec.status === CertApp.STATUS.ACTIVE && CertApp.access.isAdmin()) {
      body.push(ui.el('div', { class: 'cd-actions' }, [
        ui.el('button', {
          class: 'btn btn-primary btn-small', text: t('eq.extend.button'),
          onclick: function () {
            ui.openExtendModal(rec, function () {
              ui.openCertificateDetail(certificateId); // reopen with the new expiry date
              CertApp.router.refresh();
            });
          }
        })
      ]));
    }

    body.push(ui.el('div', { class: 'cert-detail-grid' }, [
      fieldCell('cl.col.amountA', ui.formatCurrency(rec.amountA)),
      fieldCell('cl.col.paymentType', CertApp.displayPaymentType(rec.paymentType)),
      fieldCell('cl.col.issuedDate', rec.issuedDate),
      fieldCell('cl.col.expiryDate', rec.expiryDate),
      fieldCell('cl.col.usedDate', rec.usedDate),
      fieldCell('cl.col.outletB', ui.formatCurrency(rec.outletPostingAmountB)),
      fieldCell('cl.col.arC', ui.formatCurrency(rec.arPostingAmountC)),
      fieldCell('cd.field.voidReason', rec.voidReason),
      fieldCell('cd.field.refundDate', rec.refundDate),
      // Cash actually handed back = face value minus any retained penalty. Stored (not derived)
      // so it counts as an accounted bucket in varianceABC rather than an open balance.
      fieldCell('cd.field.refundAmount', (rec.refundAmount === null || rec.refundAmount === undefined)
        ? null : ui.formatCurrency(rec.refundAmount)),
      fieldCell('cd.field.graceUseDate', rec.graceUseDate),
      fieldCell('cd.field.mateApprovalNo', rec.mateApprovalNo),
      fieldCell('cl.col.billNo', rec.billNo),
      fieldCell('cl.col.discountReceipt', rec.discountReceiptNote),
      fieldCell('cl.col.detail', rec.certificateDetail)
    ]));

    if (miscEntries.length) {
      body.push(ui.el('h3', { text: t('cd.miscRevTitle'), style: 'margin-bottom:8px' }));
      var mrTableWrap = ui.el('div', { style: 'margin-bottom:20px' });
      ui.renderTable(mrTableWrap, [
        { key: 'entryDate', label: t('cl.miscRev.col.date') },
        { key: 'type', label: t('cl.miscRev.col.type') },
        { key: 'amount', label: t('cl.miscRev.col.amount'), format: function (v) { return ui.formatCurrency(v); } },
        { key: 'note', label: t('cl.miscRev.col.note') }
      ], miscEntries);
      body.push(mrTableWrap);
    }

    body.push(ui.el('h3', { text: t('cd.historyTitle'), style: 'margin-bottom:10px' }));
    if (entries.length === 0) {
      body.push(ui.el('div', { class: 'muted', text: t('cd.noHistory') }));
    } else {
      body.push(ui.el('div', { class: 'history-timeline' }, entries.map(function (entry) {
        return ui.el('div', { class: 'history-entry' }, [
          ui.el('div', { class: 'history-entry-head' }, [
            au.actionBadge(entry.action),
            ui.el('span', { class: 'history-entry-ts', text: entry.ts.replace('T', ' ').slice(0, 19) }),
            entry.actor ? ui.el('span', { class: 'history-entry-actor', text: entry.actor }) : null
          ]),
          au.renderDiffBlock(entry)
        ]);
      })));
    }

    ui.openPanel(t('cd.title', { certNo: rec.certificateNo }), body);
  }
};
