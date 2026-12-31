'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadScripts } = require('./harness');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

// The browser shows index.html's own menu text until every script has loaded and
// i18n.applyStatic() runs, so that text has to be the real Korean label, not a placeholder.
test('the menu text written in index.html is the text the app shows once it has started', function () {
  const t = loadScripts(['js/i18n.js']).CertApp.i18n.t;
  const labels = Array.from(html.matchAll(/data-i18n="([^"]+)">([^<]*)</g));
  assert.ok(labels.length >= 11);
  labels.forEach(function (m) {
    assert.equal(m[2].replace(/&amp;/g, '&'), t(m[1]), m[1]);
  });
});

// UTF-8 Korean saved once more as if it were Western text turns into letters like "ê°œìš”".
test('index.html holds no garbled Korean', function () {
  assert.deepEqual(html.match(/[\u0080-\u00FF][^<>"]*/g) || [], []);
});
