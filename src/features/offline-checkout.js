'use strict';

const offlinePosStore = globalThis.indexedDB ? RetailOfflinePos.createStore(indexedDB) : null;
let posConnectionLost = false;
let offlineOrders = [];
let offlineSyncPromise = null;

function posIsOffline() {
  return posConnectionLost || navigator.onLine === false;
}

function posSessionIdentity() {
  try {
    const payload = getAuthToken().split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = JSON.parse(atob(payload));
    return decoded.sub && Date.now() < Number(decoded.exp) * 1000 ? decoded.sub : '';
  } catch {
    return '';
  }
}

function markPosOffline() {
  if (posConnectionLost) return;
  posConnectionLost = true;
  if (page === 'pos' && $('#content')) render();
}

async function cacheOfflinePos(checkpoint) {
  if (!offlinePosStore || !activeBranchContext || !store.hasPermission('POS_SELL') || !posSessionIdentity()) return;
  const { user, data } = store;
  const scope = activeBranchContext;
  sessionStorage.setItem(BRANCH_SELECTION_KEY, JSON.stringify({ branchId: scope.branchId, registerId: scope.registerId }));
  const catalog = {
    products: apiState.products.map(({ costPrice, inventoryValue, ...saleProduct }) => saleProduct),
    activePromotions: apiState.activePromotions,
    activeVouchers: apiState.activeVouchers,
    customers: apiState.customers.filter((customer) => customer.status === 'HoatDong'),
    shift: apiState.currentShift,
  };
  await offlinePosStore.saveSession(user, data.settings, scope);
  await offlinePosStore.saveCatalog(user.id, scope, catalog, checkpoint);
  await loadOfflineOrders();
}

async function readOfflineSession() {
  const userId = posSessionIdentity();
  if (!userId || !offlinePosStore) return null;
  const selection = readBranchSelection();
  if (!selection.branchId || !selection.registerId) return null;
  const session = await offlinePosStore.loadSession(userId, selection);
  return session && !session.user.mustChangePassword ? session : null;
}

async function loadOfflineOrders() {
  if (!offlinePosStore || !store.user || !activeBranchContext) return;
  const userId = store.user.id;
  const scope = activeBranchContext;
  const orders = await offlinePosStore.list(userId, scope);
  if (userId === store.user?.id && scope === activeBranchContext) offlineOrders = orders;
}

async function restoreOfflineCatalog() {
  if (!offlinePosStore || !store.user || !activeBranchContext) return false;
  const userId = posSessionIdentity();
  const scope = activeBranchContext;
  if (userId !== store.user.id) return false;
  const { catalog, orders } = await offlinePosStore.loadCatalogState(userId, scope);
  if (!catalog || userId !== store.user?.id || scope !== activeBranchContext) return false;
  offlineOrders = orders;
  const reservedQty = new Map();
  const reservedPoints = new Map();
  for (const order of orders) {
    const covered = catalog.settledThrough === undefined
      ? Date.parse(order.result?.updatedAt) <= catalog.savedAt
      : order.seq <= catalog.settledThrough;
    if (order.result?.status === 'SYNCED' && covered) continue;
    for (const line of order.body.items) {
      const quoted = order.body.offlineQuote.lines.find((entry) => entry.productId === line.productId);
      reservedQty.set(line.productId, (reservedQty.get(line.productId) || 0) + line.qty * quoted.conversionFactor);
    }
    if (order.body.customerId) {
      const id = order.body.customerId;
      reservedPoints.set(id, (reservedPoints.get(id) || 0) + (Number(order.body.redeemPoints) || 0));
    }
  }
  apiState.products = catalog.products.map((product) => ({ ...product,
    stockQty: Math.max(0, product.stockQty - (reservedQty.get(product.id) || 0)),
  }));
  apiState.customers = catalog.customers.map((customer) => ({ ...customer,
    loyaltyPoints: Math.max(0, Number(customer.loyaltyPoints || 0) - (reservedPoints.get(customer.id) || 0)),
  }));
  apiState.activePromotions = catalog.activePromotions;
  apiState.activeVouchers = catalog.activeVouchers;
  apiState.currentShift = catalog.shift;
  apiState.productsLoaded = apiState.activePromotionsLoaded = apiState.activeVouchersLoaded =
    apiState.customersLoaded = apiState.currentShiftLoaded = true;
  return true;
}

