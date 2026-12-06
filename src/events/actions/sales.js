/* M4 + Phase 2: Click Actions cho Bán hàng POS, Ca bán hàng, Voucher XOR KM, Đơn tạm & Khuyến mãi. */
'use strict';

let __barcodeCameraStream = null;
let __barcodeScanRaf = null;
let __barcodeLastHit = { code: '', ts: 0 };

function stopBarcodeCamera() {
  if (__barcodeScanRaf) {
    cancelAnimationFrame(__barcodeScanRaf);
    __barcodeScanRaf = null;
  }
  if (__barcodeCameraStream) {
    try {
      __barcodeCameraStream.getTracks().forEach((tr) => tr.stop());
    } catch {
      // ignore
    }
    __barcodeCameraStream = null;
  }
  const stage = $('#barcode-camera-stage');
  if (stage) stage.style.display = 'none';
  const startBtn = $('[data-action="scan-camera-start"]');
  const stopBtn = $('[data-action="scan-camera-stop"]');
  if (startBtn) startBtn.style.display = '';
  if (stopBtn) stopBtn.style.display = 'none';
}

async function startBarcodeCamera() {
  const statusEl = $('#barcode-camera-status');
  const stage = $('#barcode-camera-stage');
  const video = $('#barcode-camera-video');
  const startBtn = $('[data-action="scan-camera-start"]');
  const stopBtn = $('[data-action="scan-camera-stop"]');
  if (!video || !stage) return;

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    if (statusEl) statusEl.innerHTML = '<div class="note yellow">Trình duyệt hoặc kết nối hiện tại không hỗ trợ truy cập Camera. Bạn vẫn có thể dùng máy quét mã vạch USB hoặc nhập mã thủ công ở trên.</div>';
    return;
  }

  try {
    stopBarcodeCamera();
    if (statusEl) statusEl.innerHTML = '<div class="note">Đang khởi động Camera… Vui lòng cho phép quyền truy cập camera nếu trình duyệt hỏi.</div>';
    __barcodeCameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    video.srcObject = __barcodeCameraStream;
    await video.play();
    stage.style.display = 'flex';
    if (startBtn) startBtn.style.display = 'none';
    if (stopBtn) stopBtn.style.display = '';

    if (typeof window.BarcodeDetector !== 'function') {
      if (statusEl) {
        statusEl.innerHTML =
          '<div class="note yellow">Camera đã bật nhưng trình duyệt này chưa hỗ trợ API tự động giải mã <code>BarcodeDetector</code> (hỗ trợ tốt trên Chrome/Edge/Android). Vui lòng nhập mã hoặc dùng máy quét mã vạch USB.</div>';
      }
      return;
    }

    const detector = new window.BarcodeDetector({
      formats: ['ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a', 'upc_e', 'qr_code'],
    });
    if (statusEl) statusEl.innerHTML = '<div class="note green">Camera đang quét mã vạch trực tiếp… Đưa mã vạch vào khung xanh.</div>';

    const scanLoop = async () => {
      if (!__barcodeCameraStream || !video || video.readyState < 2) {
        if (__barcodeCameraStream) __barcodeScanRaf = requestAnimationFrame(scanLoop);
        return;
      }
      try {
        const codes = await detector.detect(video);
        if (codes && codes.length > 0) {
          const raw = String(codes[0].rawValue || '').trim();
          const now = Date.now();
          if (raw && (raw !== __barcodeLastHit.code || now - __barcodeLastHit.ts > 1600)) {
            __barcodeLastHit = { code: raw, ts: now };
            const codeInput = $('#scan-form input[name="code"]');
            if (codeInput) codeInput.value = raw;
            const found = (apiState.products || []).find(
              (p) => p.status === 'DangKinhDoanh' && (p.barcode === raw || p.sku.toLowerCase() === raw.toLowerCase()),
            );
            if (found) {
              try {
                addCart(found.id, 1);
                notify(`Đã quét & thêm "${found.name}" (${raw}) vào giỏ POS.`);
                if (statusEl) statusEl.innerHTML = `<div class="note green">Đã nhận diện: <strong>${e(found.name)}</strong> (<code>${e(raw)}</code>) — Đưa mã tiếp theo vào khung hoặc bấm Đóng.</div>`;
              } catch (err) {
                notify(err.message, true);
              }
            } else {
              notify(`Không tìm thấy sản phẩm khớp mã "${raw}".`, true);
              if (statusEl) statusEl.innerHTML = `<div class="note yellow">Đã đọc mã <code>${e(raw)}</code> nhưng không khớp sản phẩm đang bán nào.</div>`;
            }
          }
        }
      } catch {
        // ignore transient frame decode errors
      }
      if (__barcodeCameraStream) {
        __barcodeScanRaf = requestAnimationFrame(scanLoop);
      }
    };
    __barcodeScanRaf = requestAnimationFrame(scanLoop);
  } catch (err) {
    stopBarcodeCamera();
    if (statusEl) {
      statusEl.innerHTML = `<div class="note red">Không thể mở Camera (${e(err?.message || 'Bị từ chối quyền hoặc không có thiết bị camera')}). Bạn vẫn có thể quét bằng máy đọc mã vạch USB hoặc gõ mã trực tiếp.</div>`;
    }
  }
}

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

    case 'scan-camera-start':
      startBarcodeCamera();
      break;

    case 'scan-camera-stop':
      stopBarcodeCamera();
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
      if (typeof schedulePosDiscountRevalidation === 'function') schedulePosDiscountRevalidation();
      break;

    case 'clear-cart':
      confirmation(
        'Xóa toàn bộ giỏ hàng?',
        `Giỏ hàng hiện tại (${posCart.items.length} dòng hàng) sẽ được làm trống.`,
        () => {
          resetPosCart();
          render();
          notify('Đã làm trống giỏ hàng POS.');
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

    case 'checkout':
      if (!posCart.items.length) throw new Error('Vui lòng chọn ít nhất 1 sản phẩm trước khi thanh toán.');
      checkoutModal('CASH');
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
      modalContext = { type: 'scan' };
      showModal(
        'Quét mã vạch (Camera / USB) hoặc nhập SKU',
        `<form id="scan-form">
          <div class="modal-content stack">
            ${field('Mã vạch (Barcode) hoặc SKU (*)', 'code', '', 'text', 'required autofocus autocomplete="off" placeholder="VD: 8934588012228 hoặc NUOC-001"')}
            <div class="row gap8 wrap">
              <button type="button" class="btn teal small" data-action="scan-camera-start">${icon('scan')}Bật Camera quét mã</button>
              <button type="button" class="btn danger small" data-action="scan-camera-stop" style="display:none">${icon('close')}Tắt Camera</button>
            </div>
            <div id="barcode-camera-stage" class="scanner-stage" style="display:none">
              <video id="barcode-camera-video" playsinline muted></video>
              <div class="scanner-reticle"></div>
            </div>
            <div id="barcode-camera-status" class="note">Quét bằng máy đọc mã vạch USB, bấm <strong>Bật Camera quét mã</strong>, hoặc gõ mã rồi nhấn <strong>Enter</strong> để thêm nhanh vào giỏ POS.</div>
            ${formError()}
          </div>
          <div class="modal-footer">
            ${action('close-modal', 'Đóng')}
            <button class="btn primary" type="submit">${icon('cart')}Thêm vào giỏ</button>
          </div>
        </form>`,
      );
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
        `Chuyển trạng thái khuyến mãi ${targetCode}?`,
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
        `Chuyển trạng thái Voucher ${targetCode}?`,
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
