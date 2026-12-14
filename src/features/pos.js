/* M4 + Phase 2: Màn hình Bán hàng POS (BR-03, BR-04, BR-05) — Ca bán hàng, Voucher XOR KM, khóa trần tồn. */
'use strict';

function computePosCartPricing() {
  const maxCashierPct = Number(store.data.settings.maxCashierLineDiscountPct ?? 10);
  const isCashier = store.user?.role === 'CASHIER';
  let grossBeforeLineDiscount = 0;
  let totalLineDiscount = 0;
  const lineViolations = [];
  const lineBases = [];

  for (const i of posCart.items || []) {
    const lineGross = Number(i.qty) * Number(i.salePrice);
    const rawLineDisc = Math.max(0, Math.round(Number(i.lineDiscount || 0)));
    const clampedLineDisc = Math.min(lineGross, rawLineDisc);
    grossBeforeLineDiscount += lineGross;
    totalLineDiscount += clampedLineDisc;
    lineBases.push(lineGross - clampedLineDisc);

    if (isCashier && rawLineDisc > 0) {
      const maxAllowed = Math.round((lineGross * maxCashierPct) / 100);
      if (rawLineDisc > maxAllowed) {
        lineViolations.push({
          productId: i.productId,
          name: i.name,
          maxAllowed,
          message: `"${i.name}": Thu ngân chỉ được giảm tối đa ${maxCashierPct}% (${money(maxAllowed)}). Yêu cầu Quản lý cửa hàng thực hiện.`,
        });
      }
    }
  }

  const subtotal = Math.max(0, grossBeforeLineDiscount - totalLineDiscount);
  const mode = posCart.discountMode || 'NONE';
  let invoiceDiscount = 0;
  let discountLabel = '';
  let eligibleWeights = lineBases;
  let promoValid = false;
  let promoHint = posCart.promoError || '';
  let voucherValid = false;
  let voucherHint = posCart.voucherError || '';

  if (mode === 'PROMO' && posCart.appliedPromotion && subtotal > 0) {
    const promo = posCart.appliedPromotion;
    if (subtotal < Number(promo.minOrderAmount || 0)) {
      promoHint = `Chưa đạt đơn tối thiểu ${money(promo.minOrderAmount)} để dùng mã ${promo.code}.`;
    } else {
      const scope = promo.scope || 'INVOICE';
      let eligibleSubtotal = subtotal;
      if (scope === 'CATEGORY' || scope === 'PRODUCT') {
        const productIds = new Set(promo.productIds || []);
        eligibleWeights = posCart.items.map((item, index) => {
          const product = apiState.products.find((row) => row.id === item.productId);
          const eligible = scope === 'CATEGORY'
            ? (item.categoryCode || product?.categoryCode) === promo.categoryCode
            : productIds.has(item.productId);
          return eligible ? lineBases[index] : 0;
        });
      } else if (scope === 'NEAR_EXPIRY') {
        eligibleWeights = posCart.items.map((item, index) =>
          Math.min(lineBases[index], Number(posCart.promoPreview?.eligibleByProduct?.[item.productId]) || 0),
        );
      }
      eligibleSubtotal = eligibleWeights.reduce((sum, value) => sum + value, 0);
      if (scope !== 'INVOICE' && scope !== 'ALL' && eligibleSubtotal <= 0) {
        promoHint = `Giỏ hàng không có sản phẩm thuộc phạm vi áp dụng của mã ${promo.code}.`;
      } else {
        promoValid = true;
        if (promo.discountType === 'PERCENT') {
          let raw = Math.round((eligibleSubtotal * Number(promo.discountValue || 0)) / 100);
          if (Number(promo.maxDiscount || 0) > 0) raw = Math.min(raw, Number(promo.maxDiscount));
          invoiceDiscount = Math.min(eligibleSubtotal, raw);
        } else {
          invoiceDiscount = Math.min(eligibleSubtotal, Math.round(Number(promo.discountValue || 0)));
        }
        discountLabel = `KM ${promo.code}`;
      }
    }
  } else if (mode === 'VOUCHER' && posCart.appliedVoucher && subtotal > 0) {
    const vc = posCart.appliedVoucher;
    if (subtotal < Number(vc.minOrderAmount || 0)) {
      voucherHint = `Chưa đạt đơn tối thiểu ${money(vc.minOrderAmount)} để dùng voucher ${vc.code}.`;
    } else {
      voucherValid = true;
      if (vc.discountType === 'PERCENT') {
        let raw = Math.round((subtotal * Number(vc.discountValue || 0)) / 100);
        if (Number(vc.maxDiscount || 0) > 0) raw = Math.min(raw, Number(vc.maxDiscount));
        invoiceDiscount = Math.min(subtotal, raw);
      } else {
        invoiceDiscount = Math.min(subtotal, Math.round(Number(vc.discountValue || 0)));
      }
      discountLabel = `Voucher ${vc.code}`;
    }
  }

  const afterPromo = Math.max(0, subtotal - invoiceDiscount);
  const loyaltyEnabled = store.data.settings.loyaltyEnabled !== false;
  const earnAmountPerPoint = Math.max(1000, Number(store.data.settings.loyaltyEarnAmountPerPoint ?? 20000));
  const pointValue = Math.max(1, Number(store.data.settings.loyaltyPointValue ?? 1000));
  const minRedeemPoints = Math.max(1, Number(store.data.settings.loyaltyMinRedeemPoints ?? 10));
  const maxRedeemPct = Math.min(100, Math.max(0, Number(store.data.settings.loyaltyMaxRedeemPct ?? 50)));
  const activeCustomer = posCart.customerId
    ? (apiState.customers || []).find((c) => c.id === posCart.customerId && c.active)
    : null;
  const customerPoints = Number(activeCustomer?.loyaltyPoints || 0);
  const maxPointsByOrder = pointValue > 0 ? Math.floor(Math.floor((afterPromo * maxRedeemPct) / 100) / pointValue) : 0;
  const maxRedeemablePoints =
    loyaltyEnabled && activeCustomer && afterPromo > 0 ? Math.max(0, Math.min(customerPoints, maxPointsByOrder)) : 0;

  const requestedRedeem =
    loyaltyEnabled && activeCustomer ? Math.max(0, Math.floor(Number(posCart.redeemPoints || 0))) : 0;
  let pointsHint = '';
  let pointsValid = true;
  let pointsDiscount = 0;
  if (requestedRedeem > 0) {
    if (requestedRedeem < minRedeemPoints) {
      pointsValid = false;
      pointsHint = `Số điểm đổi tối thiểu là ${number(minRedeemPoints)} điểm.`;
    } else if (requestedRedeem > customerPoints) {
      pointsValid = false;
      pointsHint = `Khách hàng chỉ có ${number(customerPoints)} điểm.`;
    } else if (requestedRedeem * pointValue > Math.floor((afterPromo * maxRedeemPct) / 100)) {
      pointsValid = false;
      pointsHint = `Vượt giới hạn tối đa ${maxRedeemPct}% tiền hàng (${number(maxPointsByOrder)} điểm).`;
    } else {
      pointsDiscount = Math.min(afterPromo, requestedRedeem * pointValue);
    }
  }

  const afterDiscount = Math.max(0, afterPromo - pointsDiscount);
  const taxRate = Number(store.data.settings.taxRate ?? 8);
  const rates = posCart.items.map((item) => apiState.products.find((row) => row.id === item.productId)?.taxRate);
  const { taxAmount, totalAmount, taxBreakdown } = RetailPricing.computeLines({
    bases: lineBases, promoWeights: eligibleWeights, invoiceDiscount, pointsDiscount, rates, defaultRate: taxRate,
  });
  const pointsEarned =
    loyaltyEnabled && activeCustomer && earnAmountPerPoint > 0 ? Math.floor(totalAmount / earnAmountPerPoint) : 0;

  return {
    grossBeforeLineDiscount,
    totalLineDiscount,
    subtotal,
    discountMode: mode,
    invoiceDiscount,
    discountLabel,
    afterPromo,
    loyaltyEnabled,
    activeCustomer,
    customerPoints,
    pointValue,
    minRedeemPoints,
    maxRedeemPct,
    maxRedeemablePoints,
    requestedRedeem,
    redeemPoints: pointsValid ? requestedRedeem : 0,
    pointsDiscount,
    pointsEarned,
    pointsValid,
    pointsHint,
    afterDiscount,
    taxRate,
    taxBreakdown,
    taxAmount,
    totalAmount,
    promoValid,
    promoHint,
    voucherValid,
    voucherHint,
    maxCashierPct,
    lineViolations,
    hasLineDiscountViolation: lineViolations.length > 0,
  };
}

