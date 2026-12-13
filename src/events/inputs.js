/* Input & change event handlers for live filters, POS inputs, Shift reconciliation & Phase 2 selectors. */
'use strict';

document.addEventListener('input', (event) => {
  const el = event.target;
  if (el.dataset.filter && el.tagName === 'INPUT' && el.type !== 'date') {
    filters[el.dataset.filter] = el.value;
    pagination = {};
    apiState.serverPages = {};
    if (el.dataset.filter === 'auditSearch') {
      clearTimeout(window.__auditSearchTimer);
      window.__auditSearchTimer = setTimeout(() => loadAuditLogsData(true), 220);
    } else if (['products', 'productMinPrice', 'productMaxPrice'].includes(el.dataset.filter)) {
      clearTimeout(window.__productsSearchTimer);
      window.__productsSearchTimer = setTimeout(() => loadProductsData(true), 220);
    } else if (el.dataset.filter === 'moveSearch') {
      clearTimeout(window.__moveSearchTimer);
      window.__moveSearchTimer = setTimeout(() => loadStockMovementsData(true), 220);
    } else if (el.dataset.filter === 'purchases') {
      clearTimeout(window.__purchasesSearchTimer);
      window.__purchasesSearchTimer = setTimeout(() => loadPurchasesData(true), 220);
    } else if (el.dataset.filter === 'auditListSearch') {
      clearTimeout(window.__auditListSearchTimer);
      window.__auditListSearchTimer = setTimeout(() => loadStockAuditsData(true), 220);
    } else if (el.dataset.filter === 'promotions') {
      clearTimeout(window.__promotionsSearchTimer);
      window.__promotionsSearchTimer = setTimeout(() => loadPromotionsData(true), 220);
    } else if (el.dataset.filter === 'vouchers') {
      clearTimeout(window.__vouchersSearchTimer);
      window.__vouchersSearchTimer = setTimeout(() => loadVouchersData(true), 220);
    } else if (el.dataset.filter === 'portalSearch') {
      clearTimeout(window.__portalSearchTimer);
      window.__portalSearchTimer = setTimeout(() => loadSupplierPortalData(true), 220);
    } else if (el.dataset.filter === 'customers') {
      clearTimeout(window.__customersSearchTimer);
      window.__customersSearchTimer = setTimeout(() => loadCustomersData(true), 220);
    } else if (el.dataset.filter === 'orders') {
      clearTimeout(window.__ordersSearchTimer);
      window.__ordersSearchTimer = setTimeout(() => loadOrdersData(true), 220);
    } else if (el.dataset.filter === 'returns') {
      clearTimeout(window.__returnsSearchTimer);
      window.__returnsSearchTimer = setTimeout(() => loadReturnsData(true), 220);
    } else {
      render();
    }
  }
  if (el.dataset.auditField === 'reason') {
    const line = auditLines[Number(el.dataset.index)];
    if (line) line.reason = el.value;
  }
  if (el.id === 'global-search') globalSearch(el.value);
  if (el.id === 'cash-input') updateCash();
  if (el.id === 'shift-actual-cash') updateShiftVariancePreview();
  if (el.id === 'pos-promo-code') {
    posCart.promotionCode = el.value.toUpperCase();
  }
  if (el.id === 'pos-voucher-code') {
    posCart.voucherCode = el.value.toUpperCase();
  }
  if (el.id === 'cart-note') {
    posCart.note = el.value;
  }
  if (el.dataset.input === 'pos-redeem-points' || el.id === 'pos-redeem-points') {
    const raw = String(el.value).trim();
    posCart.redeemPoints = raw === '' ? 0 : Math.max(0, Math.floor(Number(raw) || 0));
    posCart.checkoutAttempt = null;
    const caret = el.selectionStart;
    render();
    const refocused = $('#pos-redeem-points');
    if (refocused && document.activeElement !== refocused) {
      refocused.focus();
      try {
        if (caret !== null) refocused.setSelectionRange(caret, caret);
      } catch {}
    }
  }
  if (el.dataset.input === 'cart-direct-qty') {
    if (String(el.value).trim() === '') return;
    const qty = Math.max(1, Math.floor(Number(el.value) || 1));
    const prod = (apiState.products || []).find((p) => p.id === el.dataset.id);
    const item = posCart.items.find((i) => i.productId === el.dataset.id);
    const max = prod ? Math.max(1, Math.floor(Number(prod.stockQty) / (item?.conversionFactor || 1))) : 999;
    const finalQty = Math.min(max, qty);
    if (String(finalQty) !== String(el.value)) el.value = finalQty;
    if (item) {
      item.qty = finalQty;
      if (typeof schedulePosDiscountRevalidation === 'function') schedulePosDiscountRevalidation();
      render();
    }
  }
  if (el.dataset.input === 'cart-line-discount') {
    if (String(el.value).trim() === '') return;
    const item = posCart.items.find((i) => i.productId === el.dataset.id);
    if (item) {
      const lineGross = Number(item.qty) * Number(item.salePrice);
      const raw = Math.max(0, Math.round(Number(el.value) || 0));
      item.lineDiscount = Math.min(lineGross, raw);
      if (typeof schedulePosDiscountRevalidation === 'function') schedulePosDiscountRevalidation();
      render();
    }
  }
  if (el.id === 'customer-phone-search') {
    try {
      searchCustomerPhone(el);
    } catch (error) {
      notify(error.message, true);
    }
  }
});

