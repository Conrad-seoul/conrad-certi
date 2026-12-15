'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts } = require('./harness');

// The router only needs a container to empty and a nav list to highlight.
function loadRouter() {
  const container = { innerHTML: 'old' };
  const app = loadScripts(['js/ui/router.js'], {
    document: {
      querySelectorAll: function () { return []; },
      getElementById: function () { return container; }
    }
  });
  return { router: app.CertApp.router, container: container };
}

function fakeView(withDataChanged) {
  const view = { renders: 0, dataChanges: 0, render: function () { view.renders++; } };
  if (withDataChanged) view.onDataChanged = function () { view.dataChanges++; };
  return view;
}

test('dataChanged lets the current view redraw itself instead of rebuilding the screen', function () {
  const r = loadRouter();
  const list = fakeView(true), other = fakeView(true);
  r.router.register('certlist', list);
  r.router.register('overview', other);
  r.router.go('certlist');
  r.container.innerHTML = 'what the user is working on';

  r.router.dataChanged();

  assert.equal(list.dataChanges, 1);
  assert.equal(list.renders, 1, 'not rendered from scratch again');
  assert.equal(r.container.innerHTML, 'what the user is working on', 'screen was not emptied');
  assert.equal(other.dataChanges, 0, 'only the view on screen is told');
});

test('dataChanged rebuilds a view that cannot redraw itself', function () {
  const r = loadRouter();
  const plainView = fakeView(false);
  r.router.register('legacy', plainView);
  r.router.go('legacy');
  r.router.dataChanged();
  assert.equal(plainView.renders, 2);
});

test('dataChanged before any view is shown does nothing', function () {
  const r = loadRouter();
  r.router.register('certlist', fakeView(true));
  assert.doesNotThrow(function () { r.router.dataChanged(); });
});

test('refresh still rebuilds the current view from scratch', function () {
  const r = loadRouter();
  const list = fakeView(true);
  r.router.register('certlist', list);
  r.router.go('certlist');
  r.router.refresh();
  assert.equal(list.renders, 2);
  assert.equal(list.dataChanges, 0);
});