function sortPosProducts(list, sortKey) {
  const arr = [...list];
  const outWeight = (p) => ((Number(p.stockQty) || 0) <= 0 ? 1 : 0);
  const expDays = (p) => (p.daysToExpiry !== null && p.daysToExpiry !== undefined ? Number(p.daysToExpiry) : 99999);
  arr.sort((a, b) => {
    // Always keep out-of-stock cards at bottom unless explicitly sorting by stock_asc
    if (sortKey !== 'stock_asc') {
      const ow = outWeight(a) - outWeight(b);
      if (ow !== 0) return ow;
    }
    if (sortKey === 'near_expiry') {
      const nDiff = (b.isNearExpiry ? 1 : 0) - (a.isNearExpiry ? 1 : 0);
      if (nDiff !== 0) return nDiff;
      return expDays(a) - expDays(b);
    }
    if (sortKey === 'promo') {
      const pDiff = (b.activePromo ? 1 : 0) - (a.activePromo ? 1 : 0);
      if (pDiff !== 0) return pDiff;
      return (b.activePromo?.discountValue || 0) - (a.activePromo?.discountValue || 0);
    }
    if (sortKey === 'price_asc') return Number(a.salePrice) - Number(b.salePrice);
    if (sortKey === 'price_desc') return Number(b.salePrice) - Number(a.salePrice);
    if (sortKey === 'stock_asc') return Number(a.stockQty) - Number(b.stockQty);
    if (sortKey === 'name_asc') return String(a.name || '').localeCompare(String(b.name || ''), 'vi');
    // Default: in-stock first, then near-expiry & promo highlighted, then alphabetical
    const urgencyA = (a.isNearExpiry ? 2 : 0) + (a.activePromo ? 1 : 0);
    const urgencyB = (b.isNearExpiry ? 2 : 0) + (b.activePromo ? 1 : 0);
    if (urgencyB !== urgencyA) return urgencyB - urgencyA;
    if (a.isNearExpiry && b.isNearExpiry) return expDays(a) - expDays(b);
    return String(a.name || '').localeCompare(String(b.name || ''), 'vi');
  });
  return arr;
}

