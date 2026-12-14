/* Form submit dispatcher (M1–M5 + Phase 2) with unified .btn-loading feedback. */
'use strict';

function setSubmitLoading(btn, isLoading, pendingText = 'Đang ghi nhận giao dịch. Vui lòng chờ.') {
  if (!btn) return;
  if (isLoading) {
    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('btn-loading');
    btn.setAttribute('aria-busy', 'true');
    btn.textContent = pendingText;
  } else {
    btn.disabled = false;
    btn.classList.remove('btn-loading');
    btn.removeAttribute('aria-busy');
    if (btn.dataset.origHtml) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
  }
}

document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!form.id) return;
  event.preventDefault();
  if (form.dataset.submitting === '1') return;
  form.dataset.submitting = '1';
  const v = dataForm(form);
  const submitBtn = form.querySelector('button[type="submit"]');
  try {
    switch (form.id) {
      case 'branch-select-form':
        await selectBranchScope(v.branchId, v.registerId);
        break;
      case 'branch-admin-form': {
        setSubmitLoading(submitBtn, true);
        try {
          if (modalContext.mode === 'branch') await api.createBranch({ code: v.code, name: v.name, address: v.address });
          else if (modalContext.mode === 'register') await api.createRegister(v.branchId, { code: v.code, name: v.name });
          else await api.assignStaffBranch(v.userId, { branchId: v.branchId, isHq: form.elements.namedItem('isHq').checked });
          activeBranchContext = (await api.branchContext()).item;
          closeModal();
          notify('Đã lưu cấu hình chi nhánh.');
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'stock-transfer-create-form':
      case 'stock-transfer-receive-form': {
        setSubmitLoading(submitBtn, true);
        try {
          if (form.id === 'stock-transfer-create-form') {
            const items = $$('[data-transfer-line]', form).map((line) => ({
              productId: line.querySelector('[name="productId"]').value,
              quantity: Number(line.querySelector('[name="quantity"]').value),
            }));
            await api.createStockTransfer({ destinationBranchId: v.destinationBranchId, note: v.note, items });
            closeModal();
          } else {
            const id = modalContext.id;
            const items = $$('[data-transfer-receive-line]', form).map((line) => ({
              productId: line.dataset.transferReceiveLine,
              quantity: Number(line.querySelector('[name="received"]').value),
              surplusExpiryDate: line.querySelector('[name="surplusExpiryDate"]').value,
            }));
            await api.receiveStockTransfer(id, { varianceReason: v.varianceReason, items });
            await stockTransferDetail(id);
            loadProductsData(true);
          }
          loadStockTransfers();
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'login-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.login(v.username.trim(), v.password);
          setAuthToken(res.token);
          clearBranchSelection();
          activeBranchContext = res.branchContext;
          resetApiCaches();
          productsTab = 'products';
          inventoryTab = 'stock';
          promotionsTab = 'promotions';
          purchasesTab = 'pos';
          store.setAuthenticatedUser(res.user);
          if (typeof restoreHeldOrdersFromStorage === 'function') restoreHeldOrdersFromStorage();
          try {
            const cfg = await api.getStoreConfig();
            syncStoreSettingsFromServer(cfg.storeConfig);
          } catch {}
          const requested = getRouteFromHash();
          const defaultPage = requested && store.can(requested) ? requested : getDefaultPageForUser(res.user);
          forbiddenAttempt = '';
          page = defaultPage;
          window.location.hash = `#/${defaultPage}`;
          shell();
          if (res.user.mustChangePassword && typeof changePasswordModal === 'function') {
            changePasswordModal(true);
            notify('Vui lòng đổi mật khẩu mặc định để kích hoạt phiên làm việc.', true);
          } else {
            notify(`Chào ${res.user.fullName}, đăng nhập thành công (${res.user.roleShortName}).`);
          }
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'change-password-form': {
        if (v.newPassword !== v.confirmPassword) {
          throw new Error('Xác nhận mật khẩu mới không khớp.');
        }
        setSubmitLoading(submitBtn, true);
        try {
          const wasForced = Boolean(modalContext?.forced);
          const res = await api.changePassword({
            currentPassword: v.currentPassword,
            newPassword: v.newPassword,
            confirmPassword: v.confirmPassword,
          });
          if (res?.token) setAuthToken(res.token);
          if (res?.user) store.setAuthenticatedUser(res.user);
          else if (store.user) store.user.mustChangePassword = false;
          modalContext.forced = false;
          closeModal();
          if (wasForced) {
            navigate(page);
          }
          notify('Đổi mật khẩu thành công. Phiên cũ đã được thu hồi và Nhật ký kiểm toán đã ghi nhận.');
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'profile-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.updateProfile({
            fullName: (v.fullName || '').trim(),
            phone: (v.phone || '').trim(),
            email: (v.email || '').trim(),
          });
          store.setAuthenticatedUser(res.user);
          closeModal();
          shell();
          notify('Đã cập nhật hồ sơ cá nhân và ghi Nhật ký kiểm toán.');
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'staff-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const payload = {
            fullName: (v.fullName || '').trim(),
            username: (v.username || '').trim(),
            phone: (v.phone || '').trim(),
            email: (v.email || '').trim(),
            role: v.role,
            status: v.status,
          };
          if (v.password) payload.password = v.password;
          if (modalContext.id) {
            await api.updateStaff(modalContext.id, payload);
            notify('Đã cập nhật thông tin nhân viên và ghi Audit Log.');
          } else {
            await api.createStaff(payload);
            notify('Đã tạo tài khoản nhân viên mới (mật khẩu đã băm bảo mật).');
          }
          closeModal();
          await loadStaffData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'tham-so-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const updates = Object.entries(v).map(([maThamSo, giaTri]) => ({
            maThamSo,
            giaTri,
          }));
          const res = await api.updateThamSo(updates);
          apiState.thamSo = res.items || [];
          apiState.thamSoLoaded = true;
          apiState.productsLoaded = false;
          apiState.nearExpiryLoaded = false;
          apiState.dashboardLoaded = false;
          syncStoreSettingsFromServer(res.storeConfig);
          render();
          notify('Đã lưu bảng THAM_SO vào CSDL và ghi Nhật ký kiểm toán.');
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'product-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const payload = {
            name: (v.name || '').trim(),
            sku: (v.sku || '').trim().toUpperCase(),
            barcode: (v.barcode || '').trim(),
            brand: (v.brand || '').trim(),
            packSize: (v.packSize || '').trim(),
            categoryCode: v.categoryCode,
            unitCode: v.unitCode,
            supplierId: v.supplierId,
            salePrice: Number(v.salePrice),
            ...(v.taxRate ? { taxRate: v.taxRate } : {}),
            costPrice: Number(v.costPrice),
            minStock: Number(v.minStock),
            imageUrl: v.imageUrl,
            productUnits: $$('[data-pack-row]', form).map((row) => Object.fromEntries($$('[data-pack-field]', row)
              .map((input) => [input.dataset.packField, input.type === 'checkbox' ? input.checked : input.value]))),
          };
          if (modalContext.id) {
            if (v.status) payload.status = v.status;
            await api.updateProduct(modalContext.id, payload);
            notify('Đã cập nhật thông tin sản phẩm vào CSDL.');
          } else {
            payload.stockQty = Number(v.stockQty || 0);
            await api.createProduct(payload);
            notify('Đã thêm sản phẩm mới và ghi Thẻ kho khởi tạo (nếu tồn > 0).');
          }
          closeModal();
          await Promise.all([loadProductsData(true), loadCatalogMeta(true)]);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'stock-adjust-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.adjustProductStock(modalContext.id, {
            newStock: Number(v.newStock),
            unitCode: v.unitCode,
            docId: (v.docId || '').trim(),
            note: (v.note || '').trim(),
          });
          closeModal();
          notify(
            `Đã điều chỉnh tồn ${res.item.sku}: ${res.movement.stockBefore} → ${res.movement.stockAfter} và ghi Thẻ kho (${res.movement.docId}).`,
          );
          apiState.dashboardLoaded = false;
          apiState.inventoryReportLoaded = false;
          apiState.nearExpiryLoaded = false;
          await Promise.all([loadProductsData(true), loadStockMovementsData(true)]);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'category-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const payload = {
            code: (v.code || '').trim().toUpperCase(),
            name: (v.name || '').trim(),
            description: (v.description || '').trim(),
          };
          if (modalContext.code) {
            await api.updateCategory(modalContext.code, payload);
            notify('Đã cập nhật danh mục hàng hóa.');
          } else {
            await api.createCategory(payload);
            notify('Đã thêm danh mục hàng hóa mới.');
          }
          closeModal();
          await loadCatalogMeta(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'unit-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const payload = {
            code: (v.code || '').trim().toUpperCase(),
            name: (v.name || '').trim(),
          };
          if (modalContext.code) {
            await api.updateUnit(modalContext.code, payload);
            notify('Đã cập nhật đơn vị tính.');
          } else {
            await api.createUnit(payload);
            notify('Đã thêm đơn vị tính mới.');
          }
          closeModal();
          await loadCatalogMeta(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'supplier-b2b-terms-form': {
        setSubmitLoading(submitBtn, true);
        try {
          await api.updateSupplierB2bTerms(modalContext.id, { partnerId: v.partnerId.trim(), endpointUrl: v.endpointUrl.trim(),
            enabled: v.enabled === 'yes', leadTimeDays: Number(v.leadTimeDays), minShelfLifePct: Number(v.minShelfLifePct),
            priceTolerancePct: Number(v.priceTolerancePct), qtyTolerancePct: Number(v.qtyTolerancePct) });
          closeModal();
          notify('Đã lưu kết nối nhà cung cấp.');
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'supplier-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const payload = {
            name: (v.name || '').trim(),
            phone: (v.phone || '').trim(),
            categoryGroup: (v.categoryGroup || '').trim(),
            areas: (v.areas || '').trim(),
            paymentTermsDays:
              v.paymentTermsDays !== undefined && String(v.paymentTermsDays).trim() !== ''
                ? Number(v.paymentTermsDays)
                : 30,
          };
          if (modalContext.id) {
            if (v.status) payload.status = v.status;
            await api.updateSupplier(modalContext.id, payload);
            notify('Đã cập nhật nhà cung cấp vào CSDL.');
          } else {
            await api.createSupplier(payload);
            notify('Đã thêm nhà cung cấp mới.');
          }
          closeModal();
          await loadSuppliersData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'checkout-form': {
        if (!posCart.items.length) {
          throw new Error('Giỏ hàng trống, không thể thanh toán.');
        }
        setSubmitLoading(submitBtn, true);
        try {
          const paymentMethod = String(v.paymentMethod || v.payment || 'CASH').toUpperCase();
          const cashVal = v.cashReceived !== undefined ? v.cashReceived : v.received;
          const mode = posCart.discountMode || 'NONE';
          const payload = {
            customerId: posCart.customerId || null,
            promotionCode: mode === 'PROMO' ? posCart.appliedPromotion?.code || '' : '',
            voucherCode: mode === 'VOUCHER' ? posCart.appliedVoucher?.code || '' : '',
            redeemPoints: Math.max(0, Math.floor(Number(posCart.redeemPoints || 0))),
            paymentMethod,
            ...(paymentMethod === 'SPLIT' ? { payments: checkoutSplitPayments(form) } : {}),
            cashReceived: paymentMethod === 'CASH' ? Number(cashVal || 0) : 0,
            paymentRef: (v.paymentRef || '').trim(),
            overrideToken: activeDiscountOverride() || undefined,
            note: (posCart.note || '').trim(),
            items: posCart.items.map((i) => ({
              productId: i.productId,
              qty: Number(i.qty),
              unitCode: i.unitCode,
              lineDiscount: Math.max(0, Math.round(Number(i.lineDiscount || 0))),
            })),
          };
          const attemptFingerprint = JSON.stringify({
            customerId: payload.customerId,
            promotionCode: payload.promotionCode,
            voucherCode: payload.voucherCode,
            redeemPoints: payload.redeemPoints,
            paymentMethod: payload.paymentMethod,
            paymentRef: payload.paymentRef,
            cashReceived: payload.cashReceived,
            payments: payload.payments,
            items: payload.items,
          });
          if (!posCart.checkoutAttempt || posCart.checkoutAttempt.fingerprint !== attemptFingerprint) {
            posCart.checkoutAttempt = {
              fingerprint: attemptFingerprint,
              key: genIdempotencyKey('pos'),
            };
          }
          let res;
          const attemptKey = posCart.checkoutAttempt.key;
          try {
            if (posIsOffline()) {
              await queueOfflineCheckout(payload, attemptKey);
              break;
            }
            res = await api.checkoutPos(payload, attemptKey);
          } catch (error) {
            if (!error.offline) throw error;
            await queueOfflineCheckout(payload, attemptKey);
            break;
          }
          const createdOrder = res.item;
          resetPosCart();
          apiState.dashboardLoaded = false;
          apiState.salesReportLoaded = false;
          apiState.inventoryReportLoaded = false;
          apiState.nearExpiryLoaded = false;
          apiState.stockMovementsLoaded = false;
          apiState.customersLoaded = false;
          closeModal();
          notify(`Thanh toán thành công hóa đơn ${createdOrder.id} · ${money(createdOrder.totalAmount)}`);
          await Promise.all([
            loadPosData(true),
            store.hasPermission('CUSTOMER_MANAGE') ? loadCustomersData(true) : Promise.resolve(),
            store.hasPermission('ORDER_VIEW') ? loadOrdersData(true) : Promise.resolve(),
          ]);
          await orderDetail(createdOrder.id);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'pos-exceptions-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const { items } = await api.listPosExceptions({ type: v.type, actorId: v.actorId.trim(), from: v.from, to: v.to });
          const list = form.querySelector('#pos-exceptions-list');
          list.innerHTML = renderPosExceptions(items);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'offline-reconcile-form': {
        const key = modalContext.key;
        setSubmitLoading(submitBtn, true);
        try {
          const result = await syncOfflineOrders({ key, approval: {
            reason: v.reason, supervisorUsername: v.supervisorUsername, pin: v.pin,
          } });
          if (!result) throw new Error('Phiên POS đã thay đổi. Vui lòng mở lại hàng chờ.');
          if (modalContext?.type === 'offline-reconcile' && modalContext.key === key) await offlineOrdersModal();
          notify('Đã đồng bộ phiếu thu tiền mặt.');
          syncOfflineOrders().then(async () => {
            await loadPosData(true);
            if (page === 'pos') render();
          }).catch((error) => notify(error.message, true));
        } finally {
          form.elements.namedItem('pin').value = '';
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'supervisor-pin-form':
      case 'supervisor-override-form':
      case 'shift-cash-movement-form': {
        setSubmitLoading(submitBtn, true);
        try {
          if (form.id === 'supervisor-pin-form') {
            await api.setSupervisorPin({ pin: v.pin, currentPassword: v.currentPassword });
            closeModal();
            notify('Đã lưu PIN quản lý.');
          } else if (form.id === 'supervisor-override-form') {
            posCart.supervisorOverride = await api.supervisorOverride({
              action: 'LINE_DISCOUNT', supervisorUsername: v.supervisorUsername, pin: v.pin,
            });
            closeModal();
            checkoutModal('CASH');
          } else {
            const shiftId = modalContext.id;
            const approval = v.type === 'PAID_IN' ? null : await api.supervisorOverride({
              action: v.type, supervisorUsername: v.supervisorUsername, pin: v.pin,
            });
            await api.shiftCashMovement(shiftId, { type: v.type, amount: Number(v.amount), reason: v.reason,
              overrideToken: approval?.token });
            apiState.currentShift = (await api.getCurrentShift()).shift;
            closeModal();
            render();
            notify('Đã ghi giao dịch két tiền.');
          }
        } finally {
          if (form.elements.namedItem('pin')) form.elements.namedItem('pin').value = '';
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'shift-open-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.openShift({
            openingCash: Number(v.openingCash || 0),
            note: (v.note || '').trim(),
          });
          apiState.currentShift = res.item || res.shift || null;
          apiState.currentShiftLoaded = true;
          closeModal();
          render();
          notify(`Đã mở ca bán hàng ${apiState.currentShift?.id || ''} thành công.`);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'shift-close-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.closeShift(modalContext.id, {
            actualCash: Number(v.actualCash || 0),
            note: (v.note || '').trim(),
          });
          const closed = res.item || res.shift;
          apiState.currentShift = null;
          apiState.currentShiftLoaded = true;
          closeModal();
          render();
          notify(
            `Đã chốt ca ${closed?.id || modalContext.id} · Chênh lệch: ${money(closed?.variance || 0)}.`,
          );
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'promotion-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const checkedProdIds = $$('input[name="promoProductId"]:checked', form).map((el) => el.value);
          const payload = {
            code: (v.code || '').trim().toUpperCase(),
            name: (v.name || '').trim(),
            scope: v.scope || 'INVOICE',
            categoryCode: (v.categoryCode || '').trim(),
            nearExpiryDays: Number(v.nearExpiryDays || 14),
            productIds: checkedProdIds.length ? checkedProdIds : modalContext.selectedProductIds || [],
            discountType: v.discountType,
            discountValue: Number(v.discountValue),
            maxDiscount: Number(v.maxDiscount || 0),
            minOrderAmount: Number(v.minOrderAmount || 0),
            startDate: v.startDate,
            endDate: v.endDate,
            usageLimit: Number(v.usageLimit),
            status: v.status,
          };
          if (modalContext.id) {
            await api.updatePromotion(modalContext.id, payload);
            notify(`Đã cập nhật chương trình khuyến mãi ${payload.code}.`);
          } else {
            await api.createPromotion(payload);
            notify(`Đã tạo chương trình khuyến mãi ${payload.code}.`);
          }
          closeModal();
          await loadPromotionsData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'voucher-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const payload = {
            code: (v.code || '').trim().toUpperCase(),
            name: (v.name || '').trim(),
            discountType: v.discountType,
            discountValue: Number(v.discountValue),
            maxDiscount: Number(v.maxDiscount || 0),
            minOrderAmount: Number(v.minOrderAmount || 0),
            startDate: v.startDate,
            endDate: v.endDate,
            usageLimit: Number(v.usageLimit),
            perCustomerLimit: Number(v.perCustomerLimit || 1),
            status: v.status,
          };
          if (modalContext.id) {
            await api.updateVoucher(modalContext.id, payload);
            notify(`Đã cập nhật Voucher ${payload.code}.`);
          } else {
            await api.createVoucher(payload);
            notify(`Đã tạo Voucher ${payload.code}.`);
          }
          closeModal();
          await loadVouchersData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'voucher-bulk-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.bulkGenerateVouchers({
            prefix: (v.prefix || '').trim().toUpperCase(),
            quantity: Number(v.quantity),
            name: (v.name || '').trim(),
            discountType: v.discountType,
            discountValue: Number(v.discountValue),
            maxDiscount: Number(v.maxDiscount || 0),
            minOrderAmount: Number(v.minOrderAmount || 0),
            startDate: v.startDate,
            endDate: v.endDate,
            usageLimit: Number(v.usageLimit || 1),
            perCustomerLimit: Number(v.perCustomerLimit || 1),
          });
          closeModal();
          notify(`Đã phát hành hàng loạt ${res.count || (res.items || []).length} mã Voucher thành công.`);
          await loadVouchersData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'customer-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const payload = {
            name: (v.name || '').trim(),
            phone: (v.phone || '').trim(),
            email: (v.email || '').trim(),
          };
          if (modalContext.id) {
            if (v.status) payload.status = v.status;
            await api.updateCustomer(modalContext.id, payload);
            notify('Đã cập nhật hồ sơ khách hàng.');
          } else {
            const res = await api.createCustomer(payload);
            notify(`Đã thêm khách hàng ${res.item.name} (${res.item.id}).`);
            if (page === 'pos' && res.item) {
              posCart.customerId = res.item.id;
              customerSearchState.customerId = res.item.id;
              customerSearchState.query = '';
            }
          }
          closeModal();
          await loadCustomersData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'customer-points-adjust-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const deltaPoints = Number(v.deltaPoints);
          if (!Number.isSafeInteger(deltaPoints) || deltaPoints === 0) {
            throw new Error('Số điểm điều chỉnh phải là số nguyên khác 0.');
          }
          const reason = (v.reason || '').trim();
          if (reason.length < 5) {
            throw new Error('Vui lòng nhập lý do điều chỉnh điểm (tối thiểu 5 ký tự).');
          }
          const res = await api.adjustCustomerPoints(modalContext.id, { deltaPoints, reason });
          notify(
            `Đã điều chỉnh ${deltaPoints > 0 ? `+${deltaPoints}` : deltaPoints} điểm cho khách hàng "${res.customer?.name || modalContext.id}" (Số dư mới: ${number(res.customer?.loyaltyPoints || 0)} điểm).`,
          );
          await loadCustomersData(true);
          await customerPointsModal(modalContext.id);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'purchase-api-form': {
        if (!purchaseLines.length) {
          throw new Error('Vui lòng thêm tối thiểu 1 mặt hàng vào phiếu nhập trước khi lưu (BR-02).');
        }
        setSubmitLoading(submitBtn, true);
        try {
          const payload = {
            supplierId: v.supplierId,
            note: (v.note || '').trim(),
            items: purchaseLines.map((l) => ({
              productId: l.productId,
              qty: Number(l.qty),
              unitCost: Number(l.unitCost),
              batchCode: String(l.batchCode || '').trim(),
              mfgDate: String(l.mfgDate || '').trim(),
              expiryDate: String(l.expiryDate || '').trim(),
            })),
          };
          if (modalContext.id) {
            const res = await api.updatePurchase(modalContext.id, payload);
            notify(`Đã cập nhật phiếu nhập nháp ${res.item.id}.`);
          } else {
            const res = await api.createPurchase(payload);
            notify(`Đã tạo phiếu nhập nháp ${res.item.id} (có thể Gửi NCC hoặc Duyệt nhập kho).`);
          }
          closeModal();
          await loadPurchasesData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'portal-respond-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const items = $$('[data-nego-qty]', form).map((el) => {
            const pid = el.dataset.negoQty;
            const costEl = form.querySelector(`[data-nego-cost="${pid}"]`);
            return {
              productId: pid,
              qty: Number(el.value),
              unitCost: Number(costEl?.value || 0),
            };
          });
          await api.respondPurchase(modalContext.id, {
            action: v.action,
            expectedDeliveryDate: (v.expectedDeliveryDate || '').trim(),
            note: (v.note || '').trim(),
            items,
          });
          closeModal();
          notify(`Đã gửi phản hồi (${v.action}) cho đơn đặt hàng ${modalContext.id}.`);
          await loadSupplierPortalData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'purchase-counter-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const items = $$('[data-nego-qty]', form).map((el) => {
            const pid = el.dataset.negoQty;
            const costEl = form.querySelector(`[data-nego-cost="${pid}"]`);
            return {
              productId: pid,
              qty: Number(el.value),
              unitCost: Number(costEl?.value || 0),
            };
          });
          await api.counterPurchase(modalContext.id, {
            expectedDeliveryDate: (v.expectedDeliveryDate || '').trim(),
            note: (v.note || '').trim(),
            items,
          });
          closeModal();
          notify(`Đã gửi đề xuất thương lượng lại cho PO ${modalContext.id}.`);
          await loadPurchasesData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'b2b-grn-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const items = $$('[data-asn-line]', form).map((row) => ({
            asnLineNo: Number(row.dataset.asnLine),
            receivedQty: Number(row.querySelector('[data-qc-accepted]').value),
            rejectedQty: Number(row.querySelector('[data-qc-rejected]').value),
            qcNote: row.querySelector('[data-qc-reason]').value,
            qcOverride: row.querySelector('[data-qc-override]').value,
          }));
          const res = await api.createGrn({ purchaseId: v.purchaseId, asnNo: v.asnNo, items });
          closeModal();
          purchasesTab = 'grns';
          notify(`Đã lập GRN ${res.item.id} cho ASN ${v.asnNo}.`);
          await Promise.all([loadGrnsData(true), loadPurchasesData(true)]);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'grn-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const items = $$('[data-grn-qty]', form)
            .map((el) => {
              const pid = el.dataset.grnQty;
              return {
                productId: pid,
                receivedQty: Number(el.value || 0),
                unitCode: form.querySelector(`[data-grn-unit="${pid}"]`)?.value,
                unitCost: Number(form.querySelector(`[data-grn-cost="${pid}"]`)?.value || 0),
                expiryDate: String(form.querySelector(`[data-grn-exp="${pid}"]`)?.value || '').trim(),
                batchCode: String(form.querySelector(`[data-grn-batch="${pid}"]`)?.value || '').trim(),
              };
            })
            .filter((i) => i.receivedQty > 0);
          if (!items.length) throw new Error('Vui lòng nhập số lượng nhận (> 0) cho ít nhất 1 mặt hàng.');
          const res = await api.createGrn({
            purchaseId: v.purchaseId,
            note: (v.note || '').trim(),
            items,
          });
          closeModal();
          purchasesTab = 'grns';
          notify(`Đã lập phiếu nhận hàng ${res.item.id} (Chờ Quản lý duyệt nhập kho).`);
          await Promise.all([loadGrnsData(true), loadPurchasesData(true)]);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'payable-pay-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.recordSupplierPayment(modalContext.id, {
            amount: Number(v.amount),
            paymentMethod: v.paymentMethod,
            paymentRef: (v.paymentRef || '').trim(),
            note: (v.note || '').trim(),
          });
          closeModal();
          apiState.dashboardLoaded = false;
          notify(`Đã ghi nhận chi ${money(Number(v.amount))} · Dư nợ còn ${money(res.item.balanceAmount)}.`);
          await loadPayablesData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'supret-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.createSupplierReturn({
            supplierId: v.supplierId,
            purchaseId: (v.purchaseId || '').trim() || null,
            reason: (v.reason || '').trim(),
            items: [{ batchId: v.batchId, qty: Number(v.qty) }],
          });
          closeModal();
          purchasesTab = 'supplier-returns';
          notify(`Đã lập phiếu trả hàng NCC ${res.item.id} (Chờ Quản lý duyệt).`);
          await loadSupplierReturnsData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'writeoff-api-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.createWriteOff({
            reason: (v.reason || '').trim(),
            items: [{ batchId: v.batchId, qty: Number(v.qty) }],
          });
          closeModal();
          inventoryTab = 'near-expiry';
          notify(`Đã lập phiếu xuất hủy hàng ${res.item.id} (Chờ Quản lý duyệt).`);
          await loadNearExpiryData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'audit-blind-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const productIds = $$('input[name="blindProductId"]:checked', form).map((el) => el.value);
          if (v.scopeType === 'TUY_CHON' && !productIds.length) {
            throw new Error('Vui lòng chọn ít nhất 1 sản phẩm cho phiếu kiểm kê mù.');
          }
          const res = await api.createStockAudit({
            mode: 'BLIND',
            scopeType: v.scopeType,
            scopeValue: v.scopeValue || '',
            note: (v.note || '').trim(),
            productIds: v.scopeType === 'TUY_CHON' ? productIds : undefined,
          });
          closeModal();
          inventoryTab = 'audits';
          notify(`Đã tạo phiếu kiểm kê mù ${res.item.id} (trạng thái Đang đếm mù).`);
          await loadStockAuditsData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'audit-count-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const items = $$('[data-count-qty]', form).map((el) => ({
            productId: el.dataset.countQty,
            actualQty: Number(el.value),
            unitCode: form.querySelector(`[data-audit-unit="${el.dataset.countQty}"]`)?.value,
          }));
          const res = await api.submitBlindCount(modalContext.id, {
            note: (v.note || '').trim(),
            items,
          });
          closeModal();
          notify(`Đã nộp đếm vòng 1 cho ${res.item.id} → ${statusLabels[res.item.status]?.[0] || res.item.status}.`);
          await loadStockAuditsData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'audit-recount-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const items = $$('[data-recount-qty]', form).map((el) => {
            const pid = el.dataset.recountQty;
            return {
              productId: pid,
              actualQty: Number(el.value),
              unitCode: form.querySelector(`[data-audit-unit="${pid}"]`)?.value,
              reasonCode: String(form.querySelector(`[data-recount-reason-code="${pid}"]`)?.value || '').trim(),
              reason: String(form.querySelector(`[data-recount-reason="${pid}"]`)?.value || '').trim(),
            };
          });
          const res = await api.submitRecount(modalContext.id, {
            note: (v.note || '').trim(),
            items,
          });
          closeModal();
          notify(`Đã nộp đếm lại vòng 2 cho ${res.item.id} → Chờ phê duyệt.`);
          await loadStockAuditsData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'audit-api-form': {
        if (!auditLines.length) {
          throw new Error('Vui lòng thêm tối thiểu 1 sản phẩm cần kiểm đếm vào phiếu kiểm kê.');
        }
        for (const line of auditLines) {
          const diff = Number(line.actualQty) - Number(line.systemQty);
          if (diff !== 0 && !line.reasonCode && String(line.reason || '').trim().length < 3) {
            throw new Error(
              `Sản phẩm ${line.sku} có chênh lệch ${diff > 0 ? `+${diff}` : diff}: bắt buộc chọn Mã lý do chuẩn hoặc nhập lý do tối thiểu 3 ký tự (BR-06).`,
            );
          }
        }
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.createStockAudit({
            note: (v.note || '').trim(),
            items: auditLines.map((l) => ({
              productId: l.productId,
              actualQty: Number(l.actualQty),
              reasonCode: l.reasonCode || '',
              reason: String(l.reason || '').trim(),
            })),
          });
          closeModal();
          inventoryTab = 'audits';
          notify(`Đã lập phiếu kiểm kê ${res.item.id} (trạng thái Chờ duyệt).`);
          await loadStockAuditsData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'return-form': {
        if (
          !modalContext.orderId ||
          (v.orderId || '').trim().toUpperCase() !== modalContext.orderId.toUpperCase()
        ) {
          throw new Error('Vui lòng bấm "Tra cứu hóa đơn" trước khi gửi phiếu trả hàng.');
        }
        const reason = (v.reason || '').trim();
        if (reason.length < 3) throw new Error('Vui lòng nhập lý do trả hàng (tối thiểu 3 ký tự).');
        const selections = $$('[data-return-id]', $('#modal'))
          .map((input) => ({ productId: input.dataset.returnId, qty: Number(input.value) }))
          .filter((i) => i.qty > 0);
        if (!selections.length) {
          throw new Error('Vui lòng nhập số lượng trả (> 0) cho ít nhất 1 sản phẩm.');
        }
        const restock = v.restock !== 'damaged_or_expired';
        setSubmitLoading(submitBtn, true);
        try {
          const res = await api.createReturn({
            orderId: modalContext.orderId,
            reason,
            restock,
            items: selections,
          });
          closeModal();
          notify(`Đã lập phiếu trả hàng ${res.item.id} (Chờ Quản lý duyệt hoàn tiền).`);
          await Promise.all([
            loadReturnsData(true),
            store.hasPermission('ORDER_VIEW') ? loadOrdersData(true) : Promise.resolve(),
          ]);
          await returnDetail(res.item.id);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'restock-po-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const picked = $$('input[name="restockPick"]:checked', form).map((cb) => {
            const qtyInput = form.querySelector(`[data-restock-qty="${cb.value}"]`);
            const expInput = form.querySelector(`[data-restock-expiry="${cb.value}"]`);
            const expiryDate = expInput ? String(expInput.value || '').trim() : '';
            return {
              productId: cb.value,
              qty: Math.max(1, Math.floor(Number(qtyInput?.value || 0))),
              ...(expiryDate ? { expiryDate } : {}),
            };
          });
          if (!picked.length) throw new Error('Vui lòng chọn ít nhất 1 mặt hàng cần nhập.');
          const res = await api.createPurchaseFromRestock({ supplierId: v.supplierId, items: picked });
          closeModal();
          notify(`Đã tạo PO nháp ${res.item.id} từ gợi ý nhập hàng (cần Quản lý duyệt/gửi).`);
          await loadPurchasesData(true);
          await purchaseDetail(res.item.id);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'b2b-replay-form': {
        setSubmitLoading(submitBtn, true);
        try {
          const reason = (v.reason || '').trim();
          if (!reason) throw new Error('Vui lòng nhập lý do gửi lại.');
          await api.replayB2bEvent(modalContext.eventId, reason);
          closeModal();
          notify('Đã đưa sự kiện vào hàng đợi gửi lại (PENDING) và ghi Nhật ký kiểm toán.');
          if (page === 'purchases' && purchasesTab === 'b2b-console') await loadB2bConsoleData(true);
        } finally {
          setSubmitLoading(submitBtn, false);
        }
        break;
      }
      case 'scan-form': {
        if (typeof submitActiveScannerForm === 'function') {
          submitActiveScannerForm(v.code);
        }
        break;
      }
    }
  } catch (error) {
    const target = $('#form-error', form) || $('#login-error', form);
    if (target) target.textContent = error.message;
    if (typeof announceLive === 'function') announceLive(error.message, true);
    if (!target) notify(error.message, true);
  } finally {
    delete form.dataset.submitting;
  }
});
