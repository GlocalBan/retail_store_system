/* Application entry. Restores backend JWT session and initializes Route Guard. */
(async function bootstrap() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  try {
    const token = getAuthToken();
    if (!token) {
      try {
        const cfg = await api.getStoreConfig();
        syncStoreSettingsFromServer(cfg.storeConfig);
      } catch {
        // fallback to default local config
      }
      loginScreen();
      return;
    }
    const res = await api.me();
    activeBranchContext = res.branchContext;
    store.setAuthenticatedUser(res.user);
    syncStoreSettingsFromServer(res.storeConfig);
    if (typeof restoreHeldOrdersFromStorage === 'function') restoreHeldOrdersFromStorage();

    const hashPage = getRouteFromHash();
    const defaultPage = getDefaultPageForUser(res.user);
    if (hashPage) {
      if (store.can(hashPage)) {
        page = hashPage;
      } else {
        forbiddenAttempt = hashPage;
        page = 'forbidden';
      }
    } else {
      page = defaultPage;
      window.location.hash = `#/${defaultPage}`;
    }
    shell();
    if (res.user?.mustChangePassword && typeof changePasswordModal === 'function') {
      changePasswordModal(true);
    }
  } catch (error) {
    if (error.offline) {
      const session = await readOfflineSession().catch(() => null);
      if (session) {
        store.setAuthenticatedUser(session.user);
        activeBranchContext = session.scope;
        syncStoreSettingsFromServer(session.settings);
        if (await restoreOfflineCatalog().catch(() => false)) {
          page = 'pos';
          window.history.replaceState(null, '', '#/pos');
          restoreHeldOrdersFromStorage();
          shell();
          return;
        }
      }
    }
    clearLocalSession();
    loginScreen(error?.status === 401 ? '' : error.message);
  }
})();
