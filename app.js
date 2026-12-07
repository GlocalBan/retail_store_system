/* Application entry. Restores backend JWT session and initializes Route Guard. */
(async function bootstrap() {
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
    setAuthToken('');
    store.setAuthenticatedUser(null);
    resetApiCaches();
    if (typeof clearHeldOrdersStorage === 'function') clearHeldOrdersStorage();
    loginScreen(error?.status === 401 ? '' : error.message);
  }
})();