function posView() {
  if (!apiState.productsLoaded && !apiState.loading.pos) {
    loadPosData();
  }
  const activeProducts = (apiState.products || []).filter((p) => p.status === 'DangKinhDoanh');
  const categories = ['Tất cả', ...new Set(activeProducts.map((p) => p.categoryName).filter(Boolean))];
  const promoCount = activeProducts.filter((p) => Boolean(p.activePromo) && Number(p.stockQty) > 0).length;
  const nearExpiryCount = activeProducts.filter((p) => Boolean(p.isNearExpiry) && Number(p.stockQty) > 0).length;
  const posFlag = filters.posFlag || 'all';
  const posSort = filters.posSort || 'default';

  const filteredProducts = activeProducts.filter((p) => {
    if (activeCategory !== 'Tất cả' && p.categoryName !== activeCategory) return false;
    if (posFlag === 'promo' && !p.activePromo) return false;
    if (posFlag === 'near_expiry' && !p.isNearExpiry) return false;
    return match(`${p.name} ${p.sku} ${p.barcode} ${p.brand || ''} ${p.activePromo?.code || ''}`, filters.pos || '');
  });
  const products = sortPosProducts(filteredProducts, posSort);
  const t = computePosCartPricing();
  const activePromos = apiState.activePromotions || [];
  const activeVouchers = apiState.activeVouchers || [];
  const totalQtyInCart = posCart.items.reduce((s, i) => s + i.qty, 0);
  const shift = apiState.currentShift;
  const discountApprovalRequired = t.hasLineDiscountViolation && !activeDiscountOverride();
  const canShift = store.hasPermission('SHIFT_MANAGE');
  const mode = posCart.discountMode || 'NONE';

  const shiftBar = canShift
    ? `<div class="shift-bar">
        <div class="row gap12 wrap">
          ${
            shift
              ? shift.blindMode
                ? `${badge(`Ca đang mở · ${e(shift.id)}`, 'green')}
                   <span class="sub">Mở lúc ${date(shift.openedAt)} · Đầu ca: <strong>${money(shift.openingCash)}</strong> · Đã bán: <strong>${number(shift.orderCount || 0)} đơn</strong> · <em>Chế độ đếm mù cuối ca</em></span>`
                : `${badge(`Ca đang mở · ${e(shift.id)}`, 'green')}
                   <span class="sub">Mở lúc ${date(shift.openedAt)} · Đầu ca: <strong>${money(shift.openingCash)}</strong> · Tiền mặt bán: <strong>${money(shift.cashSales || 0)}</strong> · Dự kiến két: <strong class="money">${money(shift.expectedCash ?? shift.openingCash)}</strong></span>`
              : `${badge('Chưa mở ca bán hàng', 'yellow')}
                 <span class="sub">Mở ca để ghi nhận tiền đầu ca, đối soát tiền mặt cuối ca và kiểm soát chênh lệch két.</span>`
          }
        </div>
        <div class="row gap8">
          ${
            shift
              ? action('shift-cash-movement', 'Giao dịch két', 'cash', 'small') + action('shift-close', 'Chốt ca & Đối soát', 'lock', 'warning small')
              : action('shift-open', 'Mở ca bán hàng', 'unlock', 'primary small')
          }
          ${store.user?.role === 'MANAGER' ? action('supervisor-pin', 'Thiết lập PIN', 'lock', 'small') : ''}
        </div>
      </div>`
    : '';

  const quickCashTenders =
    posCart.items.length && typeof buildQuickCashDenominations === 'function'
      ? buildQuickCashDenominations(t.totalAmount).slice(0, 3)
      : [];

  return (
    `<div class="pos-top-strip">` +
    (shiftBar || `<div class="shift-bar"><div class="row gap8"><strong>Bán hàng tại quầy (POS)</strong><span class="sub">Quét mã vạch hoặc nhấn F2 để tìm sản phẩm</span></div></div>`) +
    `<div class="row gap8">` +
    action('held-orders', `Đơn tạm <span class="badge teal">${posHeldOrders.length}/5</span>`, 'clock', 'small') +
    `</div></div>` +
    offlinePosControls() +
    `<div class="pos-layout">
      <section class="panel pos-catalog-pane">
        <div class="panel-head">
          <div>
            <h2>Chọn sản phẩm đang kinh doanh</h2>
            <p class="sub">${number(products.length)} mặt hàng · Quét barcode hoặc nhập SKU rồi nhấn <strong>Enter</strong> để thêm ngay</p>
          </div>
          <span class="badge gray">${number(products.length)} SKU</span>
        </div>
        <div class="table-tools">
          <div class="pos-search">
            ${icon('search')}
            ${filterInput('pos', 'Quét mã vạch / nhập SKU hoặc tên sản phẩm rồi nhấn Enter…')}
            <kbd class="kbd-hint" aria-hidden="true">Enter</kbd>
          </div>
          ${action('scan', 'Quét mã / Camera', 'scan', 'small primary')}
        </div>
        <div class="pos-shortcut-bar" aria-label="Phím tắt bán hàng nhanh">
          <span><kbd class="kbd-hint">F2</kbd> Ô quét mã</span>
          <span><kbd class="kbd-hint">Enter</kbd> Thêm nhanh</span>
          <span><kbd class="kbd-hint">F4</kbd> Lưu đơn tạm</span>
          <span><kbd class="kbd-hint">F8</kbd> Thanh toán</span>
          <span><kbd class="kbd-hint">Ctrl+K</kbd> Tìm nhanh</span>
        </div>
        <div class="pos-toolbar-secondary">
          <div class="pos-flag-tabs" role="group" aria-label="Lọc nhanh mặt hàng nổi bật">
            <button type="button" class="pos-flag-btn ${posFlag === 'all' ? 'active' : ''}" data-action="pos-flag" data-flag="all">Tất cả (${number(activeProducts.length)})</button>
            <button type="button" class="pos-flag-btn promo ${posFlag === 'promo' ? 'active' : ''}" data-action="pos-flag" data-flag="promo">Đang giảm giá (${number(promoCount)})</button>
            <button type="button" class="pos-flag-btn warn ${posFlag === 'near_expiry' ? 'active' : ''}" data-action="pos-flag" data-flag="near_expiry">Cận date cần đẩy (${number(nearExpiryCount)})</button>
          </div>
          ${filterSelect('posSort', [
            ['default', 'Sắp xếp: Ưu tiên Cận date & KM'],
            ['near_expiry', 'Cận date gấp nhất trước'],
            ['promo', 'Đang khuyến mãi trước'],
            ['price_asc', 'Giá bán: Thấp → Cao'],
            ['price_desc', 'Giá bán: Cao → Thấp'],
            ['stock_asc', 'Tồn kho: Thấp → Cao'],
            ['name_asc', 'Tên sản phẩm: A → Z'],
          ])}
        </div>
        <div class="categories">
          ${categories
            .map(
              (c) =>
                `<button type="button" class="${activeCategory === c ? 'active' : ''}" data-action="category" data-category="${e(c)}">${e(typeof stripRawEmoji === 'function' ? stripRawEmoji(c) : c)}</button>`,
            )
            .join('')}
        </div>
        ${
          apiState.loading.pos && !apiState.productsLoaded
            ? loadingBlock('Đang tải danh mục hàng hóa…')
            : `<div class="product-grid">${
                products
                  .map((p) => {
                    const salableStock = Number(p.stockQty) || 0;
                    const minStock = Math.max(1, Number(p.minStock || 15));
                    const outOfStock = salableStock <= 0;
                    const lowStock = !outOfStock && salableStock <= minStock;
                    const stockPct = outOfStock ? 0 : Math.min(100, Math.max(6, Math.round((salableStock / (minStock * 3)) * 100)));
                    const stockState =
                      outOfStock || lowStock ? 'low' : salableStock <= minStock * 2 ? 'warning' : '';
                    const hsdShort = p.earliestExpiryDate ? `${p.earliestExpiryDate.slice(8, 10)}/${p.earliestExpiryDate.slice(5, 7)}` : '';
                    return `<div class="product-card ${outOfStock ? 'card-expired' : ''}" data-id="${e(p.id)}">
                      <div class="product-art">
                        <span class="mall-tag">${e(p.sku)}</span>
                        ${p.activePromo ? `<span class="promo-tag" title="${e(`${p.activePromo.code}: ${p.activePromo.name}`)}">${e(p.activePromo.label)}</span>` : ''}
                        ${productImage(p, 'product-card-img')}
                        ${p.isNearExpiry && !outOfStock ? `<div class="expiry-tag" title="Lô gần nhất hết hạn ngày ${e(p.earliestExpiryDate)}">Cận date · ${number(p.daysToExpiry)}n (HSD ${e(hsdShort)})</div>` : ''}
                        ${outOfStock ? '<div class="expired-overlay"><span>HẾT HÀNG · CẤM BÁN ÂM KHO</span></div>' : ''}
                      </div>
                      <strong>${e(p.name)}</strong>
                      ${
                        p.activePromo || p.isNearExpiry || p.nonReturnable
                          ? `<div class="pos-card-flags">
                              ${p.activePromo ? `<span class="pos-card-flag promo" title="${e(p.activePromo.name)}">KM ${e(p.activePromo.code)}</span>` : ''}
                              ${p.isNearExpiry ? `<span class="pos-card-flag expiry">Còn ${number(p.nearExpiryQty || p.stockQty)} cận date</span>` : ''}
                              ${p.nonReturnable ? '<span class="pos-card-flag noreturn">Không đổi trả</span>' : ''}
                            </div>`
                          : ''
                      }
                      <div class="price money">${money(p.salePrice)}</div>
                      <div class="stock ${outOfStock || lowStock ? 'negative' : ''}">
                        ${outOfStock ? 'Hết hàng (0)' : `Tồn: ${number(salableStock)} ${e(p.unitName)}`}
                      </div>
                      <div class="stock-bar ${stockState}"><div class="stock-fill" style="width:${stockPct}%"></div></div>
                      ${
                        outOfStock
                          ? `<div class="pos-card-footer"><button type="button" class="btn small disabled wide" disabled title="Sản phẩm đã hết tồn kho khả dụng (BR-03)">${icon('close')} Hết tồn kho</button></div>`
                          : `<div class="pos-card-stepper-wrap">
                              <div class="pos-card-stepper">
                                <button type="button" class="stepper-btn" data-action="pos-card-qty-step" data-step="-1" data-id="${e(p.id)}" title="Giảm số lượng" aria-label="Giảm số lượng ${e(p.name)}">−</button>
                                <input type="number" min="1" max="${salableStock}" value="1" class="stepper-input" data-input="pos-card-qty" data-id="${e(p.id)}" aria-label="Số lượng mua ${e(p.name)}">
                                <button type="button" class="stepper-btn" data-action="pos-card-qty-step" data-step="1" data-id="${e(p.id)}" aria-label="Tăng số lượng ${e(p.name)}" ${salableStock <= 1 ? 'disabled title="Đã đạt tồn khả dụng tối đa"' : 'title="Tăng số lượng"'}>+</button>
                              </div>
                              <div class="pos-quick-chips">
                                <button type="button" class="chip-qty" data-action="pos-card-quick-qty" data-qty="1" data-id="${e(p.id)}" aria-label="Chọn nhanh 1 ${e(p.name)}">1</button>
                                <button type="button" class="chip-qty" data-action="pos-card-quick-qty" data-qty="5" data-id="${e(p.id)}" aria-label="Chọn nhanh 5 ${e(p.name)}" ${salableStock < 5 ? `disabled title="Chỉ còn tồn ${salableStock}"` : ''}>5</button>
                                <button type="button" class="chip-qty" data-action="pos-card-quick-qty" data-qty="10" data-id="${e(p.id)}" aria-label="Chọn nhanh 10 ${e(p.name)}" ${salableStock < 10 ? `disabled title="Chỉ còn tồn ${salableStock}"` : ''}>10</button>
                              </div>
                            </div>
                            <div class="pos-card-footer">
                              <button type="button" class="btn primary small wide add-btn" data-action="add-cart" data-id="${e(p.id)}">${icon('cart')} Thêm vào giỏ</button>
                            </div>`
                      }
                    </div>`;
                  })
                  .join('') ||
                `<div class="full">${empty('Không tìm thấy sản phẩm', 'Thử từ khóa SKU/Barcode, bộ lọc hoặc danh mục khác.', 'search')}</div>`
              }</div>`
        }
      </section>

      <section class="panel cart-panel">
        <div class="panel-head">
          <div>
            <h2>Đơn hàng hiện tại</h2>
            <p class="sub">${number(totalQtyInCart)} sản phẩm · ${number(posCart.items.length)} dòng hàng</p>
          </div>
          ${action('clear-cart', 'Xóa giỏ', 'trash', 'danger small', posCart.items.length ? '' : 'disabled title="Giỏ hàng đang trống"')}
        </div>
        <div class="cart-scroll-body">
          ${customerLookupHTML()}
          <div class="cart-items">
            ${
              posCart.items.length
                ? posCart.items
                    .map((i) => {
                      const prod = activeProducts.find((p) => p.id === i.productId);
                      const maxStock = prod ? Math.floor(Number(prod.stockQty) / (i.conversionFactor || 1)) : i.maxStock || 999;
                      const packs = prod?.productUnits?.filter((unit) => unit.active && !unit.isBase) || [];
                      const atMin = Number(i.qty) <= 1;
                      const atMax = Number(i.qty) >= maxStock;
                      const lineGross = Number(i.qty) * Number(i.salePrice);
                      const lineDisc = Math.min(lineGross, Math.max(0, Number(i.lineDiscount || 0)));
                      const lineNet = Math.max(0, lineGross - lineDisc);
                      const violation = t.lineViolations.find((v) => v.productId === i.productId);
                      return `<div class="cart-item">
                        <div class="product-thumb">${productImage(i, 'cart-thumb-img')}</div>
                        <div class="cart-item-info">
                          <strong>${e(i.name)}</strong>
                          <small class="muted"><code>${e(i.sku)}</code> · ${money(i.salePrice)} / ${e(i.unitName || 'đv')} · Tồn: ${number(maxStock)}</small>
                          ${packs.length ? `<select aria-label="Quy cách ${e(i.name)}" data-cart-unit="${e(i.productId)}"><option value="">${e(prod.unitName)}</option>${packs.map((unit) => `<option value="${e(unit.unitCode)}" ${i.unitCode === unit.unitCode ? 'selected' : ''}>${e(unit.unitName)} × ${unit.conversionFactor}</option>`).join('')}</select>` : ''}
                          <div class="row gap8" style="margin-top:8px;flex-wrap:wrap">
                            ${action(
                              'cart-qty',
                              '−',
                              '',
                              'small',
                              `data-id="${e(i.productId)}" data-delta="-1" aria-label="Giảm số lượng ${e(i.name)}" ${atMin ? 'disabled title="Số lượng tối thiểu là 1 (dùng nút X để bỏ khỏi giỏ)"' : 'title="Giảm 1"'}`,
                            )}
                            <input id="cart-qty-${e(i.productId)}" type="number" class="cart-direct-input" min="1" max="${maxStock}" value="${i.qty}" data-input="cart-direct-qty" data-id="${e(i.productId)}" aria-label="Số lượng ${e(i.name)}">
                            ${action(
                              'cart-qty',
                              '+',
                              '',
                              'small',
                              `data-id="${e(i.productId)}" data-delta="1" aria-label="Tăng số lượng ${e(i.name)}" ${atMax ? `disabled title="Đã đạt tồn khả dụng tối đa (${maxStock}) — cấm xuất âm kho"` : 'title="Tăng 1"'}`,
                            )}
                            <label class="row gap4" style="font-size:11.5px;color:#475569;margin-left:auto" title="Giảm giá dòng hàng (₫)${store.user?.role === 'CASHIER' ? ` · Thu ngân tối đa ${t.maxCashierPct}%` : ''}">
                              <span>Giảm:</span>
                              <input id="cart-disc-${e(i.productId)}" type="number" min="0" max="${lineGross}" step="1" value="${Number(i.lineDiscount || 0)}" data-input="cart-line-discount" data-id="${e(i.productId)}" aria-label="Giảm giá dòng hàng ${e(i.name)}" style="width:76px;height:28px;padding:0 6px;border:1px solid ${violation ? '#dc2626' : '#cbd5e1'};border-radius:6px;text-align:right;font-size:12px">
                            </label>
                          </div>
                          ${violation ? `<div class="error-text" style="margin-top:4px;font-size:11.5px" role="alert">${e(violation.message)}</div>` : ''}
                        </div>
                        <div class="right">
                          <strong class="money">${money(lineNet)}</strong>
                          ${lineDisc > 0 ? `<div class="sub positive" style="font-size:11px">−${money(lineDisc)}</div>` : ''}
                          ${ib('remove-cart', 'close', 'Bỏ sản phẩm', `data-id="${e(i.productId)}"`)}
                        </div>
                      </div>`;
                    })
                    .join('')
                : empty('Chưa có sản phẩm trong giỏ', 'Chọn mặt hàng bên trái hoặc quét mã vạch (Enter).', 'cart')
            }
          </div>

          <div class="promo-section">
            <div class="section-label"><span>${icon('tag')} Giảm giá hóa đơn (chọn 1 trong 2 · BR-04)</span></div>
            <div class="discount-mode-group" role="radiogroup" aria-label="Chọn hình thức giảm giá hóa đơn">
              <label class="discount-mode-option ${mode === 'NONE' ? 'active' : ''}" data-action="pos-discount-mode" data-mode="NONE">
                <input type="radio" name="posDiscountMode" value="NONE" ${mode === 'NONE' ? 'checked' : ''}>
                <span>Không giảm</span>
              </label>
              <label class="discount-mode-option ${mode === 'VOUCHER' ? 'active' : ''}" data-action="pos-discount-mode" data-mode="VOUCHER">
                <input type="radio" name="posDiscountMode" value="VOUCHER" ${mode === 'VOUCHER' ? 'checked' : ''}>
                <span>Mã Voucher</span>
              </label>
              <label class="discount-mode-option ${mode === 'PROMO' ? 'active' : ''}" data-action="pos-discount-mode" data-mode="PROMO">
                <input type="radio" name="posDiscountMode" value="PROMO" ${mode === 'PROMO' ? 'checked' : ''}>
                <span>Khuyến mãi</span>
              </label>
            </div>

            ${
              mode === 'VOUCHER'
                ? `<div class="mt8">
                    <div class="row gap8">
                      <input id="pos-voucher-code" type="text" value="${e(posCart.voucherCode || '')}" placeholder="Nhập mã Voucher (VD: VC-CHAO20)…" style="flex:1;height:40px;padding:0 10px;border:1px solid #d1d5db;border-radius:8px;text-transform:uppercase">
                      ${action('apply-voucher-code', 'Áp dụng', 'check', 'small primary', posCart.items.length ? '' : 'disabled title="Thêm sản phẩm vào giỏ trước"')}
                      ${posCart.appliedVoucher ? action('remove-voucher', 'Bỏ', 'close', 'small') : ''}
                    </div>
                    ${
                      activeVouchers.length
                        ? `<div class="voucher-list mt8">${activeVouchers
                            .map((vc) => {
                              const eligible = t.subtotal >= Number(vc.minOrderAmount || 0);
                              const isSelected = posCart.appliedVoucher?.code === vc.code;
                              const labelVal =
                                vc.discountType === 'PERCENT'
                                  ? `-${vc.discountValue}%${vc.maxDiscount ? ` (max ${money(vc.maxDiscount)})` : ''}`
                                  : `-${money(vc.discountValue)}`;
                              return `<div class="voucher-ticket ${isSelected ? 'selected' : ''} ${eligible ? 'eligible' : 'locked'}">
                                <div class="ticket-header">
                                  <strong class="ticket-code">${e(vc.code)}</strong>
                                  <span class="ticket-value">${labelVal}</span>
                                </div>
                                <div class="ticket-desc">${e(vc.name)} · Còn ${number(vc.remainingUses ?? Math.max(0, (vc.usageLimit || 0) - (vc.usedCount || 0)))} lượt</div>
                                <div class="ticket-footer">
                                  ${
                                    isSelected
                                      ? '<button type="button" class="ticket-btn remove" data-action="remove-voucher">Đang áp dụng (Bỏ)</button>'
                                      : eligible && posCart.items.length
                                        ? `<button type="button" class="ticket-btn apply" data-action="apply-voucher-pick" data-code="${e(vc.code)}">Áp dụng Voucher</button>`
                                        : `<span class="ticket-needed">Đơn từ ${money(vc.minOrderAmount)}</span>`
                                  }
                                </div>
                              </div>`;
                            })
                            .join('')}</div>`
                        : '<div class="sub mt8">Chưa có voucher đang hoạt động.</div>'
                    }
                    ${
                      posCart.appliedVoucher && t.voucherValid
                        ? `<div class="applied-tag green mt8"><span>Đang dùng Voucher <strong>${e(posCart.appliedVoucher.code)}</strong>:</span><strong>−${money(t.invoiceDiscount)}</strong></div>`
                        : t.voucherHint
                          ? `<div class="error-text mt8" role="alert">${e(t.voucherHint)}</div>`
                          : ''
                    }
                  </div>`
                : mode === 'PROMO'
                  ? `<div class="mt8">
                      <div class="row gap8">
                        <input id="pos-promo-code" type="text" value="${e(posCart.promotionCode || '')}" placeholder="Nhập mã KM (VD: GIAM10)…" style="flex:1;height:40px;padding:0 10px;border:1px solid #d1d5db;border-radius:8px;text-transform:uppercase">
                        ${action('apply-promo-code', 'Áp dụng', 'check', 'small primary', posCart.items.length ? '' : 'disabled title="Thêm sản phẩm vào giỏ trước"')}
                        ${posCart.appliedPromotion ? action('remove-promo', 'Bỏ', 'close', 'small') : ''}
                      </div>
                      ${
                        activePromos.length
                          ? `<div class="voucher-list mt8">${activePromos
                              .map((pr) => {
                                const eligible = t.subtotal >= Number(pr.minOrderAmount || 0);
                                const isSelected = posCart.appliedPromotion?.code === pr.code;
                                const labelVal =
                                  pr.discountType === 'PERCENT'
                                    ? `-${pr.discountValue}%${pr.maxDiscount ? ` (max ${money(pr.maxDiscount)})` : ''}`
                                    : `-${money(pr.discountValue)}`;
                                return `<div class="voucher-ticket ${isSelected ? 'selected' : ''} ${eligible ? 'eligible' : 'locked'}">
                                  <div class="ticket-header">
                                    <strong class="ticket-code">${e(pr.code)}</strong>
                                    <span class="ticket-value">${labelVal}</span>
                                  </div>
                                  <div class="ticket-desc">${e(pr.name)} · Còn ${number(pr.remainingUses)} lượt</div>
                                  <div class="ticket-footer">
                                    ${
                                      isSelected
                                        ? '<button type="button" class="ticket-btn remove" data-action="remove-promo">Đang áp dụng (Bỏ)</button>'
                                        : eligible && posCart.items.length
                                          ? `<button type="button" class="ticket-btn apply" data-action="apply-promo-pick" data-code="${e(pr.code)}">Áp dụng KM</button>`
                                          : `<span class="ticket-needed">Đơn từ ${money(pr.minOrderAmount)}</span>`
                                    }
                                  </div>
                                </div>`;
                              })
                              .join('')}</div>`
                          : '<div class="sub mt8">Chưa có chương trình KM đang diễn ra.</div>'
                      }
                      ${
                        posCart.appliedPromotion && t.promoValid
                          ? `<div class="applied-tag green mt8"><span>Đang dùng KM <strong>${e(posCart.appliedPromotion.code)}</strong>:</span><strong>−${money(t.invoiceDiscount)}</strong></div>`
                          : t.promoHint
                            ? `<div class="error-text mt8" role="alert">${e(t.promoHint)}</div>`
                            : ''
                      }
                    </div>`
                  : '<div class="sub mt8">Hóa đơn không áp dụng giảm giá cấp hóa đơn. Chọn <em>Mã Voucher</em> hoặc <em>Chương trình KM</em> (không cộng dồn).</div>'
            }
          </div>

          ${
            t.loyaltyEnabled && t.activeCustomer && store.hasPermission('LOYALTY_VIEW')
              ? `<div class="promo-section mt8" id="pos-loyalty-box">
                  <div class="between">
                    <span class="section-label">${icon('tag')} Điểm thưởng: <strong>${number(t.customerPoints)} điểm</strong> (${money(t.customerPoints * t.pointValue)})</span>
                    <small class="sub">Tối thiểu ${number(t.minRedeemPoints)}đ · Tối đa ${number(t.maxRedeemablePoints)}đ</small>
                  </div>
                  <div class="row gap8 mt8">
                    <input id="pos-redeem-points" data-input="pos-redeem-points" type="number" min="0" max="${Math.max(0, t.customerPoints)}" step="1" value="${Number(posCart.redeemPoints || 0)}" aria-label="Số điểm muốn đổi" placeholder="Nhập số điểm đổi…" style="flex:1;height:36px;padding:0 10px;border:1px solid #d1d5db;border-radius:8px;text-align:right">
                    ${action('pos-redeem-max', 'Dùng tối đa', '', 'small primary', t.maxRedeemablePoints >= t.minRedeemPoints ? '' : 'disabled title="Chưa đủ điều kiện đổi điểm tối thiểu"')}
                    ${Number(posCart.redeemPoints || 0) > 0 ? action('pos-redeem-clear', 'Bỏ', 'close', 'small') : ''}
                  </div>
                  ${
                    t.pointsDiscount > 0
                      ? `<div class="applied-tag green mt8"><span>Đang quy đổi <strong>${number(t.redeemPoints)} điểm</strong> (giảm trước VAT):</span><strong>−${money(t.pointsDiscount)}</strong></div>`
                      : !t.pointsValid && t.pointsHint
                        ? `<div class="error-text mt8" role="alert">${e(t.pointsHint)}</div>`
                        : ''
                  }
                </div>`
              : ''
          }

          ${
            discountApprovalRequired
              ? `<div class="note red mt8" role="alert"><strong>Vượt hạn mức giảm giá Thu ngân (${t.maxCashierPct}%)</strong> ${action('supervisor-override', 'Phê duyệt Quản lý (PIN)', 'lock', 'small')}</div>`
              : ''
          }

          <div class="mt16">
            ${field('Ghi chú hóa đơn', 'cart-note', posCart.note || '', 'text', 'id="cart-note" placeholder="Ghi chú giao hàng / xuất hóa đơn…"')}
          </div>
        </div>
        <div class="cart-pinned-footer">
          <div class="cart-summary">
            <div class="between"><span>Tạm tính${t.totalLineDiscount > 0 ? ` (đã giảm dòng ${money(t.totalLineDiscount)})` : ''}</span><span class="money">${money(t.subtotal)}</span></div>
            ${t.invoiceDiscount > 0 ? `<div class="between positive"><span>Giảm hóa đơn${t.discountLabel ? ` (${e(t.discountLabel)})` : ''}</span><span class="money">−${money(t.invoiceDiscount)}</span></div>` : ''}
            ${t.pointsDiscount > 0 ? `<div class="between positive"><span>Quy đổi điểm (${number(t.redeemPoints)}đ)</span><span class="money">−${money(t.pointsDiscount)}</span></div>` : ''}
            ${taxBreakdownRows(t.taxBreakdown)}
            ${t.activeCustomer && t.loyaltyEnabled ? `<div class="between"><span>Điểm tích dự kiến</span><strong class="positive">+${number(t.pointsEarned)} điểm</strong></div>` : ''}
          </div>

          <div class="cart-total between">
            <span>Tổng thanh toán</span>
            <span class="money">${money(t.totalAmount)}</span>
          </div>

          ${
            posCart.items.length && !discountApprovalRequired && shift
              ? `<div class="pos-quick-tender" aria-label="Gợi ý tiền mặt nhận nhanh">
                  <span class="pos-quick-tender-label">Tiền mặt nhanh:</span>
                  <button type="button" class="pos-tender-chip" data-action="pos-quick-cash-checkout" data-amount="${t.totalAmount}">Đủ ${money(t.totalAmount)}</button>
                  ${quickCashTenders.map((amt) => `<button type="button" class="pos-tender-chip" data-action="pos-quick-cash-checkout" data-amount="${amt}">${money(amt)}</button>`).join('')}
                </div>`
              : ''
          }

          <div class="cart-actions">
            ${action('hold', 'Lưu đơn <kbd class="kbd-hint">F4</kbd>', 'save', '', posCart.items.length ? '' : 'disabled title="Chưa có sản phẩm trong giỏ"')}
            ${action(
              'checkout',
              'Thanh toán <kbd class="kbd-hint">F8</kbd>',
              'card',
              'teal',
              posCart.items.length && !discountApprovalRequired
                ? ''
                : `disabled title="${t.hasLineDiscountViolation ? 'Vượt hạn mức giảm giá Thu ngân' : 'Vui lòng chọn ít nhất 1 sản phẩm'}"`,
            )}
          </div>
          <div class="cart-notice">${icon('shield')} Thanh toán nguyên tử · Xuất lô FEFO · Giữ giỏ khi lỗi mạng/503</div>
        </div>
        <div class="held-banner">
          <span>${posHeldOrders.length} đơn tạm đang giữ</span>
          ${action('held-orders', 'Mở danh sách →', '', 'ghost small')}
        </div>
      </section>
    </div>`
  );
}