document.addEventListener('change', async (event) => {
  const el = event.target;
  try {
    if (el.dataset.cartUnit) addCart(el.dataset.cartUnit, 0, el.value, true);
    if (el.dataset.grnUnit) {
      const product = (apiState.products || []).find((p) => p.id === el.dataset.grnUnit);
      const input = $(`[data-grn-qty="${el.dataset.grnUnit}"]`);
      const factor = product?.productUnits?.find((unit) => unit.unitCode === el.value)?.conversionFactor ?? 1;
      input.max = Math.floor(Number(input.dataset.baseMax) / factor);
      input.value = input.max;
    }
    if (el.dataset.auditUnit) {
      const input = el.closest('td').querySelector('input[type="number"]');
      input.value = '';
      input.focus();
    }
    if (el.id === 'scanner-file-input') {
      const file = el.files?.[0];
      if (file && typeof decodeBarcodeFromImageFile === 'function') {
        await decodeBarcodeFromImageFile(file);
      }
      return;
    }
    if (el.dataset.filter && (el.tagName === 'SELECT' || el.type === 'date')) {
      filters[el.dataset.filter] = el.value;
      pagination = {};
      apiState.serverPages = {};
      if (['auditAction', 'auditEntityType', 'auditFrom', 'auditTo'].includes(el.dataset.filter)) {
        loadAuditLogsData(true);
      } else if (['productCategory', 'productSupplier', 'productStatus', 'productStock'].includes(el.dataset.filter)) {
        loadProductsData(true);
      } else if (['moveDocType', 'moveFrom', 'moveTo'].includes(el.dataset.filter)) {
        loadStockMovementsData(true);
      } else if (['nearExpiryDays', 'nearExpiryCategory', 'nearExpiryIncludeExpired', 'writeoffStatus'].includes(el.dataset.filter)) {
        loadNearExpiryData(true);
      } else if (['purchaseSupplier', 'purchaseStatus', 'purchaseFrom', 'purchaseTo'].includes(el.dataset.filter)) {
        loadPurchasesData(true);
      } else if (el.dataset.filter === 'grnStatus') {
        loadGrnsData(true);
      } else if (el.dataset.filter === 'payableStatus') {
        loadPayablesData(true);
      } else if (el.dataset.filter === 'supRetStatus') {
        loadSupplierReturnsData(true);
      } else if (el.dataset.filter === 'portalStatus') {
        loadSupplierPortalData(true);
      } else if (['auditListStatus', 'auditListFrom', 'auditListTo'].includes(el.dataset.filter)) {
        loadStockAuditsData(true);
      } else if (el.dataset.filter === 'promoStatus') {
        loadPromotionsData(true);
      } else if (el.dataset.filter === 'voucherStatus') {
        loadVouchersData(true);
      } else if (el.dataset.filter === 'customerStatus') {
        loadCustomersData(true);
      } else if (['orderStatus', 'orderPayment', 'orderFrom', 'orderTo'].includes(el.dataset.filter)) {
        loadOrdersData(true);
      } else if (['returnStatus', 'returnFrom', 'returnTo'].includes(el.dataset.filter)) {
        loadReturnsData(true);
      } else if (['reportFrom', 'reportTo', 'reportCategory', 'reportGroupBy'].includes(el.dataset.filter)) {
        loadReportsData(true);
      } else {
        render();
      }
    }
    if (el.id === 'cart-note') {
      posCart.note = el.value;
    }
    if (el.dataset.input === 'pos-redeem-points' || el.id === 'pos-redeem-points') {
      posCart.redeemPoints = Math.max(0, Math.floor(Number(el.value) || 0));
      posCart.checkoutAttempt = null;
      render();
    }
    if (el.dataset.input === 'cart-direct-qty') {
      const item = posCart.items.find((i) => i.productId === el.dataset.id);
      if (item) {
        const prod = (apiState.products || []).find((p) => p.id === el.dataset.id);
        const max = prod ? Math.max(1, Math.floor(Number(prod.stockQty) / (item.conversionFactor || 1))) : 999;
        item.qty = Math.min(max, Math.max(1, Math.floor(Number(el.value) || 1)));
        if (typeof schedulePosDiscountRevalidation === 'function') schedulePosDiscountRevalidation();
        render();
      }
    }
    if (el.dataset.input === 'cart-line-discount') {
      const item = posCart.items.find((i) => i.productId === el.dataset.id);
      if (item) {
        const lineGross = Number(item.qty) * Number(item.salePrice);
        item.lineDiscount = Math.min(lineGross, Math.max(0, Math.round(Number(el.value) || 0)));
        if (typeof schedulePosDiscountRevalidation === 'function') schedulePosDiscountRevalidation();
        render();
      }
    }
    if (el.id === 'purchase-supplier') updatePurchaseOptions(true);
    if (el.id === 'grn-po-select') {
      await createGrnModal(el.value);
    }
    if (el.id === 'purchase-product') {
      const prod = (apiState.products || []).find((p) => p.id === el.value);
      if ($('#purchase-price')) $('#purchase-price').value = prod ? Number(prod.costPrice || 0) : 0;
    }
    if (el.id === 'audit-product-select') {
      const prod = (apiState.products || []).find((p) => p.id === el.value);
      if ($('#audit-actual-input') && prod) $('#audit-actual-input').value = Number(prod.stockQty || 0);
    }
    if (el.dataset.purchaseField) {
      const key = el.dataset.purchaseField,
        line = purchaseLines[Number(el.dataset.index)];
      if (!line || !['qty', 'unitCost', 'price', 'expiryDate', 'batchCode', 'mfgDate'].includes(key))
        throw new Error('Mặt hàng không còn trong phiếu.');
      if (['expiryDate', 'batchCode', 'mfgDate'].includes(key)) {
        line[key] = el.value.trim();
        renderPurchaseLines();
      } else {
        const value = Number(el.value),
          minimum = key === 'qty' ? 1 : 0;
        if (!el.value.trim() || !Number.isSafeInteger(value) || value < minimum) {
          el.value = line[key];
          throw new Error(
            key === 'qty'
              ? 'Số lượng nhập phải là số nguyên lớn hơn 0.'
              : 'Đơn giá nhập phải là số nguyên không âm.',
          );
        }
        line[key] = value;
        renderPurchaseLines();
      }
    }
    if (el.dataset.auditField === 'actualQty') {
      const line = auditLines[Number(el.dataset.index)];
      if (!line) throw new Error('Dòng kiểm kê không tồn tại.');
      const value = Number(el.value);
      if (!el.value.trim() || !Number.isSafeInteger(value) || value < 0) {
        el.value = line.actualQty;
        throw new Error('Tồn thực tế phải là số nguyên không âm (>= 0).');
      }
      line.actualQty = value;
      renderAuditLines();
    }
  } catch (error) {
    notify(error.message, true);
    if (['cart-discount', 'cart-note', 'cart-customer'].includes(el.id)) render();
  }
});
