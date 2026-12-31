/* Import/Export view: upload source workbooks, show import history/report, export.
   Reset is scoped three ways: undo one specific import batch (safest), reset by
   certificate family (Gift vs Service), or wipe everything. */
window.CertApp = window.CertApp || {};
CertApp.viewImportExport = (function () {
  var ui = CertApp.ui;
  var t = CertApp.i18n.t;

  // Reset/export scopes mirror the three source files 1:1: Gift Certificate, Service
  // Certificate (FB & Rooms only), and SPA & PULSE8.
  var GC_CATEGORIES = [CertApp.CATEGORY.GC_50000, CertApp.CATEGORY.GC_100000];
  var SC_CATEGORIES = [CertApp.CATEGORY.SC_FB_ROOMS];
  var SPA_PULSE8_CATEGORIES = [CertApp.CATEGORY.SC_SPA, CertApp.CATEGORY.SC_PULSE8];

  // Daily JSON backup folder (admin-only view). The backup itself is a local Node script on the
  // finance PC (11.5 CertLedger Backup) — a web page cannot touch local folders, so the chosen
  // path is stored in the shared `meta` table (key 'backupConfig') and the script reads it at
  // the start of every run. Blank = the script's default (OneDrive - Hilton\CertLedger Backup).
  var BACKUP_KEY = 'backupConfig';
  function backupSettingsPanel() {
    var input = ui.el('input', { type: 'text', style: 'width:100%;max-width:560px', placeholder: t('ie.backup.placeholder') });
    var status = ui.el('div', { class: 'muted', style: 'font-size:12px;margin-top:8px' }, ['…']);
    function showStatus(cfg) {
      status.textContent = cfg && cfg.folder
        ? t('ie.backup.current', { folder: cfg.folder, who: cfg.updatedBy || '-', at: CertApp.localDateOf(cfg.updatedAt) })
        : t('ie.backup.currentDefault');
    }
    CertApp.db.get('meta', BACKUP_KEY).then(function (cfg) {
      input.value = (cfg && cfg.folder) || '';
      showStatus(cfg);
    }).catch(function (err) { status.textContent = t('ie.backup.loadFail') + err.message; });

    function save(folder) {
      folder = (folder || '').trim().replace(/^"(.*)"$/, '$1');
      // Same rule the script enforces: an absolute Windows path (drive letter) or empty.
      if (folder && !/^[A-Za-z]:\\/.test(folder)) { ui.toast(t('ie.backup.badPath'), 'warn'); return; }
      var cfg = { key: BACKUP_KEY, folder: folder, updatedBy: CertApp.operator.get() || null, updatedAt: new Date().toISOString() };
      CertApp.db.put('meta', cfg).then(function () {
        input.value = folder;
        showStatus(cfg);
        ui.toast(t('ie.backup.saved'), 'success');
      }).catch(function (err) { ui.toast(t('ie.backup.saveFail') + err.message, 'error'); });
    }

    return ui.el('div', { class: 'panel' }, [
      ui.el('h3', { text: t('ie.backup.title') }),
      ui.el('p', { class: 'muted', text: t('ie.backup.desc') }),
      ui.el('label', { text: t('ie.backup.folderLabel') }),
      input,
      ui.el('div', { style: 'margin-top:8px;display:flex;gap:8px' }, [
        ui.el('button', { class: 'btn btn-primary', text: t('common.save'), onclick: function () { save(input.value); } }),
        ui.el('button', { class: 'btn', text: t('ie.backup.reset'), onclick: function () { save(''); } })
      ]),
      status
    ]);
  }

  // 상품 가격표 (admin-only view): the products and prices the new-issue form offers — see
  // catalog.js. The table edits a draft; nothing applies until 가격표 저장 has stored it, and then it
  // applies on every PC.
  function priceListPanel() {
    var catalog = CertApp.catalog;
    var draft = catalog.items();
    var body = ui.el('tbody');
    var status = ui.el('div', { class: 'muted', style: 'font-size:12px;margin-top:8px' });
    var addBtn = ui.el('button', { class: 'btn', text: t('pl.addRow'), onclick: function () {
      var last = draft[draft.length - 1];
      draft.push({ group: last ? last.group : '', category: last ? last.category : catalog.sellableCategories()[0], detail: '', amount: '' });
      drawRows();
    } });
    var saveBtn = ui.el('button', { class: 'btn btn-primary', text: t('pl.save'), onclick: onSave });
    var resetBtn = ui.el('button', { class: 'btn', text: t('pl.reset'), onclick: onReset });

    // Is the draft different from the list in use? (A draft that is not valid yet is.)
    function unsaved() {
      try { return JSON.stringify(catalog.validate(draft)) !== JSON.stringify(catalog.items()); }
      catch (err) { return true; }
    }
    function showStatus() {
      var change = catalog.lastChange();
      var text = change
        ? t('pl.status.saved', { who: change.updatedBy || '-', at: change.updatedAt ? CertApp.formatLocalDate(new Date(change.updatedAt)) : '-' })
        : t('pl.status.builtIn');
      var dirty = unsaved();
      status.textContent = dirty ? text + '  ·  ' + t('pl.unsaved') : text;
      status.className = dirty ? 'warn-text' : 'muted';
    }
    function drawRows() {
      body.innerHTML = '';
      draft.forEach(function (row, i) {
        var fixed = catalog.faceValue(row.category);   // a gift certificate is its face value
        if (fixed) row.amount = fixed;
        function text(field, width) {
          return ui.el('input', { type: 'text', value: row[field], style: 'width:' + width, oninput: function (e) { row[field] = e.target.value; showStatus(); } });
        }
        var amount = ui.el('input', Object.assign({
          type: 'text', inputmode: 'numeric', class: 'pl-amount',
          value: row.amount === '' || row.amount == null ? '' : (typeof row.amount === 'number' ? ui.formatNumber(row.amount) : row.amount),
          title: fixed ? t('pl.faceValueNote') : '',
          oninput: function (e) { row.amount = e.target.value; showStatus(); }
        }, fixed ? { disabled: 'disabled' } : {}));
        var category = ui.el('select', { onchange: function (e) {
          if (fixed) row.amount = '';   // leaving a gift certificate: its face value is not this product's price
          row.category = e.target.value;
          drawRows();
        } },
          catalog.sellableCategories().map(function (c) {
            return ui.el('option', Object.assign({ value: c, text: CertApp.CATEGORY_LABEL[c] }, c === row.category ? { selected: 'selected' } : {}));
          }));
        function move(by) { return function () { draft.splice(i + by, 0, draft.splice(i, 1)[0]); drawRows(); }; }
        body.appendChild(ui.el('tr', {}, [
          ui.el('td', {}, [text('group', '140px')]),
          ui.el('td', {}, [category]),
          ui.el('td', {}, [text('detail', '250px')]),
          ui.el('td', {}, [amount]),
          ui.el('td', { class: 'pl-row-buttons' }, [
            ui.el('button', Object.assign({ class: 'btn', text: '↑', title: t('pl.moveUp'), onclick: move(-1) }, i === 0 ? { disabled: 'disabled' } : {})),
            ui.el('button', Object.assign({ class: 'btn', text: '↓', title: t('pl.moveDown'), onclick: move(1) }, i === draft.length - 1 ? { disabled: 'disabled' } : {})),
            ui.el('button', { class: 'btn', text: '✕', title: t('pl.remove'), onclick: function () { draft.splice(i, 1); drawRows(); } })
          ])
        ]));
      });
      showStatus();
    }
    // Everything in the panel is off while a save is on its way, so nothing typed meanwhile is lost.
    function controls() {
      return [saveBtn, addBtn, resetBtn].concat(Array.prototype.slice.call(body.querySelectorAll('button, input, select')));
    }
    function onSave() {
      var saving;
      try { saving = catalog.save(draft); }
      catch (err) { ui.toast(err.message, 'warn'); return; }   // not valid: says which line and why
      ui.busyWhile(controls(), saving).then(function (result) {
        ui.toast(t(result.changed ? 'pl.saved' : 'pl.noChange'), result.changed ? 'success' : 'info');
        draft = catalog.items();
        drawRows();
      }, function (err) {
        ui.toast(err.message, 'error');
        showStatus();   // what was typed stays, to be saved again
      });
    }
    function onReset() {
      ui.openModal(t('pl.reset.title'), [ui.el('div', {}, [t('pl.reset.body')])], function () {
        return catalog.reset().then(function () {
          ui.toast(t('pl.resetDone'), 'success');
        }, function (err) { ui.toast(err.message, 'error'); }).then(function () {
          draft = catalog.items();
          drawRows();
        });
      }, t('pl.reset'));
    }

    drawRows();
    // The list may have been changed on another PC since this page was opened: read it again, and
    // show the newer one — unless something has been typed into the table in the meantime.
    var opened = JSON.stringify(draft);
    catalog.load().then(function () {
      if (JSON.stringify(draft) !== opened) return;
      draft = catalog.items();
      drawRows();
    });

    return ui.el('div', { class: 'panel' }, [
      ui.el('h3', { text: t('pl.title') }),
      ui.el('p', { class: 'muted', text: t('pl.desc') }),
      ui.el('div', { class: 'table-scroll' }, [
        ui.el('table', { class: 'data-table price-list-table' }, [
          ui.el('thead', {}, [ui.el('tr', {}, ['pl.col.group', 'pl.col.category', 'pl.col.detail', 'pl.col.amount'].map(function (k) {
            return ui.el('th', { text: t(k) });
          }).concat([ui.el('th', {})]))]),
          body
        ])
      ]),
      ui.el('div', { style: 'margin-top:10px;display:flex;gap:8px;flex-wrap:wrap' }, [addBtn, saveBtn, resetBtn]),
      status
    ]);
  }

  function render(container) {
    var wrap = ui.el('div', { class: 'view-import' });

    wrap.appendChild(ui.el('div', { style: 'display:flex;justify-content:flex-end;margin-bottom:2px' }, [ui.refreshButton()]));

    var uploadPanel = ui.el('div', { class: 'panel' }, [
      ui.el('h3', { text: t('ie.uploadTitle') }),
      ui.el('p', { class: 'muted', text: t('ie.uploadDesc') }),
      ui.el('input', { type: 'file', id: 'ie-file', accept: '.xlsx,.xlsb' }),
      ui.el('button', { class: 'btn btn-primary', id: 'ie-import-btn', text: t('ie.importBtn') }),
      ui.el('div', { id: 'ie-report', class: 'import-report' })
    ]);
    wrap.appendChild(uploadPanel);

    var exportPanel = ui.el('div', { class: 'panel' }, [
      ui.el('h3', { text: t('ie.exportTitle') }),
      ui.el('p', { class: 'muted', text: t('ie.exportDesc') }),
      // All three workbooks in one click. Downloads are spaced ~700ms apart: browsers often
      // drop or block back-to-back programmatic downloads (Chrome/Edge may ask once to
      // "allow multiple downloads" for this site).
      ui.el('button', { class: 'btn btn-primary', onclick: function () {
        var jobs = [
          CertApp.exportWorkbook.exportGiftCertificate,
          CertApp.exportWorkbook.exportServiceCertificate,
          CertApp.exportWorkbook.exportSpaPulse8
        ];
        var failed = [];
        jobs.forEach(function (job, i) {
          setTimeout(function () {
            try { job(); } catch (err) { failed.push(err.message); }
            if (i === jobs.length - 1) {
              if (failed.length) ui.toast(t('ie.exportFail') + failed.join(' / '), 'error');
              else ui.toast(t('ie.exportAllDone'), 'success');
            }
          }, i * 700);
        });
      } }, [t('ie.exportAll')]),
      ui.el('button', { class: 'btn', onclick: function () {
        try { CertApp.exportWorkbook.exportGiftCertificate(); ui.toast(t('ie.exportGiftDone'), 'success'); }
        catch (err) { ui.toast(t('ie.exportFail') + err.message, 'error'); }
      } }, [t('ie.exportGift')]),
      ui.el('button', { class: 'btn', onclick: function () {
        try { CertApp.exportWorkbook.exportServiceCertificate(); ui.toast(t('ie.exportServiceDone'), 'success'); }
        catch (err) { ui.toast(t('ie.exportFail') + err.message, 'error'); }
      } }, [t('ie.exportService')]),
      ui.el('button', { class: 'btn', onclick: function () {
        try { CertApp.exportWorkbook.exportSpaPulse8(); ui.toast(t('ie.exportSpaPulse8Done'), 'success'); }
        catch (err) { ui.toast(t('ie.exportFail') + err.message, 'error'); }
      } }, [t('ie.exportSpaPulse8')])
    ]);
    wrap.appendChild(exportPanel);
    wrap.appendChild(priceListPanel());
    wrap.appendChild(backupSettingsPanel());

    var historyPanel = ui.el('div', { class: 'panel', id: 'ie-history' });
    wrap.appendChild(historyPanel);

    var dupCheckPanel = ui.el('div', { class: 'panel' }, [
      ui.el('h3', { text: t('ie.dupCheck.title') }),
      ui.el('p', { class: 'muted', text: t('ie.dupCheck.desc') }),
      ui.el('button', { class: 'btn', text: t('ie.dupCheck.button'), onclick: onFlagDuplicatesClick }),
      ui.el('div', { style: 'height:1px;background:var(--border);margin:14px 0' }),
      ui.el('p', { class: 'muted', text: t('ie.reclassify.desc') }),
      ui.el('button', { class: 'btn', text: t('ie.reclassify.button'), onclick: onReclassifyClick }),
      ui.el('div', { id: 'ie-dup-undo-bar' })
    ]);
    wrap.appendChild(dupCheckPanel);

    var dangerPanel = ui.el('div', { class: 'panel', style: 'border:1px solid var(--danger)' }, [
      ui.el('h3', { style: 'color:var(--danger)', text: t('ie.dangerTitle') }),
      ui.el('p', { class: 'muted', text: t('ie.dangerDesc') }),
      ui.el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, [
        ui.el('button', { class: 'btn', style: 'border-color:var(--danger);color:var(--danger)', text: t('ie.resetGift'),
          onclick: function () { onResetByCategory(GC_CATEGORIES, t('ie.scope.gift')); } }),
        ui.el('button', { class: 'btn', style: 'border-color:var(--danger);color:var(--danger)', text: t('ie.resetService'),
          onclick: function () { onResetByCategory(SC_CATEGORIES, t('ie.scope.service')); } }),
        ui.el('button', { class: 'btn', style: 'border-color:var(--danger);color:var(--danger)', text: t('ie.resetSpaPulse8'),
          onclick: function () { onResetByCategory(SPA_PULSE8_CATEGORIES, t('ie.scope.spaPulse8')); } }),
        ui.el('button', { class: 'btn', style: 'border-color:var(--danger);color:var(--danger);font-weight:800', text: t('ie.resetAll'),
          onclick: onResetAllClick })
      ])
    ]);
    wrap.appendChild(dangerPanel);

    container.appendChild(wrap);

    document.getElementById('ie-import-btn').addEventListener('click', onImportClick);
    renderHistory();
    ui.renderUndoBar('ie-dup-undo-bar', function () { CertApp.router.refresh(); });
  }

  // Starts saving straight from its button (no confirm dialog), so the button itself is off until
  // the save has finished — see ui.busyWhile.
  function onFlagDuplicatesClick(e) {
    ui.busyWhile([e.currentTarget], CertApp.certificateWorkflow.flagDuplicateCertificateNumbers().then(function (result) {
      if (result.count === 0) { ui.toast(t('ie.dupCheck.none'), 'info'); return; }
      ui.toast(t('ie.dupCheck.done', { n: ui.formatNumber(result.count), groups: ui.formatNumber(result.groups) }), 'success');
      CertApp.router.refresh();
    })).catch(function (err) { ui.toast(err.message, 'error'); });
  }

  // 잘못 분류된 만료건 확인: lists every certificate whose status does not fit the rule (see
  // integrityCheck.scanMisclassifiedUses) with what is behind it, and changes only the ones ticked
  // here. Nothing is ticked at first: the rule cannot tell a late use from a grace use, so being
  // listed does not mean the status is wrong.
  function onReclassifyClick() {
    var items = CertApp.integrityCheck.scanMisclassifiedUses();
    if (!items.length) { ui.toast(t('ie.reclassify.none'), 'success'); return; }

    var chosen = {};   // certificate id -> true
    var boxes = items.map(function (item) {
      var cb = ui.el('input', { type: 'checkbox', 'aria-label': item.record.certificateNo });
      cb.addEventListener('change', function () {
        if (cb.checked) chosen[item.record.id] = true; else delete chosen[item.record.id];
        showCount();
      });
      return cb;
    });
    var all = ui.el('input', { type: 'checkbox', title: t('ie.reclassify.selectAll'), 'aria-label': t('ie.reclassify.selectAll') });
    all.addEventListener('change', function () {
      chosen = {};
      items.forEach(function (item, i) { boxes[i].checked = all.checked; if (all.checked) chosen[item.record.id] = true; });
      showCount();
    });
    var countEl = ui.el('div', { style: 'font-weight:700' });
    function showCount() {
      var n = Object.keys(chosen).length;
      all.checked = n === items.length;
      countEl.textContent = t('ie.reclassify.selected', { n: ui.formatNumber(n), total: ui.formatNumber(items.length) });
    }
    showCount();

    var tableWrap = ui.el('div', { class: 'table-scroll' });
    ui.renderTable(tableWrap, [
      { key: 'box', label: '', width: 34, headerNode: all },
      { key: 'certificateNo', label: t('cl.col.certNo'), width: 84 },
      { key: 'category', label: t('cl.col.category'), width: 132, align: 'left' },
      { key: 'now', label: t('ie.reclassify.col.now'), width: 92 },
      { key: 'to', label: t('ie.reclassify.col.to'), width: 92 },
      { key: 'reason', label: t('ie.reclassify.col.reason'), width: 210, align: 'left', cellClass: 'cell-wrap' },
      { key: 'writtenOff', label: t('ie.reclassify.col.writtenOff'), width: 112 },
      { key: 'expiryDate', label: t('cl.col.expiryDate'), width: 88 },
      { key: 'usedDate', label: t('cl.col.usedDate'), width: 88 },
      { key: 'amountA', label: t('cl.col.amountA'), width: 88, align: 'right', format: ui.formatCurrency },
      { key: 'b', label: t('cl.col.outletB'), width: 92, align: 'right', format: ui.formatCurrency },
      { key: 'c', label: t('cl.col.arC'), width: 84, align: 'right', format: ui.formatCurrency },
      { key: 'billNo', label: t('cl.col.billNo'), width: 170, align: 'left', cellClass: 'cell-wrap' }
    ], items.map(function (item, i) {
      var r = item.record;
      return {
        box: boxes[i], certificateNo: r.certificateNo, category: CertApp.CATEGORY_LABEL[r.category] || r.category,
        now: ui.statusBadge(r.status, r), to: ui.statusBadge(item.to),
        writtenOff: t(item.writtenOffBefore ? 'ie.reclassify.writtenOff.yes' : 'ie.reclassify.writtenOff.no'),
        expiryDate: r.expiryDate, usedDate: r.usedDate, amountA: r.amountA,
        b: r.outletPostingAmountB, c: r.arPostingAmountC, billNo: r.billNo,
        reason: t('ie.reclassify.reason.' + item.reason)
      };
    }));

    var body = [ui.el('div', { text: t('ie.reclassify.body') })];
    var neverWrittenOff = items.filter(function (i) { return i.reason === 'late' && !i.writtenOffBefore; }).length;
    if (neverWrittenOff) body.push(ui.el('div', { class: 'cd-notice', text: t('ie.reclassify.lateNote', { n: ui.formatNumber(neverWrittenOff) }) }));
    var noteInput = ui.el('input', { type: 'text', value: t('ie.reclassify.note') });
    body.push(countEl, tableWrap, ui.el('div', {}, [ui.el('label', {}, [t('cl.saveConfirm.noteLabel')]), noteInput]));

    ui.openModal(t('ie.reclassify.title', { n: ui.formatNumber(items.length) }), body, function () {
      var picked = items.filter(function (i) { return chosen[i.record.id]; });
      if (!picked.length) { ui.toast(t('ie.reclassify.pickOne'), 'warn'); return false; }
      var reason = noteInput.value.trim();
      if (!reason) { ui.toast(t('cl.saveConfirm.reasonRequired'), 'warn'); noteInput.focus(); return false; }
      return CertApp.certificateWorkflow.reclassifyMisimportedExpiries(picked, reason).then(function (result) {
        ui.toast(t('ie.reclassify.done', { n: ui.formatNumber(result.count), used: ui.formatNumber(result.used), grace: ui.formatNumber(result.grace) }), 'success');
      }).catch(function (err) { ui.toast(err.message, 'error'); })
        .then(function () { CertApp.router.refresh(); });   // also after a failure: part of it may have been saved
    }, t('ie.reclassify.confirm'), 'modal-box-review');
  }

  function onResetByCategory(categories, label) {
    var matchCount = CertApp.cache.certificates.filter(function (r) { return categories.indexOf(r.category) !== -1; }).length;
    if (matchCount === 0) { ui.toast(t('ie.resetByCat.none', { label: label }), 'info'); return; }

    ui.openTypedConfirm(t('ie.resetByCat.confirmTitle', { label: label }), [
      ui.el('div', {}, [t('ie.resetByCat.confirmBody', { label: label, n: ui.formatNumber(matchCount) })]),
      ui.el('div', { class: 'warn-text', style: 'margin-top:8px' }, [t('cl.irreversible')])
    ], t('ie.resetByCat.phrase'), function () {
      var ids = CertApp.cache.certificates.filter(function (r) { return categories.indexOf(r.category) !== -1; }).map(function (r) { return r.id; });
      return CertApp.certificateWorkflow.deleteRecords(ids).then(function () {
        ui.toast(t('ie.resetByCat.done', { label: label, n: ui.formatNumber(ids.length) }), 'success');
        CertApp.router.go('importexport');
      }).catch(function (err) { ui.toast(t('ie.resetByCat.fail') + err.message, 'error'); });
    }, t('ie.confirmInit'));
  }

  // Deletes the certificates, the misc income ledger and the import history on every PC. The
  // audit log and the settings are kept (see certificateWorkflow.resetAllData), and it only runs
  // after the phrase has been typed.
  function onResetAllClick() {
    ui.openTypedConfirm(t('ie.resetAll.confirmTitle'), [
      ui.el('div', {}, [t('ie.resetAll.confirmBody', { n: ui.formatNumber(CertApp.cache.certificates.length) })]),
      ui.el('div', { class: 'muted', style: 'margin-top:8px' }, [t('ie.resetAll.kept')]),
      ui.el('div', { class: 'warn-text', style: 'margin-top:8px' }, [t('cl.irreversible')])
    ], t('ie.resetAll.phrase'), function () {
      return CertApp.certificateWorkflow.resetAllData().then(function () {
        ui.toast(t('ie.resetAll.done'), 'success');
        CertApp.router.go('importexport');
      }).catch(function (err) {
        ui.toast(t('ie.resetByCat.fail') + err.message, 'error');
        CertApp.router.go('importexport');   // a reset that stopped halfway: show what is left
      });
    }, t('ie.confirmInit'));
  }

  function onUndoBatch(batch) {
    ui.openModal(t('ie.undoBatch.confirmTitle'), [
      ui.el('div', {}, [t('ie.undoBatch.confirmBody', {
        file: batch.fileName, at: CertApp.formatLocalDateTime(batch.importedAt), n: ui.formatNumber((batch.recordIds || []).length)
      })]),
      ui.el('div', { class: 'warn-text', style: 'margin-top:8px' }, [t('cl.irreversible')])
    ], function () {
      return CertApp.certificateWorkflow.undoImportBatch(batch.id).then(function (count) {
        ui.toast(ui.formatNumber(count) + t('ie.undoBatch.done'), 'success');
        CertApp.router.go('importexport');
      }).catch(function (err) { ui.toast(t('ie.undoBatch.fail') + err.message, 'error'); });
    }, t('ie.undo'));
  }

  function onImportClick() {
    var fileInput = document.getElementById('ie-file');
    var reportEl = document.getElementById('ie-report');
    var file = fileInput.files[0];
    if (!file) { ui.toast(t('ie.selectFile'), 'warn'); return; }
    reportEl.textContent = t('ie.importing');

    // The import button is off until the whole file has been saved: a second press would import it twice.
    ui.busyWhile([document.getElementById('ie-import-btn')], CertApp.importPipeline.importFile(file).then(function (result) {
      return CertApp.certificateWorkflow.saveImport(result.records, result.report).then(function () {
        reportEl.innerHTML = '';
        reportEl.appendChild(renderReportSummary(result.report));
        ui.toast(result.report.rowsImported + t('ie.report.done'), 'success');
        CertApp.router.refresh();
        renderHistory();
      });
    })).catch(function (err) {
      reportEl.textContent = t('ie.importFailPrefix') + err.message;
      ui.toast(t('ie.importFail'), 'error');
      console.error(err);
      renderHistory();   // an import that stopped partway is listed there, to be taken back
    });
  }

  function renderReportSummary(report) {
    return ui.el('div', {}, [
      ui.el('div', { text: t('ie.report.file') + report.fileName }),
      ui.el('div', { text: t('ie.report.rows', { read: report.rowsRead, imported: report.rowsImported }) }),
      ui.el('div', { class: report.rowsFlaggedNeedsReview > 0 ? 'warn-text' : '', text: t('ie.report.review', { n: report.rowsFlaggedNeedsReview }) }),
      ui.el('div', { class: 'muted', text: t('ie.report.warnings', { n: report.warnings.length }) })
    ]);
  }

  function renderHistory() {
    CertApp.db.getAll('importBatches').then(function (batches) {
      // Re-fetch the panel and clear it here (not before the async call) — clearing
      // up front races when two imports fire in quick succession, since each call's
      // populate step lands after the other's clear, leaving duplicate tables behind.
      var historyPanel = document.getElementById('ie-history');
      if (!historyPanel) return;
      historyPanel.innerHTML = '';
      historyPanel.appendChild(ui.el('h3', { text: t('ie.historyTitle') }));

      batches.sort(function (a, b) { return b.importedAt < a.importedAt ? -1 : 1; });
      var columns = [
        { key: 'fileName', label: t('ie.col.fileName') },
        { key: 'importedAt', label: t('ie.col.importedAt'), format: function (v) { return CertApp.formatLocalDateTime(v); } },
        { key: 'rowsImported', label: t('ie.col.rowsImported') },
        { key: 'rowsFlaggedNeedsReview', label: t('ie.col.needsReview') },
        { key: 'undo', label: '', format: function (v, batch) {
          return ui.el('button', { class: 'btn', text: t('ie.undo'), onclick: function () { onUndoBatch(batch); } });
        } }
      ];
      var tableWrap = ui.el('div');
      historyPanel.appendChild(tableWrap);
      ui.renderTable(tableWrap, columns, batches);
    });
  }

  // onDataChanged does nothing on purpose (see router.dataChanged): rebuilding this screen would
  // drop the chosen file and the import report, including in the middle of this PC's own import,
  // whose rows come back as realtime changes too. Counts shown in the dialogs are read when asked.
  return { render: render, onDataChanged: function () {} };
})();