function addCart(productId, delta = 1, unitCode, replaceUnit = false) {
  const p = (apiState.products || []).find((x) => x.id === productId && x.status === 'DangKinhDoanh');
  if (!p) throw new Error('Sản phẩm không tồn tại hoặc đã ngừng kinh doanh (BR-03).');
  const existing = posCart.items.find((i) => i.productId === p.id);
  const code = unitCode ?? existing?.unitCode ?? '';
  const selectedUnit = code ? p.productUnits?.find((unit) => unit.unitCode === code && unit.active) : null;
  if (code && !selectedUnit) throw new Error('Quy cách này đã ngừng sử dụng.');
  if (existing && code !== (existing.unitCode || '') && !replaceUnit) {
    throw new Error('Vui lòng chọn quy cách trên dòng hàng trước khi thêm số lượng.');
  }
  const conversionFactor = selectedUnit?.conversionFactor ?? 1;
  const available = Math.floor((Number(p.stockQty) || 0) / conversionFactor);
  if (available <= 0) throw new Error(`Sản phẩm "${p.name}" đã hết hàng — cấm xuất âm kho (BR-03).`);

  const nextQty = replaceUnit ? 1 : (existing?.qty || 0) + delta;
  if (nextQty > available) {
    throw new Error(`"${p.name}" chỉ còn tồn ${available} ${p.unitName} — cấm xuất âm kho (BR-03).`);
  }
  if (nextQty <= 0) {
    posCart.items = posCart.items.filter((i) => i.productId !== p.id);
  } else if (existing) {
    existing.qty = nextQty;
    existing.salePrice = Number(selectedUnit?.salePrice ?? p.salePrice);
    existing.unitName = selectedUnit?.unitName ?? p.unitName;
    existing.unitCode = code;
    existing.conversionFactor = conversionFactor;
    if (replaceUnit) existing.lineDiscount = 0;
    existing.maxStock = available;
  } else {
    posCart.items.push({
      productId: p.id,
      sku: p.sku,
      barcode: p.barcode,
      categoryCode: p.categoryCode || '',
      name: p.name,
      unitName: selectedUnit?.unitName ?? p.unitName,
      unitCode: code,
      conversionFactor,
      salePrice: Number(selectedUnit?.salePrice ?? p.salePrice),
      qty: nextQty,
      lineDiscount: 0,
      maxStock: available,
      imageUrl: p.imageUrl,
    });
  }
  posCart.promoError = '';
  posCart.voucherError = '';
  render();
  schedulePosDiscountRevalidation();
}