function offlineQuote(pricing) {
  return { totalAmount: pricing.totalAmount, shiftId: apiState.currentShift?.id || null, lines: posCart.items.map((item) => {
    const product = apiState.products.find((row) => row.id === item.productId);
    const exempt = product?.taxRate === 'KCT';
    return { productId: item.productId, unitPrice: item.salePrice, conversionFactor: item.conversionFactor || 1,
      taxRate: exempt ? null : Number(product?.taxRate ?? store.data.settings.taxRate ?? 8), taxCategory: exempt ? 'KCT' : 'TAXABLE' };
  }) };
}

function findOfflineDiscount(items, code) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date());
  const part = (name) => today.find((item) => item.type === name)?.value.padStart(2, '0');
  const day = `${part('year')}-${part('month')}-${part('day')}`;
  const discount = items.find((item) => item.code === code && item.startDate <= day && item.endDate >= day && item.remainingUses > 0);
  if (!discount) throw new Error('Không tìm thấy mã ưu đãi khả dụng trong danh mục offline.');
  return discount;
}

async function queueOfflineCheckout(body, key) {
  if (!offlinePosStore || !activeBranchContext || posSessionIdentity() !== store.user?.id) {
    throw new Error('Phiên POS offline chưa sẵn sàng. Vui lòng kết nối lại và đăng nhập.');
  }
  const userId = store.user.id;
  const scope = activeBranchContext;
  if (!await offlinePosStore.loadCatalog(userId, scope)) throw new Error('Danh mục offline chưa được tải hoặc đã hết hạn.');
  const pricing = computePosCartPricing();
  if (pricing.hasLineDiscountViolation) throw new Error('Phê duyệt giảm giá bằng PIN cần kết nối máy chủ. Hãy giữ giỏ và thử lại khi có mạng.');
  if ((body.promotionCode && !pricing.promoValid) || (body.voucherCode && !pricing.voucherValid)) {
    throw new Error('Ưu đãi chưa đủ điều kiện cho phiếu này. Kiểm tra giỏ hàng hoặc bỏ mã ưu đãi.');
  }
  if (body.paymentMethod === 'CASH' || body.payments?.some((leg) => leg.method === 'CASH')) {
    if (!apiState.currentShift) throw new Error('Cần ca tiền mặt đã mở trước khi bán offline.');
  }
  const { overrideToken, ...tender } = body;
  const order = await offlinePosStore.enqueue({ userId, scope, key,
    body: { ...tender, offlineQuote: offlineQuote(pricing) }, receipt: {
      lines: posCart.items.map((row) => ({ name: row.name, qty: row.qty, unitName: row.unitName, unitPrice: row.salePrice })),
      subtotal: pricing.subtotal, taxBreakdown: pricing.taxBreakdown, total: pricing.totalAmount,
    } });
  resetPosCart();
  await restoreOfflineCatalog();
  if (page === 'pos') render();
  showOfflineReceipt(order);
  return order;
}

async function logPosCartException(data) {
  const eventKey = genIdempotencyKey('pos-event');
  try {
    if (!posIsOffline()) return await api.recordPosException({ ...data, eventKey });
  } catch (error) {
    if (!error.offline) throw error;
  }
  if (!offlinePosStore || !activeBranchContext || posSessionIdentity() !== store.user?.id) {
    throw new Error('Không thể ghi ngoại lệ POS khi chưa có phiên offline hợp lệ.');
  }
  await offlinePosStore.saveException(store.user.id, activeBranchContext, { ...data, eventKey });
}

