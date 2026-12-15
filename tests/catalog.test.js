'use strict';
/* 상품 가격표 — the list of products the issue form offers, each with its selling price.
   It used to be written into the program, so a price change needed a programmer. Now an admin
   keeps it on screen; it is stored with the other settings (the `meta` table) and every PC reads
   it from there. Until someone saves a list, the built-in one applies. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScripts, makeFakeDb, plain } = require('./harness');

function loadCatalogApp() {
  const app = loadScripts(['js/schema.js', 'js/i18n.js', 'js/operator.js', 'js/catalog.js']);
  const db = makeFakeDb();
  app.CertApp.db = db;
  app.CertApp.operator.set('Tester', 'Finance');
  return { CertApp: app.CertApp, db: db, catalog: app.CertApp.catalog, t: app.CertApp.i18n.t };
}
function writes(app) { return app.db.calls.filter(function (c) { return c.op === 'put' || c.op === 'putMany' || c.op === 'remove'; }); }
function audits(app) { return app.db.rows('auditLog'); }
// The list in use, with one product's price changed.
function withPrice(app, detail, amount) {
  return plain(app.catalog.items()).map(function (p) { return p.detail === detail ? Object.assign({}, p, { amount: amount }) : p; });
}
const PULSE8 = 'Pulse 8 1Day Pass';

test('nothing stored: the built-in list applies', function () {
  const app = loadCatalogApp();
  const items = plain(app.catalog.items());
  assert.equal(items.length, 15);
  items.forEach(function (p) { assert.deepEqual(Object.keys(p).sort(), ['amount', 'category', 'detail', 'group']); });
  assert.equal(app.catalog.singleFor('SC_PULSE8').amount, 55000);
  assert.equal(app.catalog.singleFor('GC_100000').amount, 100000);
  assert.equal(app.catalog.singleFor('SC_FB_ROOMS'), null, 'several products: the cashier picks one');
  assert.equal(app.catalog.forCategory('SC_FB_ROOMS').length, 13);
  assert.equal(app.catalog.lastChange(), null);
  assert.deepEqual(plain(app.catalog.sellableCategories()), ['GC_100000', 'SC_FB_ROOMS', 'SC_PULSE8']);

  app.catalog.items()[0].amount = 1;   // what a screen does with its copy stays on that screen
  assert.equal(app.catalog.items()[0].amount, 715000);
});

test('save: the list is stored, applies at once, and the change is on record', async function () {
  const app = loadCatalogApp();
  await app.catalog.save(withPrice(app, PULSE8, 60000));
  assert.equal(app.catalog.singleFor('SC_PULSE8').amount, 60000);
  const stored = app.db.stores.meta.get('productCatalog');
  assert.equal(stored.items.length, 15);
  assert.equal(stored.items.find(function (p) { return p.detail === PULSE8; }).amount, 60000);
  assert.equal(app.catalog.lastChange().updatedBy, app.CertApp.operator.get());
  assert.ok(app.catalog.lastChange().updatedAt);

  assert.equal(audits(app).length, 1);
  const entry = audits(app)[0];
  assert.equal(entry.action, 'PRICE_LIST');
  assert.equal(entry.actor, app.CertApp.operator.get());
  assert.equal(entry.certificateId, null);
  assert.match(entry.note, /Pulse 8 1Day Pass/);
  assert.match(entry.note, /55,000/);
  assert.match(entry.note, /60,000/);
});

test('the record of a change names what was added, removed and re-priced', async function () {
  const app = loadCatalogApp();
  const next = withPrice(app, 'Zest - 1 pax', 210000).filter(function (p) { return p.detail !== 'Zest - 2 pax'; });
  next.push({ group: 'F&B (Zest)', category: 'SC_FB_ROOMS', detail: 'Zest - Brunch', amount: 150000 });
  await app.catalog.save(next);
  const note = audits(app)[0].note;
  assert.match(note, /Zest - 1 pax.*195,000.*210,000/);
  assert.match(note, new RegExp(app.t('pl.change.removed', { detail: 'Zest - 2 pax' }).replace(/[()]/g, '\\$&')));
  assert.match(note, /Zest - Brunch.*150,000/);
  assert.doesNotMatch(note, /Deluxe Room/, 'what did not change is not listed');
});

test('another PC, or a reload, picks the stored list up', async function () {
  const app = loadCatalogApp();
  app.db.stores.meta.set('productCatalog', { key: 'productCatalog', updatedBy: 'Someone (Finance)', updatedAt: '2026-12-15T01:00:00.000Z',
    items: [{ group: 'Pulse 8', category: 'SC_PULSE8', detail: PULSE8, amount: 66000 }] });
  await app.catalog.load();
  assert.equal(app.catalog.items().length, 1);
  assert.equal(app.catalog.singleFor('SC_PULSE8').amount, 66000);
  assert.equal(app.catalog.lastChange().updatedBy, 'Someone (Finance)');

  app.db.stores.meta.delete('productCatalog');   // …and when it was reset there
  await app.catalog.load();
  assert.equal(app.catalog.items().length, 15);
  assert.equal(app.catalog.lastChange(), null);
});

test('save that could not be stored: the list in use stays as it was', async function () {
  const app = loadCatalogApp();
  app.db.failWhen(function (op, store) { return op === 'put' && store === 'meta'; });
  await assert.rejects(app.catalog.save(withPrice(app, PULSE8, 60000)), /network down/);
  assert.equal(app.catalog.singleFor('SC_PULSE8').amount, 55000);
  assert.equal(app.catalog.lastChange(), null);
  assert.equal(audits(app).length, 0);
});

test('a list that is not valid is refused, and nothing is written', async function () {
  const app = loadCatalogApp();
  const good = { group: 'Pulse 8', category: 'SC_PULSE8', detail: PULSE8, amount: 55000 };
  const bad = {
    'no products at all': [],
    'no name': [Object.assign({}, good, { detail: '   ' })],
    'no group': [Object.assign({}, good, { group: '' })],
    'no price': [Object.assign({}, good, { amount: '' })],
    'price of zero': [Object.assign({}, good, { amount: 0 })],
    'negative price': [Object.assign({}, good, { amount: -55000 })],
    'price with a fraction': [Object.assign({}, good, { amount: 55000.5 })],
    'price that is not a number': [Object.assign({}, good, { amount: '오만오천원' })],
    'a kind that does not exist': [Object.assign({}, good, { category: 'SC_GOLF' })],
    'a kind that is no longer sold (SPA)': [Object.assign({}, good, { category: 'SC_SPA' })],
    'a kind that is no longer sold (50,000 gift)': [{ group: 'Gift', category: 'GC_50000', detail: 'Cash Voucher', amount: 50000 }],
    'the same product twice': [good, Object.assign({}, good, { amount: 60000 })],
    'a gift certificate that is not its face value': [{ group: 'Gift', category: 'GC_100000', detail: 'Cash Voucher', amount: 90000 }]
  };
  const reasons = {};
  for (const label of Object.keys(bad)) {
    await assert.rejects(Promise.resolve().then(function () { return app.catalog.save(bad[label]); }), function (err) {
      reasons[label] = err.message;
      return /\S/.test(err.message) && !/^pl\./.test(err.message);   // a sentence, not a missing wording key
    }, label);
  }
  // each is refused for its own reason
  assert.equal(reasons['no products at all'], app.t('pl.err.empty'));
  assert.equal(reasons['no name'], app.t('pl.err.detail', { line: 1 }));
  assert.equal(reasons['no group'], app.t('pl.err.group', { line: 1 }));
  assert.equal(reasons['price of zero'], app.t('pl.err.amount', { line: 1, detail: PULSE8 }));
  assert.equal(reasons['price that is not a number'], app.t('pl.err.amount', { line: 1, detail: PULSE8 }));
  assert.equal(reasons['a kind that is no longer sold (SPA)'], app.t('pl.err.category', { line: 1 }));
  assert.equal(reasons['the same product twice'], app.t('pl.err.duplicate', { line: 2, detail: PULSE8 }));
  assert.equal(reasons['a gift certificate that is not its face value'], app.t('pl.err.faceValue', { line: 1, amount: '100,000' }));
  assert.equal(writes(app).length, 0);
  assert.equal(app.catalog.items().length, 15);
});

test('what is typed is tidied: spaces trimmed, a price typed with commas read as a number', async function () {
  const app = loadCatalogApp();
  await app.catalog.save([{ group: '  Pulse 8 ', category: 'SC_PULSE8', detail: ' Pulse 8 1Day Pass  ', amount: '60,000' }]);
  assert.deepEqual(plain(app.catalog.items()), [{ group: 'Pulse 8', category: 'SC_PULSE8', detail: PULSE8, amount: 60000 }]);
  assert.deepEqual(plain(app.db.stores.meta.get('productCatalog').items), plain(app.catalog.items()));
});

test('saving the list as it already is writes nothing', async function () {
  const app = loadCatalogApp();
  const result = await app.catalog.save(plain(app.catalog.items()));
  assert.equal(result.changed, false);
  assert.equal(writes(app).length, 0);
});

test('a stored list that cannot be read, or is broken, leaves the list in use alone', async function () {
  const app = loadCatalogApp();
  app.db.failWhen(function (op, store) { return op === 'get' && store === 'meta'; });
  await app.catalog.load();   // does not throw: the page must still open
  assert.equal(app.catalog.items().length, 15);

  app.db.failWhen(null);
  for (const items of ['oops', [], [{ group: 'x', category: 'SC_PULSE8', detail: 'x', amount: 'free' }]]) {
    app.db.stores.meta.set('productCatalog', { key: 'productCatalog', items: items });
    await app.catalog.load();
    assert.equal(app.catalog.items().length, 15);
    assert.equal(app.catalog.lastChange(), null);
  }
});

test('reset: the stored list is removed and the built-in one applies again', async function () {
  const app = loadCatalogApp();
  await app.catalog.save(withPrice(app, PULSE8, 60000));
  await app.catalog.reset();
  assert.equal(app.db.stores.meta.has('productCatalog'), false);
  assert.equal(app.catalog.singleFor('SC_PULSE8').amount, 55000);
  assert.equal(app.catalog.lastChange(), null);
  assert.equal(audits(app).length, 2);
  assert.match(audits(app).find(function (e) { return /60,000.*55,000/.test(e.note); }).note, /Pulse 8 1Day Pass/);

  // nothing stored: a reset has nothing to do
  const before = writes(app).length;
  assert.equal((await app.catalog.reset()).changed, false);
  assert.equal(writes(app).length, before);
});

test('reset that could not be stored: the saved list stays in use', async function () {
  const app = loadCatalogApp();
  await app.catalog.save(withPrice(app, PULSE8, 60000));
  app.db.failWhen(function (op, store) { return op === 'remove' && store === 'meta'; });
  await assert.rejects(app.catalog.reset(), /network down/);
  assert.equal(app.catalog.singleFor('SC_PULSE8').amount, 60000);
});

test('the list is saved even when its record in the audit log could not be written, and that is reported', async function () {
  const app = loadCatalogApp();
  app.db.failWhen(function (op, store) { return store === 'auditLog'; });
  await assert.rejects(app.catalog.save(withPrice(app, PULSE8, 60000)), /network down/);
  assert.equal(app.catalog.singleFor('SC_PULSE8').amount, 60000, 'it is stored, so it applies');
  assert.equal(app.db.stores.meta.get('productCatalog').items.length, 15);
});