let __posRevalTimer = null;
function schedulePosDiscountRevalidation() {
  clearTimeout(__posRevalTimer);
  if (!posCart.items.length) {
    posCart.appliedPromotion = null;
    posCart.promoPreview = null;
    posCart.appliedVoucher = null;
    return;
  }
  const hasActivePromo = posCart.discountMode === 'PROMO' && posCart.appliedPromotion?.code;
  const hasActiveVoucher = posCart.discountMode === 'VOUCHER' && posCart.appliedVoucher?.code;
  if (!hasActivePromo && !hasActiveVoucher) return;
  if (posIsOffline()) return;
  __posRevalTimer = setTimeout(async () => {
    const t = computePosCartPricing();
    if (posCart.discountMode === 'PROMO' && posCart.appliedPromotion?.code) {
      const code = posCart.appliedPromotion.code;
      try {
        const cartItems = (posCart.items || []).map((i) => ({
          productId: i.productId,
          qty: Number(i.qty),
          unitCode: i.unitCode,
          lineDiscount: Math.max(0, Math.round(Number(i.lineDiscount || 0))),
        }));
        const res = await api.validatePromotion(code, t.subtotal, cartItems);
        posCart.appliedPromotion = res.promotion;
        posCart.promoPreview = {
          code: res.promotion.code,
          eligibleSubtotal: Number(res.eligibleSubtotal ?? res.subtotal) || 0,
          eligibleByProduct: res.eligibleByProduct || {},
          discountAmount: Number(res.discountAmount) || 0,
          totalAmount: Number(res.totalAmount) || 0,
        };
        posCart.promoError = '';
      } catch (err) {
        posCart.promoPreview = null;
        posCart.promoError = err.message;
      }
      render();
    } else if (posCart.discountMode === 'VOUCHER' && posCart.appliedVoucher?.code) {
      const code = posCart.appliedVoucher.code;
      try {
        const res = await api.validateVoucher(code, t.subtotal, posCart.customerId || null);
        posCart.appliedVoucher = res.voucher;
        posCart.voucherError = '';
      } catch (err) {
        posCart.voucherError = err.message;
      }
      render();
    }
  }, 260);
}