function showOfflineReceipt(order) {
  const receipt = order.receipt;
  modalContext = { type: 'offline-receipt', order };
  showModal('Phiếu thanh toán tạm', `<article class="modal-content stack" id="offline-provisional-receipt">
    <strong>${e(order.body.offlineReceiptId)}</strong><p>${date(order.createdAt)} · ${e(order.scope.branchCode)} · ${e(order.scope.registerCode)}</p>
    ${order.result?.status === 'SYNCED'
      ? `<p class="note green">Đã đồng bộ · Hóa đơn ${e(order.result.orderId)}</p>`
      : '<p class="note yellow">Phiếu tạm chờ đồng bộ. Hóa đơn được cấp sau khi máy chủ xác nhận giao dịch.</p>'}
    ${order.body.offlineQuote?.shiftId ? `<p>Ca gốc <strong>${e(order.body.offlineQuote.shiftId)}</strong></p>` : ''}
    ${order.result?.status === 'CONFLICT' ? `<p class="note yellow">Lý do cần đối chiếu · ${e(order.result.message)}</p>` : ''}
    ${table(['Sản phẩm', 'Số lượng', 'Đơn giá'], receipt.lines.map((line) => `<tr><td>${e(line.name)}</td>
      <td>${number(line.qty)} ${e(line.unitName || '')}</td><td>${money(line.unitPrice)}</td></tr>`))}
    <div class="between"><span>Tạm tính</span><strong>${money(receipt.subtotal)}</strong></div>
    ${taxBreakdownRows(receipt.taxBreakdown)}
    ${order.body.payments ? order.body.payments.map((leg) => `<div class="between"><span>${e(leg.method)}</span><strong>${money(leg.amount)}</strong></div>`).join('') : ''}
    <div class="between"><strong>Tổng thanh toán</strong><strong>${money(receipt.total)}</strong></div>
  </article><div class="modal-footer">${action('offline-receipt-print', 'In phiếu tạm', 'print')}${action('close-modal', 'Đóng')}</div>`, true);
}

function offlinePosControls() {
  const pending = offlineOrders.filter((row) => row.result?.status !== 'SYNCED').length;
  return `<div class="row gap8" aria-live="polite">${posIsOffline() ? '<strong class="badge yellow">Chế độ Offline</strong>' : ''}
    ${posIsOffline() || pending ? action('offline-orders', `Hàng chờ đồng bộ${pending ? ` (${pending})` : ''}`, 'clock', 'small') : ''}</div>`;
}

async function offlineOrdersModal(expectedContext = null) {
  await loadOfflineOrders();
  if (expectedContext && modalContext !== expectedContext) return;
  modalContext = { type: 'offline-orders' };
  const firstPending = offlineOrders.find((row) => row.result?.status !== 'SYNCED');
  showModal('Hàng chờ POS offline', `<div class="modal-content stack" id="offline-order-list">
    ${table(['Phiếu tạm', 'Tổng thanh toán', 'Trạng thái'], offlineOrders.map((row) => `<tr>
      <td><button type="button" class="text-link" data-action="offline-receipt" data-id="${e(row.key)}">${e(row.body.offlineReceiptId)}</button></td>
      <td>${money(row.receipt.total)}</td><td>${row.result?.status === 'SYNCED'
        ? badge(`Đã đồng bộ · ${row.result.orderId}`, 'green') : row.result?.status === 'CONFLICT'
          ? `<strong class="negative">Cần đối chiếu</strong><p>${e(row.result.message)}</p>
            ${row === firstPending && row.result.code === 'OFFLINE_SHIFT_CONFLICT' && !posIsOffline()
              ? `<button type="button" class="btn small" data-action="offline-reconcile" data-id="${e(row.key)}">Quản lý đối chiếu</button>` : ''}`
          : badge('Chờ đồng bộ', 'yellow')}</td></tr>`))}
  </div><div class="modal-footer">${action('offline-sync', 'Đồng bộ ngay', 'refresh', 'primary')}${action('close-modal', 'Đóng')}</div>`, true);
}

function offlineReconcileModal(key) {
  const row = offlineOrders.find((item) => item.result?.status !== 'SYNCED');
  if (row?.key !== key || row.result?.code !== 'OFFLINE_SHIFT_CONFLICT' || posIsOffline()) return;
  modalContext = { type: 'offline-reconcile', key };
  showModal('Đối chiếu phiếu thu tiền mặt', `<form id="offline-reconcile-form">
    <div class="modal-content stack">
      <p>${e(row.body.offlineReceiptId)} · Ca gốc ${e(row.body.offlineQuote.shiftId)}</p>
      <p>Tổng thanh toán <strong>${money(row.receipt.total)}</strong> · Tiền mặt <strong>${money(
        row.body.payments ? row.body.payments.find((leg) => leg.method === 'CASH')?.amount : row.receipt.total,
      )}</strong></p>
      <p class="note">Tiền mặt sẽ được ghi bổ sung vào ca gốc. Số liệu đã chốt ca giữ nguyên.</p>
      ${field('Lý do đối chiếu', 'reason', '', 'text', 'required minlength="3" maxlength="300"')}
      ${supervisorFields()}
      ${formError()}
    </div>
    <div class="modal-footer">${action('offline-orders', 'Quay lại')}<button type="submit" class="btn primary">Xác nhận đối chiếu</button></div>
  </form>`);
}

