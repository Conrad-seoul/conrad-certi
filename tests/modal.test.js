'use strict';
/* While a save is on its way, the button that started it must be off — otherwise the same save
   can be started a second time before the first has finished. These tests cover the two shared
   pieces every screen uses for that: the confirm dialog (ui.openModal) and ui.busyWhile. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts } = require('./harness');

// Just enough of a page for ui.el / ui.openModal: elements with children, listeners and a
// click() that — like a browser — does nothing on a disabled button.
function makeDocument() {
  function element(tag) {
    const node = {
      tagName: tag.toUpperCase(), children: [], parentNode: null, attributes: {}, listeners: {},
      className: '', textContent: '', disabled: false, value: '', focus: function () {},
      setAttribute: function (k, v) { node.attributes[k] = v; if (k === 'id') node.id = v; },
      addEventListener: function (type, fn) { (node.listeners[type] = node.listeners[type] || []).push(fn); },
      appendChild: function (child) { child.parentNode = node; node.children.push(child); return child; },
      remove: function () {
        if (!node.parentNode) return;
        node.parentNode.children = node.parentNode.children.filter(function (c) { return c !== node; });
        node.parentNode = null;
      },
      click: function () {
        if (node.disabled) return;
        (node.listeners.click || []).forEach(function (fn) { fn({ currentTarget: node }); });
      },
      querySelectorAll: function (selector) {
        const tags = selector.split(',').map(function (s) { return s.trim().toUpperCase(); });
        const found = [];
        (function walk(n) { n.children.forEach(function (c) { if (tags.indexOf(c.tagName) !== -1) found.push(c); walk(c); }); })(node);
        return found;
      }
    };
    return node;
  }
  const body = element('body');
  function find(n, id) {
    for (const c of n.children) { if (c.id === id) return c; const deeper = find(c, id); if (deeper) return deeper; }
    return null;
  }
  return {
    body: body,
    createElement: element,
    createTextNode: function (text) { const n = element('#text'); n.textContent = text; return n; },
    getElementById: function (id) { return find(body, id); }
  };
}

function loadUi() {
  const document = makeDocument();
  const app = loadScripts(['js/i18n.js', 'js/ui/components.js'], { document: document });
  const ui = app.CertApp.ui;
  function dialog() {
    const backdrop = document.getElementById('modal-backdrop');
    if (!backdrop) return null;
    const buttons = backdrop.querySelectorAll('button');   // ×, cancel, confirm — in that order
    return { close: buttons[0], cancel: buttons[1], confirm: buttons[buttons.length - 1], buttons: buttons, inputs: backdrop.querySelectorAll('input') };
  }
  return { ui: ui, document: document, dialog: dialog, t: app.CertApp.i18n.t };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
  return { promise: promise, resolve: resolve, reject: reject };
}
function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

test('confirm dialog: a plain confirm closes it, and returning false keeps it open', function () {
  const page = loadUi();
  let answer = false;
  page.ui.openModal('Title', [], function () { return answer; }, 'OK');
  page.dialog().confirm.click();
  assert.ok(page.dialog(), 'false keeps the dialog open');
  assert.equal(page.dialog().confirm.disabled, false);
  answer = undefined;
  page.dialog().confirm.click();
  assert.equal(page.dialog(), null);
});

test('confirm dialog: while the save it started is on its way, it stays up with every button off', async function () {
  const page = loadUi();
  const save = deferred();
  let started = 0;
  const note = page.ui.el('input', { type: 'text' });
  page.ui.openModal('Use 3 certificates', [note], function () { started++; return save.promise; }, 'Confirm');
  const d = page.dialog();
  d.confirm.click();

  assert.ok(page.dialog(), 'still open');
  assert.deepEqual(d.buttons.map(function (b) { return b.disabled; }), [true, true, true]);
  assert.equal(note.disabled, true);
  assert.equal(d.confirm.textContent, page.t('common.working'));
  d.confirm.click(); d.cancel.click(); d.close.click();     // none of these can do anything now
  assert.equal(started, 1, 'the save was started once');
  assert.ok(page.dialog(), 'and the dialog cannot be dismissed');

  save.resolve();
  await tick();
  assert.equal(page.dialog(), null, 'closed once the save has finished');
});

test('confirm dialog: it also closes when the save fails (the screen reports the failure itself)', async function () {
  const page = loadUi();
  const save = deferred();
  page.ui.openModal('Title', [], function () { return save.promise; }, 'OK');
  page.dialog().confirm.click();
  save.reject(new Error('network down'));
  await tick();
  assert.equal(page.dialog(), null);
});

test('busyWhile: the buttons are off until the save has finished, then back as they were', async function () {
  const page = loadUi();
  const undo = page.ui.el('button', { text: 'Undo' }), dismiss = page.ui.el('button', { text: 'Done' });
  const save = deferred();
  const result = page.ui.busyWhile([undo, dismiss], save.promise);
  assert.deepEqual([undo.disabled, dismiss.disabled], [true, true]);
  assert.equal(undo.textContent, page.t('common.working'));
  assert.equal(dismiss.textContent, 'Done');
  save.resolve('undone');
  assert.equal(await result, 'undone');
  assert.deepEqual([undo.disabled, dismiss.disabled], [false, false]);
  assert.equal(undo.textContent, 'Undo');
});

test('busyWhile: the buttons come back after a failed save too, and the failure is passed on', async function () {
  const page = loadUi();
  const button = page.ui.el('button', { text: 'Flag duplicates' });
  const save = deferred();
  const result = page.ui.busyWhile([button], save.promise);
  save.reject(new Error('network down'));
  await assert.rejects(result, /network down/);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Flag duplicates');
});

test('typed confirm: nothing runs until the phrase has been typed exactly', function () {
  const page = loadUi();
  let ran = 0;
  page.ui.openTypedConfirm('Reset everything', [], 'RESET ALL', function () { ran++; }, 'Reset');
  const d = page.dialog();
  const input = d.inputs[0];

  d.confirm.click();
  assert.equal(ran, 0, 'empty box: nothing runs');
  assert.ok(page.dialog(), 'and the dialog stays open');

  input.value = 'reset';
  d.confirm.click();
  assert.equal(ran, 0, 'a different phrase: nothing runs');
  assert.ok(page.dialog());

  input.value = '  RESET ALL ';
  d.confirm.click();
  assert.equal(ran, 1, 'the phrase (spaces around it ignored) runs it once');
  assert.equal(page.dialog(), null);
});

test('typed confirm: the dialog is locked while the delete it started is on its way', async function () {
  const page = loadUi();
  const save = deferred();
  page.ui.openTypedConfirm('Reset everything', [], 'RESET ALL', function () { return save.promise; }, 'Reset');
  const d = page.dialog();
  d.inputs[0].value = 'RESET ALL';
  d.confirm.click();
  assert.equal(d.confirm.disabled, true);
  assert.equal(d.inputs[0].disabled, true);
  save.resolve();
  await tick();
  assert.equal(page.dialog(), null);
});

test('confirm dialog: while its save is on its way, the page behind it cannot be reached either (keyboard included)', async function () {
  const page = loadUi();
  const sidebar = page.ui.el('aside', {}), main = page.ui.el('main', {});
  page.document.body.appendChild(sidebar); page.document.body.appendChild(main);
  const save = deferred();
  page.ui.openModal('Title', [], function () { return save.promise; }, 'OK');
  assert.ok(!sidebar.inert && !main.inert, 'an open dialog alone leaves the page as it is');
  page.dialog().confirm.click();
  assert.deepEqual([sidebar.inert, main.inert], [true, true]);
  save.resolve();
  await tick();
  assert.deepEqual([sidebar.inert, main.inert], [false, false]);

  // and it is released after a failed save too
  const failing = deferred();
  page.ui.openModal('Title', [], function () { return failing.promise; }, 'OK');
  page.dialog().confirm.click();
  assert.equal(main.inert, true);
  failing.reject(new Error('network down'));
  await tick();
  assert.equal(main.inert, false);
});