function setPosDiscountMode(mode) {
  const valid = ['NONE', 'VOUCHER', 'PROMO'].includes(mode) ? mode : 'NONE';
  posCart.discountMode = valid;
  if (valid !== 'PROMO') {
    posCart.promotionCode = '';
    posCart.appliedPromotion = null;
    posCart.promoError = '';
  }
  if (valid !== 'VOUCHER') {
    posCart.voucherCode = '';
    posCart.appliedVoucher = null;
    posCart.voucherError = '';
  }
  render();
}

async function applyPosPromoCode(code) {
  const cleanCode = String(code || '').trim().toUpperCase();
  posCart.discountMode = 'PROMO';
  posCart.voucherCode = '';
  posCart.appliedVoucher = null;
  posCart.voucherError = '';
  if (!cleanCode) {
    posCart.promotionCode = '';
    posCart.appliedPromotion = null;
    posCart.promoError = '';
    render();
    return;
  }
  const t = computePosCartPricing();
  if (!posCart.items.length) {
    throw new Error('Vui lòng thêm sản phẩm vào giỏ trước khi áp dụng khuyến mãi.');
  }
  try {
    if (posIsOffline()) {
      const promo = findOfflineDiscount(apiState.activePromotions, cleanCode);
      if (promo.scope === 'NEAR_EXPIRY') throw new Error('Khuyến mãi theo hạn lô cần kiểm tra trực tuyến.');
      posCart.promotionCode = promo.code;
      posCart.appliedPromotion = promo;
      posCart.promoPreview = null;
      posCart.promoError = '';
      render();
      return;
    }
    const cartItems = (posCart.items || []).map((i) => ({
      productId: i.productId,
      qty: Number(i.qty),
      unitCode: i.unitCode,
      lineDiscount: Math.max(0, Math.round(Number(i.lineDiscount || 0))),
    }));
    const res = await api.validatePromotion(cleanCode, t.subtotal, cartItems);
    posCart.promotionCode = res.promotion.code;
    posCart.appliedPromotion = res.promotion;
    posCart.promoPreview = {
      code: res.promotion.code,
      eligibleSubtotal: Number(res.eligibleSubtotal ?? res.subtotal) || 0,
          eligibleByProduct: res.eligibleByProduct || {},
      discountAmount: Number(res.discountAmount) || 0,
      totalAmount: Number(res.totalAmount) || 0,
    };
    posCart.promoError = '';
    render();
    notify(`Áp dụng KM ${res.promotion.code} thành công (−${money(res.discountAmount)}).`);
  } catch (err) {
    posCart.promotionCode = cleanCode;
    posCart.appliedPromotion = null;
    posCart.promoPreview = null;
    posCart.promoError = err.message;
    render();
    notify(err.message, true);
  }
}

