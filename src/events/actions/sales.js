/* M4 + Phase 2: Click Actions cho Bán hàng POS, Ca bán hàng, Voucher XOR KM, Đơn tạm & Khuyến mãi. */
'use strict';

function handleSalesAction(a) {
  switch (a.action) {
    case 'customer-select':
      selectPhoneCustomer(a.id);
      if (typeof schedulePosDiscountRevalidation === 'function') schedulePosDiscountRevalidation();
      break;

    case 'customer-clear':
      clearPhoneCustomer();
      if (typeof schedulePosDiscountRevalidation === 'function') schedulePosDiscountRevalidation();
      break;

    case 'category':
      activeCategory = a.category;
      render();
      break;

    case 'pos-flag':
      filters.posFlag = a.flag || 'all';
      render();
      break;

    case 'pos-card-qty-step': {
      const input = document.querySelector(`input[data-input="pos-card-qty"][data-id="${a.id}"]`);
      if (input) {
        const val = (Number(input.value) || 1) + Number(a.step || 1);
        const max = Number(input.max) || 999;
        const clamped = Math.max(1, Math.min(max, val));
        input.value = clamped;
        const wrap = input.closest('.pos-card-stepper');
        if (wrap) {
          const minusBtn = wrap.querySelector('[data-step="-1"]');
          const plusBtn = wrap.querySelector('[data-step="1"]');
          if (minusBtn) minusBtn.disabled = clamped <= 1;
          if (plusBtn) plusBtn.disabled = clamped >= max;
        }
      }
      break;
    }

    case 'pos-card-quick-qty': {
      const input = document.querySelector(`input[data-input="pos-card-qty"][data-id="${a.id}"]`);
      if (input) {
        const val = Number(a.qty) || 1;
        const max = Number(input.max) || 999;
        const clamped = Math.max(1, Math.min(max, val));
        input.value = clamped;
      }
      break;
    }

    case 'add-to-cart':
    case 'add-cart': {
      const input = document.querySelector(`input[data-input="pos-card-qty"][data-id="${a.id}"]`);
      const qty = input ? Math.max(1, Number(input.value) || 1) : 1;
      addCart(a.id, qty);
      break;
    }

    case 'cart-qty':
      addCart(a.id, Number(a.delta));
      break;

    case 'cart-minus':
      addCart(a.id, -1);
      break;

    case 'remove-cart':
    case 'cart-remove':
      logPosCartException({ type: 'LINE_VOID', productId: a.id }).then(() => {
        posCart.items = posCart.items.filter((i) => i.productId !== a.id);
        if (!posCart.items.length) {
          posCart.appliedPromotion = null;
          posCart.promoPreview = null;
          posCart.promoError = '';
          posCart.appliedVoucher = null;
          posCart.voucherError = '';
          posCart.redeemPoints = 0;
        }
        render();
        schedulePosDiscountRevalidation();
      }).catch((err) => notify(err.message, true));
      break;

    case 'clear-cart':
      confirmation(
        'Xóa toàn bộ giỏ hàng?',
        `Giỏ hàng hiện tại (${posCart.items.length} dòng hàng) sẽ được làm trống.`,
        () => {
          logPosCartException({ type: 'CART_CLEAR' }).then(() => {
            resetPosCart();
            render();
            notify('Đã làm trống giỏ hàng POS.');
          }).catch((err) => notify(err.message, true));
        },
      );
      break;

    case 'pos-discount-mode':
      setPosDiscountMode(a.mode || 'NONE');
      break;

    case 'pos-redeem-max': {
      const t = computePosCartPricing();
      posCart.redeemPoints = t.maxRedeemablePoints;
      posCart.checkoutAttempt = null;
      render();
      break;
    }

    case 'pos-redeem-clear':
      posCart.redeemPoints = 0;
      posCart.checkoutAttempt = null;
      render();
      break;

    case 'apply-promo-code': {
      const code = $('#pos-promo-code')?.value || posCart.promotionCode || '';
      applyPosPromoCode(code).catch((err) => notify(err.message, true));
      break;
    }

    case 'apply-promo-pick':
      applyPosPromoCode(a.code || '').catch((err) => notify(err.message, true));
      break;

    case 'remove-promo':
      posCart.promotionCode = '';
      posCart.appliedPromotion = null;
      posCart.promoError = '';
      render();
      notify('Đã gỡ mã khuyến mãi khỏi hóa đơn.');
      break;

    case 'apply-voucher-code': {
      const code = $('#pos-voucher-code')?.value || posCart.voucherCode || '';
      applyPosVoucherCode(code).catch((err) => notify(err.message, true));
      break;
    }

    case 'apply-voucher-pick':
      applyPosVoucherCode(a.code || '').catch((err) => notify(err.message, true));
      break;

    case 'remove-voucher':
      posCart.voucherCode = '';
      posCart.appliedVoucher = null;
      posCart.voucherError = '';
      render();
      notify('Đã gỡ mã Voucher khỏi hóa đơn.');
      break;

    case 'shift-open':
      openShiftModal();
      break;

    case 'shift-close':
      closeShiftModal();
      break;

    case 'shift-cash-movement':
      shiftCashMovementModal();
      break;

    case 'supervisor-pin':
    case 'supervisor-override':
      supervisorModal(a.action === 'supervisor-pin');
      break;

    case 'pos-exceptions':
      posExceptionsModal();
      break;

    case 'offline-orders':
      offlineOrdersModal().catch((err) => notify(err.message, true));
      break;

    case 'offline-sync':
      syncOfflineOrders().then((result) => {
        if (result?.synced) notify(`Đã đồng bộ ${result.synced} phiếu tạm.`);
      }).catch((err) => notify(err.message, true));
      break;

    case 'offline-reconcile':
      offlineReconcileModal(a.id);
      break;

    case 'offline-receipt': {
      const receipt = offlineOrders.find((row) => row.key === a.id);
      if (receipt) showOfflineReceipt(receipt);
      break;
    }

    case 'offline-receipt-print': {
      const receipt = $('#offline-provisional-receipt');
      if (receipt) {
        $('#print-area').innerHTML = receipt.innerHTML;
        window.print();
      }
      break;
    }

    case 'hold':
      holdCurrentPosOrder();
      notify('Đã lưu đơn tạm. Bạn có thể lập đơn hàng mới ngay.');
      break;

    case 'held-orders':
      heldModal();
      break;

    case 'restore-held': {
      const idx = posHeldOrders.findIndex((h) => h.id === a.id);
      if (idx === -1) throw new Error('Đơn tạm không còn tồn tại.');
      const [held] = posHeldOrders.splice(idx, 1);
      if (typeof persistHeldOrders === 'function') persistHeldOrders();
      posCart = JSON.parse(JSON.stringify(held.cart));
      // Sync live price & available stock for restored held-order items
      const warnings = [];
      posCart.items = (posCart.items || []).reduce((acc, item) => {
        const live = (apiState.products || []).find((p) => p.id === item.productId && p.status === 'DangKinhDoanh');
        if (!live || Number(live.stockQty) <= 0) {
          warnings.push(`"${item.name}" đã hết hàng/ngừng bán`);
          return acc;
        }
        const maxStock = Number(live.stockQty);
        const qty = Math.min(Number(item.qty) || 1, maxStock);
        if (qty < Number(item.qty)) warnings.push(`"${item.name}" điều chỉnh SL về ${qty} theo tồn thực tế`);
        acc.push({
          ...item,
          salePrice: Number(live.salePrice),
          maxStock,
          qty,
        });
        return acc;
      }, []);
      if (!posCart.discountMode) posCart.discountMode = posCart.appliedVoucher ? 'VOUCHER' : posCart.appliedPromotion ? 'PROMO' : 'NONE';
      posCart.redeemPoints = Number(posCart.redeemPoints || 0);
      customerSearchState.customerId = posCart.customerId || '';
      const cust = (apiState.customers || []).find((c) => c.id === posCart.customerId);
      customerSearchState.query = cust ? `${cust.name} (${cust.phone})` : '';
      closeModal();
      render();
      if (typeof schedulePosDiscountRevalidation === 'function') schedulePosDiscountRevalidation();
      notify(
        warnings.length
          ? `Đã mở lại đơn tạm ${held.id} (Lưu ý: ${warnings.join('; ')}).`
          : `Đã mở lại đơn tạm ${held.id}.`,
      );
      break;
    }

    case 'delete-held': {
      const hid = a.id;
      confirmation('Xóa đơn tạm?', `Đơn tạm <strong>${e(hid)}</strong> sẽ bị xóa khỏi danh sách.`, () => {
        posHeldOrders = posHeldOrders.filter((h) => h.id !== hid);
        if (typeof persistHeldOrders === 'function') persistHeldOrders();
        render();
        heldModal();
        notify(`Đã xóa đơn tạm ${hid}.`);
      });
      break;
    }

    case 'pos-quick-cash-checkout': {
      checkoutModal('CASH');
      const amt = Number(a.amount || 0);
      const inp = $('#cash-input');
      if (inp && amt > 0) {
        inp.value = String(amt);
        if (typeof updateCash === 'function') updateCash();
      }
      break;
    }

    case 'checkout':
      if (!posCart.items.length) throw new Error('Vui lòng chọn ít nhất 1 sản phẩm trước khi thanh toán.');
      if (computePosCartPricing().hasLineDiscountViolation && !activeDiscountOverride()) supervisorModal(false);
      else checkoutModal('CASH');
      break;

    case 'payment-method':
      checkoutModal(a.method || 'CASH');
      break;

    case 'quick-cash-amount':
    case 'quick-cash':
      if ($('#cash-input')) {
        $('#cash-input').value = a.amount;
        updateCash();
      }
      break;

    case 'numpad': {
      const input = $('#cash-input');
      if (input) {
        input.value =
          a.key === 'C'
            ? ''
            : a.key === '⌫'
              ? input.value.slice(0, -1)
              : (input.value === '0' ? '' : input.value) + a.key;
        updateCash();
      }
      break;
    }

    case 'scan':
      openBarcodeScanner({
        title: 'Quét mã vạch POS (Camera / Ảnh / USB)',
        subtitle: 'Quét liên tục qua Camera, tải ảnh mã vạch hoặc quét USB HID — mỗi lần quét cộng +1 vào giỏ POS.',
        placeholder: 'VD: 8934588012228 hoặc SP011',
        continuous: true,
        submitLabel: 'Thêm vào giỏ',
        onScan: (raw) => {
          const p = findProductByScanCode(raw, { activeOnly: true });
          if (!p) {
            return { ok: false, message: `Không tìm thấy sản phẩm đang kinh doanh với mã "${raw}".` };
          }
          addCart(p.id, 1, findPackByScanCode(p, raw)?.unitCode || '');
          return { ok: true, message: `Đã thêm ${p.name} (${p.sku}) vào giỏ POS.` };
        },
      });
      break;

    case 'search-product':
      navigate('pos');
      try {
        addCart(a.id, 1);
      } catch (err) {
        notify(err.message, true);
      }
      if ($('#global-search')) $('#global-search').value = '';
      $('#global-results')?.remove();
      break;

    // ─── PROMOTIONS & VOUCHERS MANAGEMENT (M4 + Phase 2) ───────────────
    case 'promotions-tab':
      promotionsTab = a.tab || 'promotions';
      if (promotionsTab === 'vouchers') loadVouchersData(true);
      else loadPromotionsData(true);
      render();
      break;

    case 'promo-new':
      promotionModal('');
      break;

    case 'promo-edit':
      promotionModal(a.id);
      break;

    case 'promo-load-near-expiry':
      loadNearExpiryPromoSuggestionsIntoModal();
      break;

    case 'promo-toggle-status': {
      const targetId = a.id;
      const targetCode = a.code || targetId;
      const nextStatus = a.nextStatus;
      const labelMap = {
        DangDienRa: 'Kích hoạt (Đang diễn ra)',
        TamDung: 'Tạm dừng',
        KetThuc: 'Kết thúc chương trình (không thể áp dụng mới)',
      };
      confirmation(
        `Chuyển trạng thái khuyến mãi ${e(targetCode)}?`,
        `Chương trình khuyến mãi <strong>${e(targetCode)}</strong> sẽ chuyển sang trạng thái <strong>${e(labelMap[nextStatus] || nextStatus)}</strong>. Các hóa đơn cũ đã áp dụng mã này vẫn được giữ nguyên lịch sử.`,
        async () => {
          await api.setPromotionStatus(targetId, nextStatus);
          notify(`Đã chuyển trạng thái mã ${targetCode} → ${statusLabels[nextStatus]?.[0] || nextStatus}.`);
          await loadPromotionsData(true);
        },
      );
      break;
    }

    case 'promotions-reset':
      delete filters.promotions;
      delete filters.promoStatus;
      pagination.promotions = 1;
      loadPromotionsData(true);
      render();
      break;

    case 'voucher-new':
      voucherModal('');
      break;

    case 'voucher-edit':
      voucherModal(a.id);
      break;

    case 'voucher-bulk':
      voucherBulkModal();
      break;

    case 'voucher-toggle-status': {
      const targetId = a.id;
      const targetCode = a.code || targetId;
      const nextStatus = a.nextStatus;
      confirmation(
        `Chuyển trạng thái Voucher ${e(targetCode)}?`,
        `Mã Voucher <strong>${e(targetCode)}</strong> sẽ chuyển sang trạng thái <strong>${e(statusLabels[nextStatus]?.[0] || nextStatus)}</strong>.`,
        async () => {
          await api.setVoucherStatus(targetId, nextStatus);
          notify(`Đã cập nhật trạng thái Voucher ${targetCode}.`);
          await loadVouchersData(true);
        },
      );
      break;
    }

    case 'vouchers-reset':
      delete filters.vouchers;
      delete filters.voucherStatus;
      pagination.vouchers = 1;
      loadVouchersData(true);
      render();
      break;

    default:
      return false;
  }
  return true;
}
