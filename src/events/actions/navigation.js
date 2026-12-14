function handleNavigationAction(a) {
  switch (a.action) {
    case 'branch-select':
      branchSelectionModal();
      break;
    case 'branch-admin':
      branchAdminModal(a.mode);
      break;
    case 'navigate':
      navigate(a.page);
      $('#global-results')?.remove();
      break;

    case 'fill-login': {
      const form = $('#login-form');
      if (form) {
        const userIn = form.querySelector('input[name="username"]');
        const passIn = form.querySelector('input[name="password"]');
        if (userIn) userIn.value = a.username || 'admin';
        if (passIn) passIn.value = '123456';
        userIn?.focus();
      }
      break;
    }

    case 'open-profile':
      profileModal();
      break;

    case 'open-change-password':
      changePasswordModal();
      break;

    case 'logout': {
      const unsavedCount = (posCart?.items?.length || 0);
      const hasUnsavedPos = store.can('pos') && unsavedCount > 0;
      const bodyMsg = hasUnsavedPos
        ? `Cảnh báo: Đang có <strong>${unsavedCount} dòng sản phẩm</strong> trong giỏ POS chưa thanh toán. Bạn có chắc chắn muốn đăng xuất khỏi tài khoản <strong>${e(store.user?.username || '')}</strong>?`
        : `Bạn có chắc chắn muốn đăng xuất khỏi tài khoản <strong>${e(store.user?.fullName || store.user?.name || '')}</strong>? Phiên làm việc hiện tại sẽ bị thu hồi.`;
      confirmation('Xác nhận đăng xuất?', bodyMsg, async () => {
        try {
          await api.logout();
        } catch {
          // Always clear local session even if token already expired
        }
        clearLocalSession();
        productsTab = 'products';
        inventoryTab = 'stock';
        promotionsTab = 'promotions';
        purchasesTab = 'pos';
        b2bConsoleSubTab = 'overview';
        filters = {};
        pagination = {};
        chartDays = 7;
        activeCategory = 'Tất cả';
        window.location.hash = '';
        loginScreen();
        notify('Bạn đã đăng xuất an toàn.');
      });
      break;
    }

    case 'mobile-menu': {
      const nextOpen = !$('.sidebar')?.classList.contains('open');
      $('.sidebar')?.classList.toggle('open', nextOpen);
      document.body.classList.toggle('menu-open', nextOpen);
      break;
    }

    case 'mobile-menu-close':
      $('.sidebar')?.classList.remove('open');
      document.body.classList.remove('menu-open');
      break;

    case 'toggle-sidebar': {
      setSidebarCollapsed(!sidebarCollapsed);
      const toggleBtn = $('[data-action="toggle-sidebar"]');
      if (toggleBtn) {
        toggleBtn.innerHTML = icon(sidebarCollapsed ? 'collapse-right' : 'collapse-left');
        toggleBtn.title = sidebarCollapsed ? 'Mở rộng menu bên trái' : 'Thu gọn menu bên trái';
        toggleBtn.setAttribute('aria-label', toggleBtn.title);
        hydrateIcons();
      }
      break;
    }

    case 'close-modal':
      if (modalContext && modalContext.forced) {
        notify('Bạn cần hoàn tất đổi mật khẩu bắt buộc hoặc chọn Đăng xuất.', true);
        break;
      }
      closeModal();
      break;

    case 'close-confirm-modal':
      if (typeof closeConfirmModal === 'function') closeConfirmModal();
      break;

    case 'close-scanner-modal':
      if (typeof closeBarcodeScanner === 'function') closeBarcodeScanner();
      break;

    case 'scan-camera-start':
      if (typeof startBarcodeCamera === 'function') startBarcodeCamera();
      break;

    case 'scan-camera-stop':
      if (typeof stopBarcodeCamera === 'function') stopBarcodeCamera();
      break;

    case 'scan-camera-switch':
      if (typeof __scannerFacingMode !== 'undefined') {
        __scannerFacingMode = __scannerFacingMode === 'environment' ? 'user' : 'environment';
      }
      if (typeof startBarcodeCamera === 'function') startBarcodeCamera();
      break;

    case 'scan-upload-trigger':
      $('#scanner-file-input')?.click();
      break;

    case 'confirm': {
      if (window.__confirmInFlight) break;
      const fn = confirmContext?.onConfirm || modalContext?.onConfirm;
      if (confirmContext?.onConfirm && typeof closeConfirmModal === 'function') {
        closeConfirmModal();
      } else {
        closeModal();
      }
      if (typeof fn === 'function') {
        window.__confirmInFlight = true;
        Promise.resolve()
          .then(() => fn())
          .catch((err) => notify(err?.message || 'Thao tác thất bại.', true))
          .finally(() => {
            window.__confirmInFlight = false;
          });
      }
      break;
    }

    case 'chart-period':
      chartDays = Number(a.days) || 7;
      loadDashboardData(true);
      break;

    case 'paginate': {
      const delta = Number(a.delta || 0);
      const current = Math.max(1, pagination[a.key] || 1);
      const next = current + delta;
      const meta = apiState.serverMeta?.[a.key];
      const serverPage = Math.max(1, Number(meta?.page || 1));
      const listKeyMap = {
        orders: ['orders', loadOrdersData],
        purchases: ['purchases', loadPurchasesData],
        grns: ['grns', loadGrnsData],
        payables: ['payables', loadPayablesData],
        'supplier-returns': ['supplierReturns', loadSupplierReturnsData],
        returns: ['returns', loadReturnsData],
        audits: ['stockAudits', loadStockAuditsData],
        writeoffs: ['writeoffs', loadNearExpiryData],
        customers: ['customers', loadCustomersData],
      };
      const mapped = listKeyMap[a.key];
      if (mapped && meta) {
        const localTotalPages = Math.max(1, Math.ceil((apiState[mapped[0]] || []).length / 10));
        if (delta > 0 && next > localTotalPages && meta.hasMore) {
          apiState.serverPages[a.key] = serverPage + 1;
          pagination[a.key] = 1;
          mapped[1](true);
          break;
        }
        if (delta < 0 && next < 1 && serverPage > 1) {
          apiState.serverPages[a.key] = serverPage - 1;
          pagination[a.key] = Math.max(1, Math.ceil((meta.limit || 200) / 10));
          mapped[1](true);
          break;
        }
      }
      pagination[a.key] = Math.max(1, next);
      render();
      break;
    }

    case 'notifications': {
      const lowList = apiState.productsLoaded
        ? (apiState.products || []).filter((p) => p.status === 'DangKinhDoanh' && Number(p.stockQty) <= Number(p.minStock || 15))
        : (apiState.dashboardData?.queues?.lowStockProducts || []);
      const nearExpiryProducts = apiState.productsLoaded
        ? (apiState.products || []).filter((p) => p.isNearExpiry || Number(p.expiredBatchQty || 0) > 0)
        : [];
      const nearExpirySummary = apiState.nearExpiry?.summary || null;
      const queues = apiState.dashboardData?.queues || {};
      const pendingItems = [
        queues.pendingReturns ? `<strong>${number(queues.pendingReturns)}</strong> phiếu trả hàng chờ duyệt` : '',
        queues.pendingAudits ? `<strong>${number(queues.pendingAudits)}</strong> phiếu kiểm kê chờ xử lý` : '',
        queues.draftPurchases ? `<strong>${number(queues.draftPurchases)}</strong> đơn nhập hàng đang nháp/thương lượng` : '',
        queues.pendingWriteOffs ? `<strong>${number(queues.pendingWriteOffs)}</strong> phiếu xuất hủy chờ duyệt` : '',
      ].filter(Boolean);

      const blocks = [];
      if (pendingItems.length) {
        blocks.push(
          `<div class="note blue"><strong>Hàng đợi chờ duyệt:</strong> ${pendingItems.join(' · ')}</div>`,
        );
      }
      if (nearExpirySummary && (nearExpirySummary.expiredCount > 0 || nearExpirySummary.nearExpiryCount > 0)) {
        blocks.push(
          `<div class="note red"><strong>Cảnh báo hạn sử dụng (FEFO):</strong> ${number(nearExpirySummary.expiredCount)} lô quá hạn (${number(nearExpirySummary.expiredQty)} đv) · ${number(nearExpirySummary.nearExpiryCount)} lô cận date (${number(nearExpirySummary.nearExpiryQty)} đv).</div>`,
        );
      } else if (nearExpiryProducts.length) {
        blocks.push(
          ...nearExpiryProducts.slice(0, 6).map(
            (p) =>
              `<div class="note red"><strong>${e(p.name)}</strong> (${e(p.sku)}) · ${
                Number(p.expiredBatchQty || 0) > 0
                  ? `Có ${number(p.expiredBatchQty)} đv quá hạn`
                  : `Cận date còn ${p.daysToExpiry <= 0 ? 'hết hạn hôm nay' : `${p.daysToExpiry} ngày`} (${number(p.nearExpiryQty || p.stockQty)} đv)`
              }</div>`,
          ),
        );
      }
      if (lowList.length) {
        blocks.push(
          ...lowList
            .slice(0, 10)
            .map(
              (p) =>
                `<div class="note yellow"><strong>${e(p.name)}</strong> · Tồn hiện tại: ${number(p.stockQty)} / tối thiểu ${number(p.minStock || 15)}.</div>`,
            ),
        );
      }
      showModal(
        'Thông báo cửa hàng',
        `<div class="modal-content stack">${
          blocks.join('') || empty('Cửa hàng vận hành ổn định', 'Không có mặt hàng nào ở mức tồn kho tối thiểu, cận date hoặc chờ duyệt.')
        }<div class="row gap8 wrap">${store.can('inventory') ? action('navigate-modal', 'Xem lô cận date & kho', 'box', '', 'data-page="inventory"') : ''}${store.can('purchases') ? action('navigate-modal', 'Xem phiếu nhập', 'truck', '', 'data-page="purchases"') : ''}${store.can('returns') ? action('navigate-modal', 'Xem phiếu trả hàng', 'return', '', 'data-page="returns"') : ''}</div></div>`,
      );
      break;
    }

    case 'navigate-modal':
      closeModal();
      navigate(a.page);
      break;

    default:
      return false;
  }
  return true;
}