async function applyPosVoucherCode(code) {
  const cleanCode = String(code || '').trim().toUpperCase();
  posCart.discountMode = 'VOUCHER';
  posCart.promotionCode = '';
  posCart.appliedPromotion = null;
  posCart.promoError = '';
  if (!cleanCode) {
    posCart.voucherCode = '';
    posCart.appliedVoucher = null;
    posCart.voucherError = '';
    render();
    return;
  }
  const t = computePosCartPricing();
  if (!posCart.items.length) {
    throw new Error('Vui lòng thêm sản phẩm vào giỏ trước khi áp dụng mã Voucher.');
  }
  try {
    if (posIsOffline()) {
      const voucher = findOfflineDiscount(apiState.activeVouchers, cleanCode);
      posCart.voucherCode = voucher.code;
      posCart.appliedVoucher = voucher;
      posCart.voucherError = '';
      render();
      return;
    }
    const res = await api.validateVoucher(cleanCode, t.subtotal, posCart.customerId || null);
    posCart.voucherCode = res.voucher.code;
    posCart.appliedVoucher = res.voucher;
    posCart.voucherError = '';
    render();
    notify(`Áp dụng Voucher ${res.voucher.code} thành công (−${money(res.discountAmount)}).`);
  } catch (err) {
    posCart.voucherCode = cleanCode;
    posCart.appliedVoucher = null;
    posCart.voucherError = err.message;
    render();
    notify(err.message, true);
  }
}

function openShiftModal() {
  modalContext = { type: 'shift-open' };
  showModal(
    'Mở ca bán hàng (Cashier Shift)',
    `<form id="shift-open-form">
      <div class="modal-content stack">
        <div class="note">
          Khai báo số tiền mặt đầu ca trong két thu ngân. Hệ thống tự động cộng dồn doanh thu tiền mặt, hoàn tiền mặt và đối soát cuối ca.
        </div>
        ${field('Tiền mặt đầu ca trong két (₫) (*)', 'openingCash', 1000000, 'number', 'required min="0" step="1"')}
        ${textField('Ghi chú mở ca', 'note', 'Bàn giao tiền lẻ đầu ca')}
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn primary" type="submit">${icon('unlock')}Mở ca ngay</button>
      </div>
    </form>`,
  );
}

function activeDiscountOverride() {
  const approval = posCart.supervisorOverride;
  return approval && Date.parse(approval.expiresAt) > Date.now() ? approval.token : '';
}

function supervisorFields() {
  return `${field('Tài khoản quản lý', 'supervisorUsername', '', 'text', 'required autocomplete="off" maxlength="64"')}
    ${field('PIN quản lý', 'pin', '', 'password', 'required inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="off"')}`;
}

function supervisorModal(setup) {
  modalContext = { type: setup ? 'supervisor-pin' : 'supervisor-override' };
  showModal(setup ? 'Thiết lập PIN quản lý' : 'Phê duyệt Quản lý (PIN)',
    `<form id="${setup ? 'supervisor-pin-form' : 'supervisor-override-form'}">
      <div class="modal-content stack">${setup
        ? field('Mật khẩu hiện tại', 'currentPassword', '', 'password', 'required autocomplete="current-password"') +
          field('PIN mới (4–6 số)', 'pin', '', 'password', 'required inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="new-password"')
        : supervisorFields()}
        ${formError()}
      </div>
      <div class="modal-footer">${action('close-modal', 'Hủy')}<button type="submit" class="btn primary">Xác nhận</button></div>
    </form>`);
}

function shiftCashMovementModal() {
  if (!apiState.currentShift) throw new Error('Vui lòng mở ca bán hàng.');
  modalContext = { type: 'shift-cash-movement', id: apiState.currentShift.id };
  showModal('Giao dịch két tiền', `<form id="shift-cash-movement-form">
    <div class="modal-content stack">
      ${selectField('Loại giao dịch', 'type', [['PAID_IN', 'Nộp tiền vào két'], ['CASH_DROP', 'Chuyển tiền khỏi két'], ['PAID_OUT', 'Chi tiền từ két']], 'PAID_IN')}
      ${field('Số tiền (₫)', 'amount', '', 'number', 'required step="1" min="1"')}
      ${field('Lý do', 'reason', '', 'text', 'required minlength="3" maxlength="300"')}
      <fieldset class="stack" data-movement-supervisor hidden disabled>${supervisorFields()}</fieldset>
      ${formError()}
    </div>
    <div class="modal-footer">${action('close-modal', 'Hủy')}<button class="btn primary" type="submit">Ghi giao dịch</button></div>
  </form>`);
  const form = $('#shift-cash-movement-form');
  const type = form.elements.namedItem('type');
  type.addEventListener('change', () => {
    const fields = form.querySelector('[data-movement-supervisor]');
    fields.hidden = fields.disabled = type.value === 'PAID_IN';
  });
}

const POS_EXCEPTION_LABELS = {
  LINE_VOID: 'Bỏ dòng hàng', CART_CLEAR: 'Xóa giỏ hàng',
  RECEIPT_REPRINT: 'In lại hóa đơn', OVERRIDE_DENIED: 'PIN bị từ chối',
};

function posExceptionsModal() {
  modalContext = { type: 'pos-exceptions' };
  showModal('Nhật ký ngoại lệ POS', `<form id="pos-exceptions-form">
    <div class="modal-content stack">
      <div class="grid two">
        ${selectField('Loại ngoại lệ', 'type', [['', 'Tất cả'], ...Object.entries(POS_EXCEPTION_LABELS)], '')}
        ${field('Mã nhân viên', 'actorId', '')}
        ${field('Từ ngày', 'from', '', 'date')}
        ${field('Đến ngày', 'to', '', 'date')}
      </div>
      <button type="submit" class="btn primary">Lọc nhật ký</button>
      <div id="pos-exceptions-list" aria-live="polite"></div>${formError()}
    </div>
    <div class="modal-footer">${action('close-modal', 'Đóng')}</div>
  </form>`, true);
  $('#pos-exceptions-form').requestSubmit();
}

function renderPosExceptions(items) {
  return table(['Thời gian', 'Loại', 'Nhân viên', 'Ca', 'Sản phẩm / hóa đơn'], items.map((item) => `<tr>
    <td>${date(item.created_at)}</td><td>${e(POS_EXCEPTION_LABELS[item.type])}</td>
    <td>${e(item.actor_name || item.actor_id)}</td><td>${e(item.shift_id || '—')}</td>
    <td>${e(item.order_id || item.product_id || item.action || '—')}</td></tr>`), 'Chưa có ngoại lệ POS.');
}

