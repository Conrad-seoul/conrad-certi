/* CertApp bootstrap */
window.CertApp = window.CertApp || {};
CertApp.cache = { certificates: [], miscRevenue: [] };

CertApp.boot = function () {
  CertApp.bootStartedAt = Date.now();   // the cache holds everything saved up to about this moment
  return CertApp.db.open().then(function () {
    // The two cached tables do not depend on each other, so they load side by side — and so does
    // the price list (catalog.load never fails the start: without it the built-in list applies).
    return Promise.all([CertApp.db.getAll('certificates'), CertApp.db.getAll('miscRevenueEntries'), CertApp.catalog.load()]);
  }).then(function (loaded) {
    CertApp.cache.certificates = loaded[0];
    CertApp.cache.miscRevenue = loaded[1];
  });
};

CertApp.wireNav = function () {
  document.querySelectorAll('.nav-item').forEach(function (item) {
    item.addEventListener('click', function () {
      CertApp.router.go(item.dataset.view);
    });
  });
  // Conrad logo acts as a "home" button: jump to 개요 and re-render it fresh. router.go() clears
  // and rebuilds the view even when it's already the current one, so this doubles as a refresh.
  var brand = document.querySelector('.sidebar-brand');
  if (brand) {
    brand.addEventListener('click', function () { CertApp.router.go('overview'); });
  }
};

var REGISTERED_VIEW_NAMES = ['overview', 'certlist', 'expiry', 'miscrevenue', 'posting', 'integrity', 'auditlog', 'importexport', 'guide'];

CertApp.registerViews = function () {
  CertApp.router.register('overview', CertApp.viewOverview);
  CertApp.router.register('certlist', CertApp.viewCertificateList);
  CertApp.router.register('expiry', CertApp.viewExpiryQueue);
  CertApp.router.register('miscrevenue', CertApp.viewMiscRevenue);
  CertApp.router.register('posting', CertApp.viewPosting);
  CertApp.router.register('integrity', CertApp.viewIntegrity);
  CertApp.router.register('auditlog', CertApp.viewAuditLog);
  CertApp.router.register('importexport', CertApp.viewImportExport);
  CertApp.router.register('guide', CertApp.viewGuide);
};

function startApp() {
  CertApp.ui.renderOperatorChip();
  if (!CertApp.operator.get()) CertApp.ui.promptOperator();
  // A "사용자 전환" button in the sidebar footer lets anyone re-enter their name (no password).
  CertApp.ui.renderSwitchUserLink();
  // Shared-password mode (disabled): a "로그아웃" link that clears the login session.
  if (CertApp.loginEnabled && CertApp.loginEnabled()) CertApp.ui.renderLogoutLink();
  CertApp.registerViews();
  CertApp.wireNav();
  // Admin mode: hide admin-only menus for general users + render the 관리자 모드 toggle.
  CertApp.access.apply();
  CertApp.boot().then(function () {
    // Return to whichever tab the user was last on (a real browser reload otherwise always
    // dropped back to Overview/Import), falling back to the original data-driven default
    // only on a genuinely fresh session with no recorded tab yet.
    var lastView = CertApp.router.getLastView();
    var startView = (lastView && REGISTERED_VIEW_NAMES.indexOf(lastView) !== -1)
      ? lastView
      : (CertApp.cache.certificates.length > 0 ? 'overview' : 'importexport');
    if (!CertApp.access.canView(startView)) startView = 'overview';
    CertApp.router.go(startView);

    // Cloud (Supabase) mode: mirror other PCs' changes into this session in real time. Changes
    // arrive already merged into CertApp.cache (see db-cloud.subscribe); a short debounce
    // coalesces bursts into a single redraw. router.dataChanged(), not refresh(): a full
    // re-render would close the issue form and clear ticks and filters under the user's hands
    // every time somebody else saves.
    if (CertApp.cloudEnabled && CertApp.cloudEnabled() && CertApp.dbCloud && CertApp.dbCloud.subscribe) {
      var refreshTimer = null;
      CertApp.dbCloud.subscribe(function () {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(function () { CertApp.router.dataChanged(); }, 300);
      }, { syncedAt: CertApp.bootStartedAt });

      // Realtime only delivers while connected. Whenever the channel reports that it is connected
      // (again), db-cloud catches up on what was missed — see resync() there. Two more moments
      // ask for the same catch-up, in case a dead connection goes unnoticed for a while: the
      // browser reporting the network is back, and this tab being looked at again after it was
      // out of sight for some minutes (a PC waking from sleep).
      var AWAY_MS = 5 * 60 * 1000;
      var hiddenSince = null;
      var catchUp = function () {
        CertApp.dbCloud.resync().catch(function (err) { console.warn('[CertApp] catch-up failed', err); });
      };
      window.addEventListener('online', catchUp);
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) { hiddenSince = Date.now(); return; }
        if (hiddenSince !== null && Date.now() - hiddenSince >= AWAY_MS) catchUp();
        hiddenSince = null;
      });
    }
  }).catch(function (err) {
    console.error('[CertApp] boot failed', err);
    CertApp.ui.toast(CertApp.i18n.t('boot.fail') + err.message, 'error');
  });
}

document.addEventListener('DOMContentLoaded', function () {
  CertApp.i18n.applyStatic();
  // Gate the app behind the shared-password login when enabled; otherwise start immediately.
  if (CertApp.loginEnabled && CertApp.loginEnabled()) {
    CertApp.auth.currentSession().then(function (session) {
      if (session) startApp(); else CertApp.auth.showLoginScreen(startApp);
    }).catch(function () { CertApp.auth.showLoginScreen(startApp); });
  } else {
    startApp();
  }
});