function syncOfflineOrders(reconciliation = null) {
  if (offlineSyncPromise) {
    return reconciliation ? offlineSyncPromise.catch(() => {}).then(() => syncOfflineOrders(reconciliation)) : offlineSyncPromise;
  }
  if (!offlinePosStore || !store.hasPermission('POS_SELL') || !activeBranchContext || !posSessionIdentity()) return Promise.resolve();
  const userId = store.user.id;
  const scope = activeBranchContext;
  async function run() {
    if (!navigator.onLine) throw Object.assign(new Error('Thiết bị chưa có kết nối mạng.'), { offline: true });
    await apiRequest('GET', '/api/health');
    const resumed = posConnectionLost;
    posConnectionLost = false;
    await loadOfflineOrders();
    if (store.user?.id !== userId || activeBranchContext !== scope) return;
    let synced = 0;
    let authLost = false;
    try {
      if (reconciliation) {
        const row = offlineOrders.find((item) => item.key === reconciliation.key);
        if (row?.result?.status === 'SYNCED') return { synced: 0 };
        if (!row || row !== offlineOrders.find((item) => item.result?.status !== 'SYNCED') || row.result?.code !== 'OFFLINE_SHIFT_CONFLICT') {
          throw new Error('Hàng chờ đã thay đổi. Vui lòng mở lại phiếu cần đối chiếu.');
        }
        const body = { ...row.body, offlineSoldAt: row.body.offlineSoldAt ?? row.createdAt };
        const { item } = await api.reconcileOfflineCheckout(body, reconciliation.approval, row.key, scope);
        await offlinePosStore.saveResult({ key: row.key, status: 'SYNCED', orderId: item.id, updatedAt: new Date().toISOString() });
        synced = 1;
        return { synced: 1 };
      }
      const result = await RetailOfflinePos.replayOrders(offlineOrders, async (row) => {
        if (store.user?.id !== userId || activeBranchContext !== scope) throw Object.assign(new Error('Phiên POS đã thay đổi.'), { status: 401 });
        const body = { ...row.body, offlineSoldAt: row.body.offlineSoldAt ?? row.createdAt };
        return (await api.checkoutPos(body, row.key, scope)).item;
      }, async (row) => {
        await offlinePosStore.saveResult(row);
        if (row.status === 'SYNCED') synced += 1;
      });
      const exceptions = await offlinePosStore.listExceptions(userId, scope);
      for (const row of exceptions) {
        if (store.user?.id !== userId || activeBranchContext !== scope) return;
        await api.recordPosException(row.body, scope);
        await offlinePosStore.removeException(row.key);
      }
      return result;
    } catch (err) {
      if (err?.status === 401) authLost = true;
      throw err;
    } finally {
      if (store.user?.id === userId && activeBranchContext === scope) {
        await loadOfflineOrders().catch(() => {});
        if ((synced > 0 || resumed) && !authLost) {
          await loadPosData(true).catch(() => {});
        }
        if (modalContext?.type === 'offline-orders') {
          await offlineOrdersModal(modalContext).catch(() => {});
        } else if (modalContext?.type === 'offline-receipt') {
          const updated = offlineOrders.find((row) => row.key === modalContext.order?.key);
          if (updated && updated.result?.status !== modalContext.order?.result?.status) {
            showOfflineReceipt(updated);
          }
        }
      }
    }
  }
  offlineSyncPromise = run().finally(() => { offlineSyncPromise = null; });
  return offlineSyncPromise;
}

window.addEventListener('offline', markPosOffline);
window.addEventListener('online', () => syncOfflineOrders().catch(() => {}));
setInterval(() => {
  if (posConnectionLost && navigator.onLine && store.user?.id) syncOfflineOrders().catch(() => {});
}, 10000);