async function closeShiftModal() {
  try {
    const res = await api.getCurrentShift();
    const s = res.shift;
    apiState.currentShift = s || null;
    if (!s) {
      notify('Hiện không có ca bán hàng nào đang mở.', true);
      render();
      return;
    }
    const isBlind = Boolean(s.blindMode);
    const expected = isBlind ? null : Number(s.expectedCash ?? s.openingCash ?? 0);
    modalContext = { type: 'shift-close', id: s.id, expectedCash: expected, blindMode: isBlind };
    showModal(
      `Chốt ca & Đối soát két · ${e(s.id)}`,
      `<form id="shift-close-form">
        <div class="modal-content stack">
          ${
            isBlind
              ? `<div class="note yellow">
                  <strong>Chế độ đếm mù cuối ca (Blind Shift Close):</strong> Hệ thống ẩn số tiền dự kiến trong két. Vui lòng tự kiểm đếm toàn bộ tiền mặt thực tế và nhập chính xác vào ô bên dưới; hệ thống sẽ tự đối chiếu chênh lệch sau khi chốt ca.
                </div>
                <div class="detail-grid">
                  <div><small>Thu ngân mở ca</small><strong>${e(s.cashierName || store.user?.fullName || '')}</strong></div>
                  <div><small>Thời gian mở ca</small><strong>${date(s.openedAt)}</strong></div>
                  <div><small>Tiền mặt đầu ca</small><strong class="money">${money(s.openingCash)}</strong></div>
                  <div><small>Số hóa đơn trong ca</small><strong>${number(s.orderCount || 0)} đơn</strong></div>
                </div>`
              : `<div class="detail-grid">
                  <div><small>Thu ngân mở ca</small><strong>${e(s.cashierName || store.user?.fullName || '')}</strong></div>
                  <div><small>Thời gian mở ca</small><strong>${date(s.openedAt)}</strong></div>
                  <div><small>Tiền mặt đầu ca</small><strong class="money">${money(s.openingCash)}</strong></div>
                  <div><small>Số hóa đơn trong ca</small><strong>${number(s.orderCount || 0)} đơn</strong></div>
                  <div><small>Thu tiền mặt</small><strong class="money positive">+${money(s.cashSales || 0)}</strong></div>
                  <div><small>Chi hoàn tiền mặt</small><strong class="money negative">−${money(s.cashRefunds || 0)}</strong></div>
                  <div><small>Nộp thêm vào két</small><strong class="money positive">+${money(s.paidIn || 0)}</strong></div>
                  <div><small>Chi tiền từ két</small><strong class="money negative">−${money(s.paidOut || 0)}</strong></div>
                  <div><small>Chuyển tiền khỏi két</small><strong class="money negative">−${money(s.cashDrop || 0)}</strong></div>
                  <div><small>Thanh toán VietQR / Thẻ</small><strong class="money">${money(s.nonCashSales || 0)}</strong></div>
                  <div><small>Tiền mặt dự kiến trong két</small><strong class="money" style="font-size:16px;color:#0f766e">${money(expected)}</strong></div>
                </div>`
          }
          ${field('Tiền mặt thực đếm cuối ca (₫) (*)', 'actualCash', isBlind ? '' : expected, 'number', 'id="shift-actual-cash" required min="0" step="1" placeholder="Nhập đúng số tiền mặt thực đếm trong két…"')}
          ${
            isBlind
              ? '<div id="shift-variance-box" class="note">Nếu số thực đếm có chênh lệch so với hệ thống, bạn sẽ cần nhập ghi chú giải trình tối thiểu 3 ký tự.</div>'
              : '<div id="shift-variance-box" class="note green">Chênh lệch két: <strong>0 ₫ (Khớp 100%)</strong></div>'
          }
          <label class="field full">
            <span>Ghi chú chốt ca / Giải trình chênh lệch <span id="shift-note-req"></span></span>
            <textarea id="shift-close-note" name="note" placeholder="Nhập ghi chú bàn giao ca (bắt buộc nếu phát sinh chênh lệch tiền mặt)…"></textarea>
          </label>
          ${formError()}
        </div>
        <div class="modal-footer">
          ${action('close-modal', 'Hủy')}
          <button class="btn primary" type="submit">${icon('lock')}Xác nhận chốt ca</button>
        </div>
      </form>`,
      true,
    );
  } catch (err) {
    notify(err.message, true);
  }
}

function updateShiftVariancePreview() {
  if (modalContext?.blindMode) return;
  const input = $('#shift-actual-cash');
  const box = $('#shift-variance-box');
  const noteEl = $('#shift-close-note');
  const reqEl = $('#shift-note-req');
  if (!input || !box) return;
  const expected = Number(modalContext.expectedCash || 0);
  const actual = Number(input.value || 0);
  const diff = actual - expected;
  if (diff === 0) {
    box.className = 'note green';
    box.innerHTML = 'Chênh lệch két: <strong>0 ₫ (Khớp 100%)</strong>';
    if (noteEl) noteEl.required = false;
    if (reqEl) reqEl.textContent = '';
  } else {
    box.className = diff < 0 ? 'note red' : 'note yellow';
    box.innerHTML = `Chênh lệch két: <strong>${diff > 0 ? '+' : ''}${money(diff)}</strong> — Bắt buộc nhập ghi chú giải trình trước khi chốt ca.`;
    if (noteEl) noteEl.required = true;
    if (reqEl) reqEl.textContent = '(*)';
  }
}

function resetPosCart() {
  posCart = {
    items: [],
    customerId: '',
    discountMode: 'NONE',
    promotionCode: '',
    appliedPromotion: null,
    promoPreview: null,
    promoError: '',
    voucherCode: '',
    appliedVoucher: null,
    voucherError: '',
    redeemPoints: 0,
    note: '',
    checkoutAttempt: null,
  };
  customerSearchState.query = '';
  customerSearchState.customerId = '';
  customerSearchState.searching = false;
}

function getHeldOrdersStorageKey(uid = store?.user?.id) {
  if (!uid) return '';
  const scope = activeBranchContext;
  return `rf_pos_held_orders_${uid}${scope && (scope.branchId !== 'CN01' || scope.registerId !== 'POS-01')
    ? `:${scope.branchId}:${scope.registerId}` : ''}`;
}

function clearHeldOrdersStorage(token = '') {
  posHeldOrders = [];
  try {
    sessionStorage.removeItem('rf_pos_held_orders');
    let uid = store?.user?.id;
    if (!uid && token) {
      // A session may expire during bootstrap, before the authenticated user is loaded.
      // The token subject is only used to remove browser storage for that user.
      const payload = atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
      uid = JSON.parse(new TextDecoder().decode(Uint8Array.from(payload, (char) => char.charCodeAt(0)))).sub;
    }
    if (uid) {
      const key = `rf_pos_held_orders_${uid}`;
      for (const name of Object.keys(sessionStorage)) {
        if (name === key || name.startsWith(key + ':')) sessionStorage.removeItem(name);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function persistHeldOrders() {
  try {
    const key = getHeldOrdersStorageKey();
    if (!key) return;
    sessionStorage.setItem(key, JSON.stringify(posHeldOrders || []));
  } catch {
    // ignore storage quota errors
  }
}

function restoreHeldOrdersFromStorage() {
  posHeldOrders = [];
  try {
    const key = getHeldOrdersStorageKey();
    if (!key) return;
    const raw = sessionStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) posHeldOrders = parsed.slice(0, 5);
    }
  } catch {
    // ignore corrupted sessionStorage
  }
}

function holdCurrentPosOrder() {
  if (!posCart.items.length) throw new Error('Giỏ hàng trống, không thể lưu đơn tạm.');
  if (posHeldOrders.length >= 5) throw new Error('Chỉ được giữ tối đa 5 đơn tạm cùng lúc.');
  posHeldOrders.unshift({
    id: `TAM-${String(Date.now()).slice(-5)}`,
    time: new Date().toISOString(),
    cart: JSON.parse(JSON.stringify(posCart)),
  });
  persistHeldOrders();
  resetPosCart();
  render();
}

function heldModal() {
  showModal(
    'Đơn hàng lưu tạm',
    `<div class="modal-content stack">${
      posHeldOrders.length
        ? posHeldOrders
            .map((h) => {
              const qty = h.cart.items.reduce((s, i) => s + i.qty, 0);
              const sub = h.cart.items.reduce((s, i) => s + i.qty * i.salePrice, 0);
              return `<div class="panel" style="padding:15px">
                <div class="between">
                  <div>
                    <h3>${e(h.id)}</h3>
                    <p class="sub">${date(h.time)} · ${number(qty)} sản phẩm</p>
                  </div>
                  <strong class="money">${money(sub)}</strong>
                </div>
                <p class="sub">${e(h.cart.items.map((i) => `${i.name} ×${i.qty}`).join(', '))}</p>
                <div class="row mt16">
                  ${action('restore-held', 'Tiếp tục bán', 'cart', 'primary small', `data-id="${e(h.id)}"`)}
                  ${action('delete-held', 'Xóa đơn', 'trash', 'danger small', `data-id="${e(h.id)}"`)}
                </div>
              </div>`;
            })
            .join('')
        : empty('Chưa có đơn tạm', 'Lưu đơn từ màn hình POS để xử lý sau.', 'clock')
    }</div>
    <div class="modal-footer">${action('close-modal', 'Đóng')}</div>`,
  );
}
