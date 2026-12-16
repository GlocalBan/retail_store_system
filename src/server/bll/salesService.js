'use strict';
const { computeWeightedAverageCost } = require('../../domain/inventoryCost');
const { runSqliteSteps } = require('../dal/transactionSteps');
const { computeLines, summarizeTax } = require('../../domain/retailPricing.js');
const { withTransaction } = require('../dal/database.js');
const {
  NghiepVuException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  assertRule,
} = require('./errors.js');

const PROMO_STATUS_LABELS = {
  SapDienRa: 'Sắp diễn ra',
  DangDienRa: 'Đang diễn ra',
  TamDung: 'Tạm dừng',
  KetThuc: 'Đã kết thúc',
  DaHuy: 'Đã hủy',
};

const ORDER_STATUS_LABELS = {
  DaThanhToan: 'Đã thanh toán',
  TraMotPhan: 'Có hàng hoàn trả',
  DaHoanTra: 'Đã hoàn trả',
  DaHuy: 'Đã hủy',
};

const RETURN_STATUS_LABELS = {
  ChoDuyet: 'Chờ duyệt hoàn trả',
  DaXacNhan: 'Đã xác nhận hoàn tiền',
  TuChoi: 'Đã từ chối',
};

const PAYMENT_METHOD_LABELS = {
  CASH: 'Tiền mặt',
  VIETQR: 'Chuyển khoản / VietQR',
  CARD: 'Thẻ ngân hàng',
  SPLIT: 'Thanh toán kết hợp',
};

function resolveCheckoutIdempotencyKey(bodyKey, requestKey) {
  const bodyValue = String(bodyKey ?? '').trim();
  const requestValue = String(requestKey ?? '').trim();
  assertRule(!bodyValue || !requestValue || bodyValue === requestValue,
    'Khóa Idempotency-Key trong header và nội dung thanh toán không trùng khớp.',
    409, 'IDEMPOTENCY_KEY_MISMATCH');
  return (requestValue || bodyValue).slice(0, 128) || null;
}

function normalizeSplitPayments(input) {
  assertRule(Array.isArray(input) && input.length >= 2 && input.length <= 3,
    'Thanh toán kết hợp cần từ 2 đến 3 phương thức.', 400, 'INVALID_PAYMENT_LEGS');
  const methods = new Set();
  const references = new Set();
  return input.map((leg) => {
    const method = String(leg?.method || '').trim().toUpperCase();
    assertRule(['CASH', 'VIETQR', 'CARD'].includes(method) && !methods.has(method),
      'Phương thức thanh toán không hợp lệ hoặc bị trùng.', 400, 'INVALID_PAYMENT_LEGS');
    methods.add(method);
    const amount = parsePositiveInt(leg.amount, 'Số tiền thanh toán');
    if (method === 'CASH') {
      const receivedAmount = parseNonNegativeInt(leg.receivedAmount ?? amount, 'Tiền khách đưa');
      assertRule(receivedAmount >= amount, 'Số tiền mặt khách đưa chưa đủ.', 400, 'PAYMENT_TOTAL_MISMATCH');
      return { method, amount, receivedAmount, changeAmount: receivedAmount - amount, paymentRef: '' };
    }
    const paymentRef = String(leg.paymentRef || '').trim();
    const referenceKey = paymentRef.toLowerCase();
    assertRule(paymentRef.length >= 3 && paymentRef.length <= 100 && !references.has(referenceKey),
      'Mã tham chiếu thanh toán phải có 3–100 ký tự và không được trùng.', 400, 'INVALID_PAYMENT_REF');
    references.add(referenceKey);
    return { method, amount, receivedAmount: amount, changeAmount: 0, paymentRef };
  }).sort((a, b) => ['CASH', 'VIETQR', 'CARD'].indexOf(a.method) - ['CASH', 'VIETQR', 'CARD'].indexOf(b.method));
}

const VOUCHER_STATUS_LABELS = {
  SapDienRa: 'Sắp diễn ra',
  DangDienRa: 'Đang diễn ra',
  TamDung: 'Tạm dừng',
  KetThuc: 'Đã kết thúc',
  DaHuy: 'Đã hủy',
};

const PROMO_SCOPE_LABELS = {
  INVOICE: 'Toàn hóa đơn',
  CATEGORY: 'Theo danh mục',
  PRODUCT: 'Sản phẩm chỉ định',
  NEAR_EXPIRY: 'Hàng cận date (FEFO)',
};

const SHIFT_STATUS_LABELS = {
  DangMo: 'Đang mở ca',
  DaDong: 'Đã chốt ca',
};

function todayYmdVn(nowDate = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(nowDate);
}

function diffDaysYmd(fromYmd, toYmd) {
  if (!fromYmd || !toYmd) return null;
  const [y1, m1, d1] = String(fromYmd).split('-').map(Number);
  const [y2, m2, d2] = String(toYmd).split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

function validateDateRange(fromDate, toDate, labelFrom = 'Từ ngày', labelTo = 'Đến ngày') {
  const isoPattern = /^\d{4}-\d{2}-\d{2}$/;
  if (fromDate && !isoPattern.test(fromDate)) {
    assertRule(false, `Định dạng "${labelFrom}" không hợp lệ (YYYY-MM-DD).`, 400);
  }
  if (toDate && !isoPattern.test(toDate)) {
    assertRule(false, `Định dạng "${labelTo}" không hợp lệ (YYYY-MM-DD).`, 400);
  }
  if (fromDate && toDate && fromDate > toDate) {
    assertRule(false, `Khoảng thời gian không hợp lệ: "${labelFrom}" phải nhỏ hơn hoặc bằng "${labelTo}" (BR-08).`, 400);
  }
}

function parsePositiveInt(value, fieldLabel) {
  const num = Number(value);
  assertRule(
    value !== '' && value !== null && value !== undefined && Number.isSafeInteger(num) && num > 0,
    `${fieldLabel} phải là số nguyên dương lớn hơn 0.`,
    400,
  );
  return num;
}

function parseNonNegativeInt(value, fieldLabel) {
  const num = Number(value);
  assertRule(
    value !== '' && value !== null && value !== undefined && Number.isSafeInteger(num) && num >= 0,
    `${fieldLabel} phải là số nguyên không âm (>= 0).`,
    400,
  );
  return num;
}

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function parseRedeemPoints(value) {
  if (value === undefined || value === null || value === '') return 0;
  assertRule(typeof value !== 'boolean', 'Số điểm đổi phải là số nguyên không âm.', 400);
  if (typeof value === 'string') {
    assertRule(/^\d+$/.test(value.trim()), 'Số điểm đổi phải là số nguyên không âm.', 400);
  }
  const num = Number(value);
  assertRule(
    Number.isSafeInteger(num) && num >= 0 && num <= 1000000,
    'Số điểm đổi phải là số nguyên từ 0 đến 1.000.000.',
    400,
  );
  return num;
}

function parseAdjustDelta(value) {
  assertRule(
    value !== undefined && value !== null && value !== '' && typeof value !== 'boolean',
    'Số điểm điều chỉnh phải là số nguyên khác 0.',
    400,
  );
  if (typeof value === 'string') {
    assertRule(/^-?\d+$/.test(value.trim()), 'Số điểm điều chỉnh phải là số nguyên khác 0.', 400);
  }
  const num = Number(value);
  assertRule(
    Number.isSafeInteger(num) && num !== 0 && Math.abs(num) <= 100000,
    'Số điểm điều chỉnh phải là số nguyên khác 0 và trong khoảng [-100.000, +100.000].',
    400,
  );
  return num;
}

/**
 * BR-04: Tính mức giảm giá khuyến mãi cho hóa đơn (không vượt quá Tạm tính).
 */
function computePromotionDiscount(promotion, subtotal) {
  if (!promotion || subtotal <= 0) return 0;
  const type = promotion.discount_type || promotion.discountType;
  const value = Math.max(0, Number(promotion.discount_value ?? promotion.discountValue) || 0);
  const maxDiscount = Math.max(0, Number(promotion.max_discount ?? promotion.maxDiscount) || 0);
  let raw = 0;
  if (type === 'PERCENT') {
    raw = Math.round((subtotal * value) / 100);
    if (maxDiscount > 0) {
      raw = Math.min(raw, maxDiscount);
    }
  } else {
    raw = Math.round(value);
  }
  return Math.max(0, Math.min(subtotal, raw));
}

/**
 * BR-04: Thứ tự tính tiền hóa đơn bắt buộc:
 * 1. TamTinh = SUM(SoLuong * DonGiaBan - GiamGiaDongHang)
 * 2. GiamGiaHoaDon = KhuyenMai(TamTinh) (<= TamTinh)
 * 3. TienSauGiam = TamTinh - GiamGiaHoaDon
 * 4. ThueVAT = TienSauGiam * TyLeVAT (đọc từ THAM_SO)
 * 5. TongThanhToan = MAX(0, TienSauGiam + ThueVAT)
 */
function calculateOrderPricing({ items = [], promotion = null, pointsDiscount = 0, taxRate = 0 } = {}) {
  const safeTaxRate = Math.max(0, Number(taxRate) || 0);
  let subtotal = 0;
  for (const item of items) {
    const qty = Math.max(0, Number(item.qty) || 0);
    const unitPrice = Math.max(0, Number(item.unitPrice ?? item.unit_price_snapshot) || 0);
    const lineDiscount = Math.max(0, Number(item.lineDiscount ?? item.line_discount) || 0);
    const lineGross = qty * unitPrice;
    const clampedLineDiscount = Math.min(lineGross, lineDiscount);
    subtotal += lineGross - clampedLineDiscount;
  }
  const invoiceDiscount = computePromotionDiscount(promotion, subtotal);
  const afterPromo = Math.max(0, subtotal - invoiceDiscount);
  const safePointsDiscount = Math.max(0, Math.min(afterPromo, Math.round(Number(pointsDiscount) || 0)));
  const afterDiscount = Math.max(0, afterPromo - safePointsDiscount);
  const taxAmount = Math.round((afterDiscount * safeTaxRate) / 100);
  const totalAmount = Math.max(0, afterDiscount + taxAmount);

  return {
    subtotal,
    invoiceDiscount,
    pointsDiscount: safePointsDiscount,
    afterDiscount,
    taxRate: safeTaxRate,
    taxAmount,
    totalAmount,
  };
}

const { resolveProductQuantity } = require('./productQuantities.js');
const { consumeSupervisorOverride } = require('./posControlService.js');
const { currentBranch, currentRegister } = require('../dal/branchScope.js');

function getPromotionWeights(resolvedLines, appliedPromo, promoProductIds, today) {
  const lineBases = resolvedLines.map((l) =>
    Math.max(0, l.lineGross - l.lineDiscount),
  );
  let eligibleWeights = lineBases.map(() => 0);
    const scope = appliedPromo?.scope || 'INVOICE';
    if (scope === 'INVOICE') {
      eligibleWeights = lineBases;
    } else if (scope === 'CATEGORY') {
      eligibleWeights = resolvedLines.map((l, i) =>
        l.product.category_code === appliedPromo.category_code ? lineBases[i] : 0,
      );
    } else if (scope === 'PRODUCT') {
      const pidSet = new Set(promoProductIds || []);
      eligibleWeights = resolvedLines.map((l, i) => (pidSet.has(l.product.id) ? lineBases[i] : 0));
    } else if (scope === 'NEAR_EXPIRY') {
      const pidSet = new Set(promoProductIds || []);
      const maxDays = Number(appliedPromo.near_expiry_days) || 14;
      eligibleWeights = resolvedLines.map((l, i) => {
        if (pidSet.size > 0 && !pidSet.has(l.product.id)) return 0;
        if (appliedPromo.category_code && l.product.category_code !== appliedPromo.category_code) return 0;
        const nearQty = (l.batchDeductions || []).reduce((acc, bd) => {
          if (!bd.expiryDate) return acc;
          const dl = diffDaysYmd(today, bd.expiryDate);
          return dl !== null && dl > 0 && dl <= maxDays ? acc + bd.takeQty : acc;
        }, 0);
        return nearQty > 0 && l.qty > 0 ? Math.round((lineBases[i] * nearQty) / l.qty) : 0;
      });
    } else {
      eligibleWeights = lineBases;
    }

  return eligibleWeights;
}

function allocateCheckoutLineFinancials({
  resolvedLines = [],
  discountMode = 'NONE',
  appliedPromo = null,
  promoProductIds = [],
  today = '',
  invoiceDiscount = 0,
  pointsDiscount = 0,
  defaultRate = 8,
}) {
  const lineBases = resolvedLines.map((l) =>
    Math.max(0, l.lineGross - l.lineDiscount),
  );
  const eligibleWeights = invoiceDiscount > 0 && discountMode !== 'NONE'
    ? getPromotionWeights(resolvedLines, discountMode === 'PROMOTION' ? appliedPromo : null, promoProductIds, today)
    : lineBases;

  return computeLines({
    bases: lineBases,
    promoWeights: eligibleWeights,
    invoiceDiscount,
    pointsDiscount,
    rates: resolvedLines.map(({ product }) => product.tax_rate),
    defaultRate,
  });
}

/**
 * Phân bổ tổng số tiền thực trả (đã gồm giảm giá & VAT) về từng dòng hóa đơn để hoàn trả chính xác đến từng đồng.
 */
function allocateOrderPaidTotals(order) {
  const items = order.items || [];
  if (items.length > 0 && items.every((i) => i.paid_line_total !== null && i.paid_line_total !== undefined)) {
    const map = new Map();
    for (const item of items) {
      map.set(item.product_id, Math.max(0, Number(item.paid_line_total) || 0));
    }
    return map;
  }
  const totalAmount = Math.max(0, Number(order.total_amount) || 0);
  const lineBases = items.map((i) =>
    Math.max(0, Number(i.qty) * Number(i.unit_price_snapshot) - (Number(i.line_discount) || 0)),
  );
  const baseSum = lineBases.reduce((s, v) => s + v, 0);
  const map = new Map();
  let allocated = 0;
  items.forEach((item, idx) => {
    let paid = 0;
    if (idx === items.length - 1) {
      paid = Math.max(0, totalAmount - allocated);
    } else if (baseSum > 0) {
      paid = Math.floor((totalAmount * lineBases[idx]) / baseSum);
    }
    allocated += paid;
    map.set(item.product_id, paid);
  });
  return map;
}

function toPromotionDto(row, productIds = []) {
  const scope = row.scope || 'INVOICE';
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    discountType: row.discount_type,
    discountValue: Number(row.discount_value) || 0,
    minOrderAmount: Number(row.min_order_amount) || 0,
    maxDiscount: Number(row.max_discount) || 0,
    startDate: row.start_date,
    endDate: row.end_date,
    usageLimit: Number(row.usage_limit) || 0,
    usedCount: Number(row.used_count) || 0,
    remainingUses: Math.max(0, (Number(row.usage_limit) || 0) - (Number(row.used_count) || 0)),
    scope,
    scopeLabel: PROMO_SCOPE_LABELS[scope] || scope,
    categoryCode: row.category_code || '',
    nearExpiryDays: Number(row.near_expiry_days) || 14,
    productIds: Array.isArray(productIds) ? productIds : [],
    status: row.status,
    statusLabel: PROMO_STATUS_LABELS[row.status] || row.status,
    createdAt: row.created_at,
  };
}

function toVoucherDto(row) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    discountType: row.discount_type,
    discountValue: Number(row.discount_value) || 0,
    minOrderAmount: Number(row.min_order_amount) || 0,
    maxDiscount: Number(row.max_discount) || 0,
    startDate: row.start_date,
    endDate: row.end_date,
    usageLimit: Number(row.usage_limit) || 0,
    usedCount: Number(row.used_count) || 0,
    remainingUses: Math.max(0, (Number(row.usage_limit) || 0) - (Number(row.used_count) || 0)),
    maxUsesPerCustomer: Number(row.max_uses_per_customer) || 1,
    status: row.status,
    statusLabel: VOUCHER_STATUS_LABELS[row.status] || row.status,
    createdAt: row.created_at,
  };
}

function expectedTill(openingCash, { cashSales, cashRefunds, paidIn = 0, paidOut = 0, cashDrop = 0 }) {
  return openingCash + cashSales + paidIn - cashRefunds - paidOut - cashDrop;
}

function closeShiftAmounts(actor, openingCash, metrics, actualCash, note) {
  const expectedCash = expectedTill(openingCash, metrics);
  const variance = actualCash - expectedCash;

  if (variance !== 0) {
    const varianceMsg =
      actor.role_code === 'CASHIER'
        ? 'Tiền mặt thực đếm cuối ca có chênh lệch so với hệ thống: bắt buộc nhập ghi chú giải trình tối thiểu 3 ký tự trước khi hoàn tất chốt ca.'
        : `Tiền mặt cuối ca lệch ${variance > 0 ? `+${variance.toLocaleString('vi-VN')}` : variance.toLocaleString('vi-VN')} ₫ so với dự kiến (${expectedCash.toLocaleString('vi-VN')} ₫): bắt buộc nhập ghi chú giải trình tối thiểu 3 ký tự.`;
    assertRule(note.length >= 3, varianceMsg, 400);
  }
  return { expectedCash, variance };
}

function toShiftDto(row, liveMetrics = null, { blind = false } = {}) {
  if (!row) return null;
  const openingCash = Number(row.opening_cash) || 0;
  const cashSales = liveMetrics?.cashSales ?? (Number(row.cash_sales) || 0);
  const cashRefunds = liveMetrics?.cashRefunds ?? (Number(row.cash_refunds) || 0);
  const nonCashSales = liveMetrics?.nonCashSales ?? (Number(row.non_cash_sales) || 0);
  const orderCount = liveMetrics?.orderCount ?? (Number(row.order_count) || 0);
  const { paidIn = 0, paidOut = 0, cashDrop = 0 } = liveMetrics || {};
  const expectedCash =
    row.status === 'DangMo' ? expectedTill(openingCash, { cashSales, cashRefunds, paidIn, paidOut, cashDrop })
      : Number(row.expected_cash) || 0;
  const hideExpected = blind && row.status === 'DangMo';
  return {
    id: row.id,
    cashierId: row.cashier_id,
    branchId: row.branch_id,
    registerId: row.register_id,
    cashierName: row.cashier_name || '',
    cashierUsername: row.cashier_username || '',
    openedAt: row.opened_at,
    closedAt: row.closed_at || null,
    openingCash,
    expectedCash: hideExpected ? null : expectedCash,
    actualCash: row.actual_cash !== null && row.actual_cash !== undefined ? Number(row.actual_cash) : null,
    variance: row.variance !== null && row.variance !== undefined ? Number(row.variance) : null,
    cashSales: hideExpected ? null : cashSales,
    cashRefunds: hideExpected ? null : cashRefunds,
    nonCashSales: hideExpected ? null : nonCashSales,
    paidIn,
    paidOut,
    cashDrop,
    totalSales: hideExpected ? null : cashSales + nonCashSales,
    orderCount,
    blindMode: hideExpected,
    status: row.status,
    statusLabel: SHIFT_STATUS_LABELS[row.status] || row.status,
    note: row.note || '',
  };
}

function toCustomerDto(row, pointValue = 1000) {
  const gross = Number(row.gross_spent) || 0;
  const refunded = Number(row.refunded_total) || 0;
  const loyaltyPoints = Number(row.loyalty_points) || 0;
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email || '',
    status: row.status,
    active: row.status === 'HoatDong',
    loyaltyPoints,
    estimatedPointValueVnd: loyaltyPoints * Math.max(0, Number(pointValue) || 0),
    orderCount: Number(row.order_count) || 0,
    netSpent: Math.max(0, gross - refunded),
    createdAt: row.created_at,
  };
}

function toPointTransactionDto(row) {
  return {
    id: row.id,
    customerId: row.customer_id,
    type: row.type,
    deltaPoints: Number(row.delta_points) || 0,
    balanceAfter: Number(row.balance_after) || 0,
    orderId: row.order_id || null,
    returnId: row.return_id || null,
    actorId: row.actor_id || null,
    actorName: row.actor_name || 'Hệ thống',
    note: row.note || '',
    createdAt: row.created_at,
  };
}

function toOrderSummaryDto(row) {
  return {
    id: row.id,
    customerId: row.customer_id || null,
    customerName: row.customer_name || 'Khách lẻ',
    customerPhone: row.customer_phone || '',
    cashierId: row.cashier_id,
    cashierName: row.cashier_name,
    shiftId: row.shift_id || null,
    branchId: row.branch_id,
    registerId: row.register_id,
    discountMode: row.discount_mode || (row.voucher_id ? 'VOUCHER' : row.promotion_id ? 'PROMOTION' : 'NONE'),
    promotionId: row.promotion_id || null,
    promotionCode: row.promotion_code || '',
    promotionName: row.promotion_name || '',
    voucherId: row.voucher_id || null,
    voucherCode: row.voucher_code || '',
    voucherName: row.voucher_name || '',
    subtotal: Number(row.subtotal) || 0,
    invoiceDiscount: Number(row.invoice_discount) || 0,
    pointsRedeemed: Number(row.points_redeemed) || 0,
    pointsDiscount: Number(row.points_discount) || 0,
    pointsEarned: Number(row.points_earned) || 0,
    pointValueSnapshot: Number(row.point_value_snapshot) || 0,
    taxRate: Number(row.tax_rate) || 0,
    taxAmount: Number(row.tax_amount) || 0,
    eInvoice: row.einvoice_status ? {
      series: row.einvoice_series,
      number: row.einvoice_number,
      lookupCode: row.einvoice_lookup_code,
      status: row.einvoice_status,
      issuedAt: row.einvoice_issued_at,
    } : null,
    offlineReceiptId: row.offline_receipt_id || null,
    soldAt: row.offline_sold_at || row.created_at,
    totalAmount: Number(row.total_amount) || 0,
    refundedAmount: Number(row.refunded_amount) || 0,
    pointShortfallDeduction: Number(row.point_shortfall_total) || 0,
    netAmount:
      row.status === 'DaHoanTra'
        ? 0
        : Math.max(
            0,
            (Number(row.total_amount) || 0) -
              (Number(row.refunded_amount) || 0) -
              (Number(row.point_shortfall_total) || 0),
          ),
    paymentMethod: (row.payments?.length ?? row.payment_count) > 1 ? 'SPLIT' : row.payment_method,
    paymentMethodLabel: (row.payments?.length ?? row.payment_count) > 1
      ? PAYMENT_METHOD_LABELS.SPLIT : PAYMENT_METHOD_LABELS[row.payment_method] || row.payment_method,
    cashReceived: Number(row.cash_received) || 0,
    cashChange: Number(row.cash_change) || 0,
    paymentRef: row.payment_ref || '',
    idempotencyKey: row.idempotency_key || null,
    status: row.status,
    statusLabel: ORDER_STATUS_LABELS[row.status] || row.status,
    itemCount: Number(row.item_count) || 0,
    totalQty: Number(row.total_qty) || 0,
    note: row.note || '',
    createdAt: row.created_at,
  };
}

function toOrderDetailDto(row, { canViewCost = false, storeConfig = null, pendingReturnMap = new Map() } = {}) {
  const paidMap = allocateOrderPaidTotals(row);
  const items = (row.items || []).map((i) => {
    const qty = Number(i.qty) || 0;
    const returnedQty = Number(i.returned_qty) || 0;
    const pendingQty = pendingReturnMap.get(i.product_id) || 0;
    const dto = {
      id: i.id,
      productId: i.product_id,
      sku: i.sku,
      barcode: i.barcode,
      productName: i.product_name_snapshot,
      unitName: i.unit_name,
      imageUrl: i.image_url,
      nonReturnable: Number(i.non_returnable) === 1,
      unitPrice: Number(i.unit_price_snapshot) || 0,
      qty,
      lineDiscount: Number(i.line_discount) || 0,
      promoDiscount: Number(i.promo_discount) || 0,
      lineTotal: Math.max(0, (i.sale_unit_qty ? i.sale_unit_qty * i.sale_unit_price : qty * i.unit_price_snapshot) - (Number(i.line_discount) || 0)),
      saleUnit: i.sale_unit_code ? { code: i.sale_unit_code, name: i.sale_unit_name, quantity: i.sale_unit_qty,
        conversionFactor: i.sale_unit_factor, price: i.sale_unit_price } : null,
      paidLineTotal: paidMap.get(i.product_id) || 0,
      taxRate: i.tax_rate ?? null,
      taxCategory: i.tax_category ?? null,
      taxableAmount: i.taxable_amount ?? null,
      taxAmount: i.tax_amount ?? null,
      returnedQty,
      pendingReturnQty: pendingQty,
      returnableQty: Number(i.non_returnable) === 1 ? 0 : Math.max(0, qty - returnedQty - pendingQty),
    };
    if (canViewCost) {
      dto.unitCost = Number(i.unit_cost_snapshot) || 0;
    }
    return dto;
  });

  const taxBreakdown = items.every((item) => item.taxCategory)
    ? summarizeTax(items)
    : [{ taxRate: Number(row.tax_rate) || 0, taxCategory: 'TAXABLE',
      taxableAmount: Number(row.total_amount) - Number(row.tax_amount), taxAmount: Number(row.tax_amount) || 0 }];
  const returns = (row.returns || []).map((r) => {
    const refundAmount = Number(r.refund_amount) || 0;
    const pointShortfallDeduction = Number(r.point_shortfall_deduction) || 0;
    return {
      id: r.id,
      reason: r.reason,
      restock: Boolean(r.restock),
      refundAmount,
      baseRefundAmount: refundAmount + pointShortfallDeduction,
      adjustmentEInvoiceCode: r.adjustment_einvoice_code || null,
      pointsRestored: Number(r.points_restored) || 0,
      pointsClawback: Number(r.points_clawback) || 0,
      pointShortfallDeduction,
      status: r.status,
      statusLabel: RETURN_STATUS_LABELS[r.status] || r.status,
      createdByName: r.created_by_name,
      approvedByName: r.approved_by_name || null,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at || null,
    };
  });

  return {
    ...toOrderSummaryDto(row),
    taxBreakdown,
    payments: (row.payments || []).map((p) => ({
      method: p.method, label: PAYMENT_METHOD_LABELS[p.method], amount: p.amount, paymentRef: p.payment_ref,
      receivedAmount: p.received_amount, changeAmount: p.change_amount,
    })),
    itemCount: items.length,
    totalQty: items.reduce((s, i) => s + i.qty, 0),
    items,
    returns,
    store: storeConfig || undefined,
  };
}

function toReturnSummaryDto(row) {
  return {
    id: row.id,
    orderId: row.order_id,
    customerName: row.customer_name || 'Khách lẻ',
    orderPaymentMethod: row.order_payment_method,
    orderPaymentMethodLabel: PAYMENT_METHOD_LABELS[row.order_payment_method] || row.order_payment_method,
    orderTotalAmount: Number(row.order_total_amount) || 0,
    orderCreatedAt: row.order_created_at,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    approvedBy: row.approved_by || null,
    approvedByName: row.approved_by_name || null,
    refundShiftId: row.refund_shift_id || null,
    cashRefundAmount: row.cash_refund_amount ?? null,
    originalOrderId: row.order_id,
    adjustmentEInvoiceCode: row.adjustment_einvoice_code || null,
    reason: row.reason,
    restock: Boolean(row.restock),
    refundAmount: Number(row.refund_amount) || 0,
    baseRefundAmount: (Number(row.refund_amount) || 0) + (Number(row.point_shortfall_deduction) || 0),
    pointsRestored: Number(row.points_restored) || 0,
    pointsClawback: Number(row.points_clawback) || 0,
    pointShortfallDeduction: Number(row.point_shortfall_deduction) || 0,
    status: row.status,
    statusLabel: RETURN_STATUS_LABELS[row.status] || row.status,
    itemCount: Number(row.item_count) || 0,
    totalQty: Number(row.total_qty) || 0,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at || null,
  };
}

function toReturnDetailDto(row) {
  const items = (row.items || []).map((i) => ({
    id: i.id,
    productId: i.product_id,
    sku: i.sku,
    productName: i.product_name,
    unitName: i.unit_name,
    imageUrl: i.image_url,
    qty: Number(i.qty) || 0,
    unitPriceSnapshot: Number(i.unit_price_snapshot) || 0,
    purchasedQty: Number(i.purchased_qty) || 0,
    refundLineAmount: Number(i.refund_line_amount) || 0,
  }));
  return {
    ...toReturnSummaryDto(row),
    itemCount: items.length,
    totalQty: items.reduce((s, i) => s + i.qty, 0),
    items,
  };
}

class SalesService {
  runOpsTransaction(steps) { return runSqliteSteps(this.db, steps); }

  projectOpsResult(result, project) { return project(result); }

  constructor(db, repos, systemService) {
    this.db = db;
    this.repos = repos;
    this.systemService = systemService;
  }

  _getTaxRate() {
    const row = this.repos.thamSo.findByCode('TyLeVAT');
    const parsed = row ? Number(row.gia_tri) : 8;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 8;
  }

  _getReturnWindowDays() {
    const row = this.repos.thamSo.findByCode('SoNgayChoPhepTraHang');
    const parsed = row ? Number(row.gia_tri) : 7;
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 7;
  }

  _getMaxCashierLineDiscountPct() {
    const row = this.repos.thamSo.findByCode('TyLeGiamGiaDongToiDa');
    const parsed = row ? Number(row.gia_tri) : 10;
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : 10;
  }

  // ─── PROMOTIONS (BR-04) ────────────────────────────────────────────────────

  listPromotions(filters = {}, { activeOnly = false } = {}) {
    const rows = this.repos.promotions.list({
      pagination: filters.pagination,
      search: filters.search || '',
      status: activeOnly ? 'DangDienRa' : filters.status || '',
    });
    const today = todayYmdVn();
    const filtered = activeOnly
      ? rows.filter(
          (p) =>
            p.status === 'DangDienRa' &&
            p.start_date <= today &&
            today <= p.end_date &&
            Number(p.used_count) < Number(p.usage_limit),
        )
      : rows;
    return {
      items: filtered.map((r) => toPromotionDto(r, this.repos.promotions.getProductIds(r.id))),
      summary: this.repos.promotions.getSummary(),
    };
  }

  getNearExpiryPromoSuggestions(days = '') {
    const defaultDays = Number(this.repos.thamSo?.findByCode?.('SoNgayCanhBaoCanDate')?.gia_tri) || 14;
    const maxDays =
      days !== '' && days !== undefined && days !== null
        ? Math.max(1, Math.min(90, Math.round(Number(days) || defaultDays)))
        : defaultDays;
    const today = todayYmdVn();
    const rows = this.repos.batches.findNearExpiryAndExpired({
      maxDays,
      includeExpired: false,
      refDate: today,
    });
    const byProd = new Map();
    for (const r of rows) {
      const daysLeft = diffDaysYmd(today, r.expiry_date);
      if (daysLeft === null || daysLeft <= 0) continue;
      const qty = Number(r.qty_remaining) || 0;
      const unitCost = Number(r.unit_cost) || Number(r.cost_price) || 0;
      if (!byProd.has(r.product_id)) {
        byProd.set(r.product_id, {
          productId: r.product_id,
          sku: r.sku,
          productName: r.product_name,
          categoryCode: r.category_code,
          categoryName: r.category_name,
          unitName: r.unit_name,
          imageUrl: r.image_url,
          thumbUrl: r.thumb_url || '',
          salePrice: Number(r.sale_price) || 0,
          costPrice: unitCost,
          earliestExpiryDate: r.expiry_date,
          minDaysLeft: daysLeft,
          nearExpiryQty: 0,
          atRiskCostValue: 0,
          batches: [],
        });
      }
      const entry = byProd.get(r.product_id);
      entry.nearExpiryQty += qty;
      entry.atRiskCostValue += qty * unitCost;
      if (r.expiry_date < entry.earliestExpiryDate) {
        entry.earliestExpiryDate = r.expiry_date;
        entry.minDaysLeft = daysLeft;
      }
      entry.batches.push({
        batchId: r.id,
        batchCode: r.batch_code,
        expiryDate: r.expiry_date,
        daysLeft,
        qtyRemaining: qty,
      });
    }
    const items = Array.from(byProd.values())
      .map((e) => ({
        ...e,
        suggestedDiscountPct: e.minDaysLeft <= 3 ? 50 : e.minDaysLeft <= 7 ? 35 : 25,
      }))
      .sort((a, b) => a.minDaysLeft - b.minDaysLeft || b.atRiskCostValue - a.atRiskCostValue);
    return {
      maxDays,
      items,
      summary: {
        productCount: items.length,
        totalNearExpiryQty: items.reduce((s, i) => s + i.nearExpiryQty, 0),
        totalAtRiskCostValue: items.reduce((s, i) => s + i.atRiskCostValue, 0),
      },
    };
  }

  _validatePromotionInput(input, existing = null) {
    const code = String(input?.code ?? existing?.code ?? '')
      .trim()
      .toUpperCase();
    const name = String(input?.name ?? existing?.name ?? '').trim();
    const discountType = String(input?.discountType ?? existing?.discount_type ?? 'PERCENT')
      .trim()
      .toUpperCase();
    const status = String(input?.status ?? existing?.status ?? 'DangDienRa').trim();
    const startDate = String(input?.startDate ?? existing?.start_date ?? '').trim();
    const endDate = String(input?.endDate ?? existing?.end_date ?? '').trim();
    const scope = String(input?.scope ?? existing?.scope ?? 'INVOICE')
      .trim()
      .toUpperCase();
    const categoryCode = String(input?.categoryCode ?? existing?.category_code ?? '').trim();
    const nearExpiryDays = parsePositiveInt(
      input?.nearExpiryDays !== undefined ? input.nearExpiryDays : existing?.near_expiry_days ?? 14,
      'Ngưỡng ngày cận date',
    );
    const productIds = Array.isArray(input?.productIds)
      ? [...new Set(input.productIds.map((p) => String(p || '').trim()).filter(Boolean))]
      : undefined;

    assertRule(/^[A-Z0-9_-]{3,30}$/.test(code), 'Mã khuyến mãi chỉ gồm chữ in hoa, số, gạch ngang/dưới (3–30 ký tự).', 400);
    assertRule(name.length >= 3 && name.length <= 160, 'Tên chương trình khuyến mãi phải từ 3 đến 160 ký tự.', 400);
    assertRule(['PERCENT', 'FIXED'].includes(discountType), 'Loại giảm giá phải là PERCENT (%) hoặc FIXED (₫).', 400);
    assertRule(
      ['INVOICE', 'CATEGORY', 'PRODUCT', 'NEAR_EXPIRY'].includes(scope),
      'Phạm vi khuyến mãi không hợp lệ (INVOICE / CATEGORY / PRODUCT / NEAR_EXPIRY).',
      400,
    );
    if (scope === 'CATEGORY') {
      assertRule(categoryCode.length > 0, 'Khuyến mãi theo danh mục bắt buộc chọn mã danh mục.', 400);
    }
    if (scope === 'PRODUCT') {
      const effectivePids =
        productIds !== undefined
          ? productIds
          : existing
            ? this.repos.promotions.getProductIds(existing.id)
            : [];
      assertRule(
        effectivePids.length >= 1,
        'Khuyến mãi theo sản phẩm (PRODUCT) bắt buộc chọn tối thiểu 1 sản phẩm áp dụng.',
        400,
      );
    }
    assertRule(
      ['SapDienRa', 'DangDienRa', 'TamDung', 'KetThuc'].includes(status),
      'Trạng thái khuyến mãi không hợp lệ (SapDienRa / DangDienRa / TamDung / KetThuc).',
      400,
    );

    const discountValue = parseNonNegativeInt(
      input?.discountValue !== undefined ? input.discountValue : existing?.discount_value,
      'Giá trị giảm',
    );
    if (discountType === 'PERCENT') {
      assertRule(discountValue >= 1 && discountValue <= 100, 'Tỷ lệ giảm (%) phải nằm trong khoảng 1 đến 100%.', 400);
    } else {
      assertRule(discountValue >= 1000 || discountValue === 0, 'Số tiền giảm cố định phải >= 0 ₫.', 400);
    }

    const minOrderAmount = parseNonNegativeInt(
      input?.minOrderAmount !== undefined ? input.minOrderAmount : existing?.min_order_amount ?? 0,
      'Giá trị đơn tối thiểu',
    );
    const maxDiscount = parseNonNegativeInt(
      input?.maxDiscount !== undefined ? input.maxDiscount : existing?.max_discount ?? 0,
      'Trần giảm tối đa',
    );
    const usageLimit = parsePositiveInt(
      input?.usageLimit !== undefined ? input.usageLimit : existing?.usage_limit ?? 100,
      'Giới hạn lượt dùng',
    );

    assertRule(/^\d{4}-\d{2}-\d{2}$/.test(startDate), 'Ngày bắt đầu không hợp lệ (YYYY-MM-DD).', 400);
    assertRule(/^\d{4}-\d{2}-\d{2}$/.test(endDate), 'Ngày kết thúc không hợp lệ (YYYY-MM-DD).', 400);
    assertRule(startDate <= endDate, 'Ngày bắt đầu phải nhỏ hơn hoặc bằng Ngày kết thúc (BR-04).', 400);

    if (existing && usageLimit < Number(existing.used_count)) {
      assertRule(
        false,
        `Giới hạn lượt dùng (${usageLimit}) không được nhỏ hơn số lượt đã sử dụng (${existing.used_count}).`,
        400,
      );
    }

    return {
      code,
      name,
      discount_type: discountType,
      discount_value: discountValue,
      min_order_amount: minOrderAmount,
      max_discount: discountType === 'PERCENT' ? maxDiscount : 0,
      start_date: startDate,
      end_date: endDate,
      usage_limit: usageLimit,
      scope,
      category_code: scope === 'CATEGORY' || scope === 'NEAR_EXPIRY' ? categoryCode : '',
      near_expiry_days: Math.min(365, nearExpiryDays),
      product_ids: productIds,
      status,
    };
  }

  createPromotion(actor, input) {
    const clean = this._validatePromotionInput(input);
    const dup = this.repos.promotions.findByCode(clean.code);
    if (dup) {
      throw new ConflictException(`Mã khuyến mãi "${clean.code}" đã tồn tại trong hệ thống.`);
    }

    const created = withTransaction(this.db, () => {
      const promo = this.repos.promotions.create(clean);
      const pids = this.repos.promotions.getProductIds(promo.id);
      this.repos.auditLogs.append({
        actor,
        action: 'PROMOTION_CREATE',
        entityType: 'Promotion',
        entityId: promo.id,
        detail: `Tạo khuyến mãi ${promo.code} (${promo.name} · phạm vi ${promo.scope})`,
        after: toPromotionDto(promo, pids),
      });
      return { promo, pids };
    });
    return toPromotionDto(created.promo, created.pids);
  }

  updatePromotion(actor, id, input) {
    const existing = this.repos.promotions.findById(id);
    if (!existing) throw new NotFoundException(`Không tìm thấy chương trình khuyến mãi "${id}".`);
    const clean = this._validatePromotionInput(input, existing);
    const dup = this.repos.promotions.findByCode(clean.code);
    if (dup && dup.id !== id) {
      throw new ConflictException(`Mã khuyến mãi "${clean.code}" đã được chương trình khác sử dụng.`);
    }

    const updated = withTransaction(this.db, () => {
      const oldPids = this.repos.promotions.getProductIds(id);
      const promo = this.repos.promotions.update(id, clean);
      const newPids = this.repos.promotions.getProductIds(id);
      this.repos.auditLogs.append({
        actor,
        action: 'PROMOTION_UPDATE',
        entityType: 'Promotion',
        entityId: id,
        detail: `Cập nhật khuyến mãi ${promo.code} (${promo.status})`,
        before: toPromotionDto(existing, oldPids),
        after: toPromotionDto(promo, newPids),
      });
      return { promo, pids: newPids };
    });
    return toPromotionDto(updated.promo, updated.pids);
  }

  setPromotionStatus(actor, id, nextStatus) {
    const existing = this.repos.promotions.findById(id);
    if (!existing) throw new NotFoundException(`Không tìm thấy chương trình khuyến mãi "${id}".`);
    const cleanStatus = String(nextStatus || '').trim();
    assertRule(
      ['SapDienRa', 'DangDienRa', 'TamDung', 'KetThuc'].includes(cleanStatus),
      'Trạng thái khuyến mãi không hợp lệ (SapDienRa / DangDienRa / TamDung / KetThuc).',
      400,
    );

    const updated = withTransaction(this.db, () => {
      const promo = this.repos.promotions.update(id, { status: cleanStatus });
      this.repos.auditLogs.append({
        actor,
        action: 'PROMOTION_STATUS',
        entityType: 'Promotion',
        entityId: id,
        detail: `Chuyển trạng thái khuyến mãi ${promo.code}: ${existing.status} → ${cleanStatus}`,
        before: { status: existing.status },
        after: { status: cleanStatus },
      });
      return promo;
    });
    return toPromotionDto(updated, this.repos.promotions.getProductIds(id));
  }

  _resolvePreviewLinesFromItems(rawItems, today) {
    assertRule(Array.isArray(rawItems) && rawItems.length > 0, 'Giỏ hàng không có sản phẩm hợp lệ.', 400);
    const seen = new Set();
    const resolvedLines = [];
    for (const raw of rawItems) {
      const productId = String(raw?.productId || raw?.product_id || raw?.id || '').trim();
      assertRule(productId.length > 0, 'Thiếu mã sản phẩm trong danh sách tính khuyến mãi.', 400);
      assertRule(!seen.has(productId), `Sản phẩm "${productId}" bị trùng dòng trong giỏ hàng.`, 400);
      seen.add(productId);

      const requestedQty = parsePositiveInt(raw?.qty, `Số lượng của ${productId}`);
      const lineDiscount = parseNonNegativeInt(raw?.lineDiscount ?? 0, `Giảm giá dòng hàng ${productId}`);
      const product = this.repos.products.findById(productId);
      assertRule(Boolean(product), `Sản phẩm mã "${productId}" không tồn tại.`, 400);

      // Authoritative server-side price & category (never trust client unitPrice/categoryId)
      const { unit, baseQuantity: qty } = resolveProductQuantity(this.repos.products, productId, requestedQty, raw?.unitCode);
      const lineGross = requestedQty * (unit?.sale_price ?? product.sale_price);
      assertRule(Number.isSafeInteger(lineGross), 'Thành tiền dòng hàng vượt giới hạn.', 400);
      assertRule(lineDiscount <= lineGross, `Giảm giá dòng hàng của "${product.name}" vượt quá thành tiền dòng hàng.`, 400);

      const fefoBatches = this.repos.batches ? this.repos.batches.findSalableFefo(product.id, today) : [];
      const batchDeductions = [];
      let remain = qty;
      for (const b of fefoBatches) {
        if (remain <= 0) break;
        const take = Math.min(remain, Number(b.qty_remaining) || 0);
        if (take > 0) {
          batchDeductions.push({
            batchId: b.id,
            batchCode: b.batch_code,
            expiryDate: b.expiry_date || '',
            takeQty: take,
          });
          remain -= take;
        }
      }

      resolvedLines.push({
        product,
        qty,
        lineDiscount,
        lineGross,
        batchDeductions,
      });
    }
    return resolvedLines;
  }

  _evaluatePromotionPricing({ promo, productIds, resolvedLines = null, fallbackSubtotal = 0, today, taxRate }) {
    const scope = promo.scope || 'INVOICE';
    const hasLines = Array.isArray(resolvedLines) && resolvedLines.length > 0;
    const subtotal = hasLines
      ? resolvedLines.reduce((s, l) => s + Math.max(0, l.lineGross - l.lineDiscount), 0)
      : parseNonNegativeInt(fallbackSubtotal, 'Tạm tính hóa đơn');

    assertRule(
      subtotal >= Number(promo.min_order_amount),
      `Đơn hàng chưa đạt giá trị tối thiểu ${Number(promo.min_order_amount).toLocaleString('vi-VN')} ₫ để áp dụng mã "${promo.code}" (cần thêm ${(Number(promo.min_order_amount) - subtotal).toLocaleString('vi-VN')} ₫) (BR-04).`,
      400,
    );

    let eligibleSubtotal = subtotal;
    if (scope !== 'INVOICE' && scope !== 'ALL') {
      assertRule(
        hasLines,
        `Chương trình khuyến mãi "${promo.code}" áp dụng theo phạm vi ${PROMO_SCOPE_LABELS[scope] || scope}: bắt buộc gửi danh sách sản phẩm trong giỏ (items) để tính giảm giá chính xác (F-03).`,
        400,
        'ITEMS_REQUIRED_FOR_SCOPED_PROMOTION',
      );
      eligibleSubtotal = this._computeEligibleSubtotalForPromotion(promo, productIds, resolvedLines, today);
      if (scope === 'NEAR_EXPIRY') {
        assertRule(
          eligibleSubtotal > 0,
          `Giỏ hàng không có sản phẩm/lô hàng cận date (<= ${promo.near_expiry_days || 14} ngày) hợp lệ cho chương trình "${promo.code}".`,
          400,
          'INELIGIBLE_PROMOTION_CART',
        );
      } else {
        assertRule(
          eligibleSubtotal > 0,
          `Giỏ hàng không có sản phẩm thuộc phạm vi áp dụng của chương trình "${promo.code}".`,
          400,
          'INELIGIBLE_PROMOTION_CART',
        );
      }
    }

    const discountAmount = computePromotionDiscount(promo, eligibleSubtotal);
    const afterDiscount = Math.max(0, subtotal - discountAmount);
    const taxAmount = Math.round((afterDiscount * taxRate) / 100);
    const totalAmount = Math.max(0, afterDiscount + taxAmount);

    return {
      subtotal,
      eligibleSubtotal,
      discountAmount,
      afterDiscount,
      taxRate,
      taxAmount,
      totalAmount,
      finalTotal: totalAmount,
    };
  }

  validatePromotionForSubtotal(codeOrId, subtotal, nowDate = new Date(), options = {}) {
    const key = String(codeOrId || '').trim();
    assertRule(key.length > 0, 'Vui lòng nhập hoặc chọn mã khuyến mãi.', 400);
    const promo = this.repos.promotions.findByCode(key) || this.repos.promotions.findById(key);
    assertRule(Boolean(promo), `Mã khuyến mãi "${key}" không tồn tại trong hệ thống (BR-04).`, 400);

    assertRule(
      promo.status === 'DangDienRa',
      `Mã khuyến mãi "${promo.code}" hiện ở trạng thái "${PROMO_STATUS_LABELS[promo.status] || promo.status}", không thể áp dụng (BR-04).`,
      400,
    );

    const today = todayYmdVn(nowDate);
    assertRule(
      today >= promo.start_date,
      `Mã khuyến mãi "${promo.code}" chưa đến ngày bắt đầu (${promo.start_date}) (BR-04).`,
      400,
    );
    assertRule(
      today <= promo.end_date,
      `Mã khuyến mãi "${promo.code}" đã hết hạn sử dụng (${promo.end_date}) (BR-04).`,
      400,
    );
    assertRule(
      Number(promo.used_count) < Number(promo.usage_limit),
      `Mã khuyến mãi "${promo.code}" đã hết lượt sử dụng (${promo.used_count}/${promo.usage_limit}) (BR-04).`,
      400,
    );

    const pids = this.repos.promotions.getProductIds(promo.id);
    const taxRate = this._getTaxRate();
    let resolvedLines = Array.isArray(options?.resolvedLines) ? options.resolvedLines : null;
    if (!resolvedLines && Array.isArray(options?.items) && options.items.length > 0) {
      resolvedLines = this._resolvePreviewLinesFromItems(options.items, today);
    }

    const eligibleWeights = resolvedLines ? getPromotionWeights(resolvedLines, promo, pids, today) : [];
    const evaluated = this._evaluatePromotionPricing({
      promo,
      productIds: pids,
      resolvedLines,
      fallbackSubtotal: subtotal,
      today,
      taxRate,
    });

    return {
      promotion: toPromotionDto(promo, pids),
      promoRow: promo,
      productIds: pids,
      subtotal: evaluated.subtotal,
      eligibleSubtotal: evaluated.eligibleSubtotal,
      eligibleByProduct: resolvedLines ? Object.fromEntries(resolvedLines.map((line, index) => [
        line.product.id, eligibleWeights[index],
      ])) : {},
      discountAmount: evaluated.discountAmount,
      afterDiscount: evaluated.afterDiscount,
      taxRate: evaluated.taxRate,
      taxAmount: evaluated.taxAmount,
      totalAmount: evaluated.totalAmount,
      finalTotal: evaluated.finalTotal,
    };
  }

  _computeEligibleSubtotalForPromotion(promo, productIds, resolvedLines, today) {
    return getPromotionWeights(resolvedLines, promo, productIds, today).reduce((sum, base) => sum + base, 0);
  }

  // ─── VOUCHERS (PHASE 2 — BƯỚC 2a) ─────────────────────────────────────────

  listVouchers(filters = {}, { activeOnly = false } = {}) {
    const rows = this.repos.vouchers.list({
      pagination: filters.pagination,
      search: filters.search || '',
      status: activeOnly ? 'DangDienRa' : filters.status || '',
    });
    const today = todayYmdVn();
    const filtered = activeOnly
      ? rows.filter(
          (v) =>
            v.status === 'DangDienRa' &&
            v.start_date <= today &&
            today <= v.end_date &&
            Number(v.used_count) < Number(v.usage_limit),
        )
      : rows;
    return {
      items: filtered.map(toVoucherDto),
      summary: this.repos.vouchers.getSummary(),
    };
  }

  _validateVoucherInput(input, existing = null) {
    const code = String(input?.code ?? existing?.code ?? '')
      .trim()
      .toUpperCase();
    const name = String(input?.name ?? existing?.name ?? '').trim();
    const discountType = String(input?.discountType ?? existing?.discount_type ?? 'FIXED')
      .trim()
      .toUpperCase();
    const status = String(input?.status ?? existing?.status ?? 'DangDienRa').trim();
    const startDate = String(input?.startDate ?? existing?.start_date ?? '').trim();
    const endDate = String(input?.endDate ?? existing?.end_date ?? '').trim();

    assertRule(/^[A-Z0-9_-]{3,32}$/.test(code), 'Mã Voucher chỉ gồm chữ in hoa, số, gạch ngang/dưới (3–32 ký tự).', 400);
    assertRule(name.length >= 3 && name.length <= 160, 'Tên Voucher phải từ 3 đến 160 ký tự.', 400);
    assertRule(['PERCENT', 'FIXED'].includes(discountType), 'Loại giảm giá Voucher phải là PERCENT (%) hoặc FIXED (₫).', 400);
    assertRule(
      ['SapDienRa', 'DangDienRa', 'TamDung', 'KetThuc'].includes(status),
      'Trạng thái Voucher không hợp lệ (SapDienRa / DangDienRa / TamDung / KetThuc).',
      400,
    );

    const discountValue = parseNonNegativeInt(
      input?.discountValue !== undefined ? input.discountValue : existing?.discount_value,
      'Giá trị giảm Voucher',
    );
    if (discountType === 'PERCENT') {
      assertRule(discountValue >= 1 && discountValue <= 100, 'Tỷ lệ giảm Voucher (%) phải từ 1 đến 100%.', 400);
    } else {
      assertRule(discountValue >= 1000, 'Số tiền giảm Voucher cố định phải tối thiểu 1.000 ₫.', 400);
    }

    const minOrderAmount = parseNonNegativeInt(
      input?.minOrderAmount !== undefined ? input.minOrderAmount : existing?.min_order_amount ?? 0,
      'Giá trị đơn tối thiểu',
    );
    const maxDiscount = parseNonNegativeInt(
      input?.maxDiscount !== undefined ? input.maxDiscount : existing?.max_discount ?? (discountType === 'FIXED' ? discountValue : 0),
      'Trần giảm tối đa',
    );
    const usageLimit = parsePositiveInt(
      input?.usageLimit !== undefined ? input.usageLimit : existing?.usage_limit ?? 100,
      'Giới hạn lượt dùng Voucher',
    );
    const maxUsesPerCustomer = parsePositiveInt(
      input?.maxUsesPerCustomer !== undefined ? input.maxUsesPerCustomer : existing?.max_uses_per_customer ?? 1,
      'Số lần dùng tối đa / khách',
    );

    assertRule(/^\d{4}-\d{2}-\d{2}$/.test(startDate), 'Ngày bắt đầu Voucher không hợp lệ (YYYY-MM-DD).', 400);
    assertRule(/^\d{4}-\d{2}-\d{2}$/.test(endDate), 'Ngày kết thúc Voucher không hợp lệ (YYYY-MM-DD).', 400);
    assertRule(startDate <= endDate, 'Ngày bắt đầu Voucher phải nhỏ hơn hoặc bằng Ngày kết thúc.', 400);

    if (existing && usageLimit < Number(existing.used_count)) {
      assertRule(false, `Giới hạn lượt dùng (${usageLimit}) không được nhỏ hơn lượt đã dùng (${existing.used_count}).`, 400);
    }

    return {
      code,
      name,
      discount_type: discountType,
      discount_value: discountValue,
      min_order_amount: minOrderAmount,
      max_discount: discountType === 'PERCENT' ? maxDiscount : discountValue,
      start_date: startDate,
      end_date: endDate,
      usage_limit: usageLimit,
      max_uses_per_customer: maxUsesPerCustomer,
      status,
    };
  }

  createVoucher(actor, input) {
    const clean = this._validateVoucherInput(input);
    if (this.repos.vouchers.findByCode(clean.code)) {
      throw new ConflictException(`Mã Voucher "${clean.code}" đã tồn tại trong hệ thống.`);
    }
    const created = withTransaction(this.db, () => {
      const v = this.repos.vouchers.create(clean);
      this.repos.auditLogs.append({
        actor,
        action: 'VOUCHER_CREATE',
        entityType: 'Voucher',
        entityId: v.id,
        detail: `Tạo mã Voucher ${v.code} (${v.name})`,
        after: toVoucherDto(v),
      });
      return v;
    });
    return toVoucherDto(created);
  }

  bulkGenerateVouchers(actor, input) {
    const prefix = String(input?.prefix || 'RFVC')
      .trim()
      .toUpperCase();
    assertRule(/^[A-Z0-9_-]{2,14}$/.test(prefix), 'Tiền tố phát hành hàng loạt gồm 2–14 ký tự chữ hoa/số.', 400);
    const count = parsePositiveInt(input?.count ?? 5, 'Số lượng Voucher cần phát hành');
    assertRule(count <= 100, 'Mỗi đợt phát hành hàng loạt tối đa 100 mã Voucher.', 400);

    const template = this._validateVoucherInput({
      ...input,
      code: `${prefix}-SAMPLE01`,
      usageLimit: input?.usageLimit ?? 1,
      maxUsesPerCustomer: input?.maxUsesPerCustomer ?? 1,
    });

    const created = withTransaction(this.db, () => {
      const batch = [];
      for (let idx = 1; idx <= count; idx += 1) {
        let code = '';
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
          const candidate = `${prefix}-${String(idx).padStart(2, '0')}${rand}`;
          if (!this.repos.vouchers.findByCode(candidate)) {
            code = candidate;
            break;
          }
        }
        assertRule(code.length > 0, 'Không thể sinh mã Voucher duy nhất, vui lòng đổi tiền tố.', 409);
        const v = this.repos.vouchers.create({
          ...template,
          code,
          name: `${template.name} (#${idx})`,
        });
        batch.push(toVoucherDto(v));
      }
      this.repos.auditLogs.append({
        actor,
        action: 'VOUCHER_BULK_CREATE',
        entityType: 'Voucher',
        entityId: prefix,
        detail: `Phát hành hàng loạt ${batch.length} mã Voucher (tiền tố ${prefix})`,
        after: { prefix, count: batch.length, sampleCodes: batch.slice(0, 5).map((b) => b.code) },
      });
      return batch;
    });

    return { items: created, count: created.length };
  }

  updateVoucher(actor, id, input) {
    const existing = this.repos.vouchers.findById(id);
    if (!existing) throw new NotFoundException(`Không tìm thấy Voucher mã "${id}".`);
    const clean = this._validateVoucherInput(input, existing);
    const updated = withTransaction(this.db, () => {
      const v = this.repos.vouchers.update(id, clean);
      this.repos.auditLogs.append({
        actor,
        action: 'VOUCHER_UPDATE',
        entityType: 'Voucher',
        entityId: id,
        detail: `Cập nhật Voucher ${v.code} (${v.status})`,
        before: toVoucherDto(existing),
        after: toVoucherDto(v),
      });
      return v;
    });
    return toVoucherDto(updated);
  }

  setVoucherStatus(actor, id, nextStatus) {
    const existing = this.repos.vouchers.findById(id);
    if (!existing) throw new NotFoundException(`Không tìm thấy Voucher mã "${id}".`);
    const cleanStatus = String(nextStatus || '').trim();
    assertRule(
      ['SapDienRa', 'DangDienRa', 'TamDung', 'KetThuc'].includes(cleanStatus),
      'Trạng thái Voucher không hợp lệ (SapDienRa / DangDienRa / TamDung / KetThuc).',
      400,
    );
    const updated = withTransaction(this.db, () => {
      const v = this.repos.vouchers.update(id, { status: cleanStatus });
      this.repos.auditLogs.append({
        actor,
        action: 'VOUCHER_STATUS',
        entityType: 'Voucher',
        entityId: id,
        detail: `Chuyển trạng thái Voucher ${v.code}: ${existing.status} → ${cleanStatus}`,
        before: { status: existing.status },
        after: { status: cleanStatus },
      });
      return v;
    });
    return toVoucherDto(updated);
  }

  validateVoucher(codeOrId, subtotal, customerId = null, nowDate = new Date()) {
    const key = String(codeOrId || '').trim();
    assertRule(key.length > 0, 'Vui lòng nhập mã Voucher.', 400);
    const v = this.repos.vouchers.findByCode(key) || this.repos.vouchers.findById(key);
    assertRule(Boolean(v), `Mã Voucher "${key}" không tồn tại trong hệ thống.`, 400);

    const safeSubtotal = parseNonNegativeInt(subtotal, 'Tạm tính hóa đơn');
    assertRule(
      v.status === 'DangDienRa',
      `Mã Voucher "${v.code}" hiện ở trạng thái "${VOUCHER_STATUS_LABELS[v.status] || v.status}", không thể áp dụng.`,
      400,
    );
    const today = todayYmdVn(nowDate);
    assertRule(today >= v.start_date, `Mã Voucher "${v.code}" chưa đến ngày hiệu lực (${v.start_date}).`, 400);
    assertRule(today <= v.end_date, `Mã Voucher "${v.code}" đã hết hạn sử dụng (${v.end_date}).`, 400);
    assertRule(
      Number(v.used_count) < Number(v.usage_limit),
      `Mã Voucher "${v.code}" đã hết lượt sử dụng (${v.used_count}/${v.usage_limit}).`,
      400,
    );
    assertRule(
      safeSubtotal >= Number(v.min_order_amount),
      `Đơn hàng chưa đạt giá trị tối thiểu ${Number(v.min_order_amount).toLocaleString('vi-VN')} ₫ để áp dụng Voucher "${v.code}".`,
      400,
    );
    if (customerId) {
      const custUses = this.repos.vouchers.countCustomerUses(v.id, customerId);
      assertRule(
        custUses < Number(v.max_uses_per_customer || 1),
        `Khách hàng đã sử dụng hết giới hạn Voucher "${v.code}" (${custUses}/${v.max_uses_per_customer}).`,
        400,
      );
    } else if (Number(v.max_uses_per_customer || 0) > 0 && Number(v.usage_limit) > 1) {
      assertRule(
        false,
        `Voucher "${v.code}" giới hạn ${v.max_uses_per_customer} lượt/khách — vui lòng chọn khách hàng thành viên trước khi áp dụng.`,
        400,
      );
    }

    const discountAmount = computePromotionDiscount(v, safeSubtotal);
    const taxRate = this._getTaxRate();
    const afterDiscount = Math.max(0, safeSubtotal - discountAmount);
    const taxAmount = Math.round((afterDiscount * taxRate) / 100);
    return {
      voucher: toVoucherDto(v),
      voucherRow: v,
      subtotal: safeSubtotal,
      discountAmount,
      afterDiscount,
      taxRate,
      taxAmount,
      totalAmount: Math.max(0, afterDiscount + taxAmount),
    };
  }

  // ─── CASHIER SHIFTS (PHASE 2 — BƯỚC 2c) ───────────────────────────────────

  getCurrentShift(actor) {
    const open = this.repos.shifts.findOpenByCashier(actor.id);
    if (!open) return { shift: null };
    const metrics = this.repos.shifts.computeShiftMetrics(open.id, open.cashier_id, open.opened_at);
    return { shift: toShiftDto(open, metrics, { blind: actor.role_code === 'CASHIER' }) };
  }

  listShifts(actor, filters = {}) {
    const cashierId = actor.role_code === 'CASHIER' ? actor.id : String(filters.cashierId || '').trim();
    const isBlind = actor.role_code === 'CASHIER';
    const rows = this.repos.shifts.list({
      cashierId,
      status: String(filters.status || '').trim(),
      limit: filters.limit || 30,
      offset: filters.offset ?? 0,
    });
    const items = rows.map((r) => {
      if (r.status === 'DangMo') {
        const metrics = this.repos.shifts.computeShiftMetrics(r.id, r.cashier_id, r.opened_at);
        return toShiftDto(r, metrics, { blind: isBlind });
      }
      return {
        ...toShiftDto(r, this.repos.shifts.cashMovements(r.id)),
        offlineAdjustments: this.repos.posControl.listOfflineAdjustments(r.id),
      };
    });
    return {
      items,
      summary: {
        total: items.length,
        openCount: items.filter((s) => s.status === 'DangMo').length,
        closedCount: items.filter((s) => s.status === 'DaDong').length,
      },
    };
  }

  openShift(actor, input = {}) {
    const existing = this.repos.shifts.findOpenAnywhere(actor.id);
    if (existing) {
      throw new ConflictException(`Thu ngân "${actor.full_name}" đang có ca mở (${existing.id}). Vui lòng chốt ca hiện tại trước khi mở ca mới.`);
    }
    const openingCash = parseNonNegativeInt(input?.openingCash ?? 0, 'Tiền đầu ca');
    const note = String(input?.note || '').trim().slice(0, 300);

    const created = withTransaction(this.db, () => {
      assertRule(!this.repos.shifts.findOpenAnywhere(actor.id), 'Nhân viên đã có ca mở.', 409);
      const s = this.repos.shifts.open({ cashierId: actor.id, openingCash, note });
      this.repos.auditLogs.append({
        actor,
        action: 'SHIFT_OPEN',
        entityType: 'CashierShift',
        entityId: s.id,
        detail: `Mở ca thu ngân ${s.id} · Tiền đầu ca ${openingCash.toLocaleString('vi-VN')} ₫`,
        after: { shiftId: s.id, openingCash },
      });
      return s;
    });
    return toShiftDto(
      created,
      { orderCount: 0, cashSales: 0, nonCashSales: 0, cashRefunds: 0 },
      { blind: actor.role_code === 'CASHIER' },
    );
  }

  closeShift(actor, shiftId, input = {}) {
    const closed = withTransaction(this.db, () => {
      const existing = this.repos.shifts.findById(shiftId);
      if (!existing) throw new NotFoundException(`Không tìm thấy ca thu ngân mã "${shiftId}".`);
      if (existing.status !== 'DangMo') {
        throw new ConflictException(`Ca thu ngân "${shiftId}" đã được chốt trước đó.`);
      }
      if (actor.role_code === 'CASHIER' && (existing.cashier_id !== actor.id || existing.register_id !== currentRegister())) {
        throw new ForbiddenException('Thu ngân chỉ được chốt ca do chính mình mở.');
      }

      const actualCash = parseNonNegativeInt(input?.actualCash, 'Tiền mặt thực đếm cuối ca');
      const note = String(input?.note || '').trim().slice(0, 300);
      const metrics = this.repos.shifts.computeShiftMetrics(existing.id, existing.cashier_id, existing.opened_at);
      const { expectedCash, variance } = closeShiftAmounts(actor, Number(existing.opening_cash), metrics, actualCash, note);
      const finalNote = note || existing.note || '';
      const updated = this.repos.shifts.close(existing.id, {
        expectedCash,
        actualCash,
        variance,
        cashSales: metrics.cashSales,
        cashRefunds: metrics.cashRefunds,
        nonCashSales: metrics.nonCashSales,
        orderCount: metrics.orderCount,
        note: finalNote,
      });

      this.repos.auditLogs.append({
        actor,
        action: 'SHIFT_CLOSE',
        entityType: 'CashierShift',
        entityId: updated.id,
        detail: `Chốt ca ${updated.id}: dự kiến ${expectedCash.toLocaleString('vi-VN')} ₫, thực đếm ${actualCash.toLocaleString('vi-VN')} ₫, chênh lệch ${variance.toLocaleString('vi-VN')} ₫ (${metrics.orderCount} đơn)`,
        after: {
          shiftId: updated.id,
          expectedCash,
          actualCash,
          variance,
          orderCount: metrics.orderCount,
          paidIn: metrics.paidIn,
          paidOut: metrics.paidOut,
          cashDrop: metrics.cashDrop,
          note: finalNote,
        },
      });
      return updated;
    });
    return toShiftDto(closed, this.repos.shifts.cashMovements(closed.id));
  }

  recordCashMovement(actor, shiftId, input) {
    const type = String(input?.type || '').trim();
    assertRule(['CASH_DROP', 'PAID_IN', 'PAID_OUT'].includes(type), 'Loại giao dịch két tiền không hợp lệ.', 400);
    const amount = parsePositiveInt(input?.amount, 'Số tiền giao dịch két');
    const reason = String(input?.reason || '').trim();
    assertRule(reason.length >= 3 && reason.length <= 300, 'Lý do giao dịch két cần có 3–300 ký tự.', 400);
    return withTransaction(this.db, () => {
      const shift = this.repos.shifts.findOpenByCashier(actor.id);
      assertRule(shift?.id === shiftId, 'Cần mở ca của chính mình để ghi giao dịch két tiền.', 409, 'OPEN_SHIFT_REQUIRED');
      const approvedBy = type === 'PAID_IN' ? null : consumeSupervisorOverride(this.repos, actor, type, input?.overrideToken);
      const movement = this.repos.posControl.addCashMovement({ shiftId, type, amount, reason, actorId: actor.id,
        approvedBy, createdAt: new Date().toISOString() });
      this.repos.auditLogs.append({ actor, action: `SHIFT_${type}`, entityType: 'CashierShift', entityId: shiftId,
        detail: reason, after: { movementId: movement.id, amount, approvedBy } });
      return movement;
    });
  }

  recordPosException(actor, input) {
    const type = String(input?.type || '');
    const productId = String(input?.productId || '').trim();
    const orderId = String(input?.orderId || '').trim();
    const eventKey = String(input?.eventKey || '').trim() || null;
    assertRule(!eventKey || /^[a-z0-9-]{10,128}$/i.test(eventKey), 'Khóa ngoại lệ POS không hợp lệ.', 400);
    assertRule(['LINE_VOID', 'CART_CLEAR', 'RECEIPT_REPRINT'].includes(type), 'Loại ngoại lệ POS không hợp lệ.', 400);
    return withTransaction(this.db, () => {
      if (type === 'LINE_VOID') {
        assertRule(productId && this.repos.products.findById(productId), 'Sản phẩm không tồn tại.', 400);
      }
      if (type === 'RECEIPT_REPRINT') {
        const order = this.repos.orders.findById(orderId);
        assertRule(order && (actor.role_code === 'MANAGER' || order.cashier_id === actor.id), 'Bạn không có quyền in lại hóa đơn này.', 403);
      }
      const event = this.repos.posControl.addException({ type, actorId: actor.id,
        shiftId: this.repos.shifts.findOpenByCashier(actor.id)?.id,
        productId: type === 'LINE_VOID' ? productId : null,
        orderId: type === 'RECEIPT_REPRINT' ? orderId : null, createdAt: new Date().toISOString(), eventKey });
      assertRule(event, 'Khóa ngoại lệ đã được dùng cho giao dịch khác.', 409);
      return event;
    });
  }

  // ─── CUSTOMERS & LOYALTY POINTS ────────────────────────────────────────────

  _getLoyaltyConfig() {
    const cfg = this.systemService ? this.systemService.getPublicStoreConfig() : {};
    return {
      enabled: cfg.loyaltyEnabled !== false,
      earnAmountPerPoint: Math.max(1000, Number(cfg.loyaltyEarnAmountPerPoint ?? 20000)),
      pointValue: Math.max(1, Number(cfg.loyaltyPointValue ?? 1000)),
      minRedeemPoints: Math.max(1, Number(cfg.loyaltyMinRedeemPoints ?? 10)),
      maxRedeemPct: Math.min(100, Math.max(0, Number(cfg.loyaltyMaxRedeemPct ?? 50))),
    };
  }

  _logSecurityBlock(actor, entityType, entityId, detail) {
    try {
      this.repos.auditLogs?.append({
        actor,
        action: 'SECURITY_BLOCKED',
        entityType,
        entityId,
        detail,
      });
    } catch {
      // Never mask primary ForbiddenException if logging fails
    }
  }

  listCustomers(filters = {}) {
    const loyaltyCfg = this._getLoyaltyConfig();
    const rows = this.repos.customers.list({
      pagination: filters.pagination,
      search: filters.search || '',
      status: filters.status || '',
    });
    const liability = this.repos.customers.getLoyaltyLiabilitySummary();
    return {
      items: rows.map((r) => toCustomerDto(r, loyaltyCfg.pointValue)),
      summary: {
        totalOutstandingPoints: liability.totalOutstandingPoints,
        holdersCount: liability.holdersCount,
        estimatedLiabilityVnd: liability.totalOutstandingPoints * loyaltyCfg.pointValue,
        pointValue: loyaltyCfg.pointValue,
      },
    };
  }

  createCustomer(actor, input) {
    if (input && ('loyaltyPoints' in input || 'loyalty_points' in input)) {
      this._logSecurityBlock(actor, 'Customer', 'NEW', `Chặn Mass Assignment trường điểm khi tạo khách hàng bởi ${actor.username}.`);
      throw new ForbiddenException('Không được phép chỉnh sửa trực tiếp số dư điểm qua API khách hàng.');
    }
    const name = String(input?.name || '').trim();
    const phone = String(input?.phone || '').trim();
    const email = String(input?.email || '').trim();
    assertRule(name.length >= 2 && name.length <= 150, 'Họ tên khách hàng phải từ 2 đến 150 ký tự.', 400);
    assertRule(/^[0-9+\s().-]{8,20}$/.test(phone), 'Số điện thoại khách hàng không hợp lệ (8–20 ký tự số).', 400);
    if (this.repos.customers.findByPhone(phone)) {
      throw new ConflictException(`Số điện thoại "${phone}" đã tồn tại ở khách hàng khác.`);
    }

    const created = withTransaction(this.db, () => {
      const cust = this.repos.customers.create({ name, phone, email, status: 'HoatDong' });
      this.repos.auditLogs.append({
        actor,
        action: 'CUSTOMER_CREATE',
        entityType: 'Customer',
        entityId: cust.id,
        detail: `Thêm khách hàng ${cust.name} (${cust.phone})`,
        after: { id: cust.id, name: cust.name, phone: cust.phone },
      });
      return cust;
    });
    return toCustomerDto(created, this._getLoyaltyConfig().pointValue);
  }

  updateCustomer(actor, id, input) {
    if (input && ('loyaltyPoints' in input || 'loyalty_points' in input)) {
      this._logSecurityBlock(actor, 'Customer', id, `Chặn Mass Assignment trường điểm khi sửa khách hàng ${id} bởi ${actor.username}.`);
      throw new ForbiddenException('Không được phép chỉnh sửa trực tiếp số dư điểm qua API khách hàng.');
    }
    const existing = this.repos.customers.findById(id);
    if (!existing) throw new NotFoundException(`Không tìm thấy khách hàng mã "${id}".`);
    const name = String(input?.name ?? existing.name).trim();
    const phone = String(input?.phone ?? existing.phone).trim();
    const email = String(input?.email ?? existing.email).trim();
    const status = String(input?.status ?? existing.status).trim();
    assertRule(name.length >= 2 && name.length <= 150, 'Họ tên khách hàng phải từ 2 đến 150 ký tự.', 400);
    assertRule(/^[0-9+\s().-]{8,20}$/.test(phone), 'Số điện thoại khách hàng không hợp lệ.', 400);
    assertRule(['HoatDong', 'TamNgung'].includes(status), 'Trạng thái khách hàng không hợp lệ.', 400);
    const dup = this.repos.customers.findByPhone(phone);
    if (dup && dup.id !== id) {
      throw new ConflictException(`Số điện thoại "${phone}" đã thuộc về khách hàng khác.`);
    }

    const updated = withTransaction(this.db, () => {
      const cust = this.repos.customers.update(id, { name, phone, email, status });
      this.repos.auditLogs.append({
        actor,
        action: 'CUSTOMER_UPDATE',
        entityType: 'Customer',
        entityId: id,
        detail: `Cập nhật khách hàng ${cust.name} (${cust.status})`,
      });
      return cust;
    });
    return toCustomerDto(updated, this._getLoyaltyConfig().pointValue);
  }

  getCustomerHistory(id) {
    const cust = this.repos.customers.findById(id);
    if (!cust) throw new NotFoundException(`Không tìm thấy khách hàng mã "${id}".`);
    const orders = this.repos.orders.list({ customerId: id }).map(toOrderSummaryDto);
    return {
      customer: toCustomerDto(cust, this._getLoyaltyConfig().pointValue),
      orders,
    };
  }

  getCustomerPoints(id, filters = {}) {
    const cust = this.repos.customers.findById(id);
    if (!cust) throw new NotFoundException(`Không tìm thấy khách hàng mã "${id}".`);
    const loyaltyCfg = this._getLoyaltyConfig();
    const rows = this.repos.customerPoints.listByCustomer(id, {
      type: filters.type || '',
      limit: filters.limit || 50,
    });
    const summary = this.repos.customerPoints.getSummaryByCustomer(id);
    return {
      customer: toCustomerDto(cust, loyaltyCfg.pointValue),
      config: loyaltyCfg,
      summary: {
        currentBalance: Number(cust.loyalty_points) || 0,
        estimatedValueVnd: (Number(cust.loyalty_points) || 0) * loyaltyCfg.pointValue,
        ...summary,
      },
      items: rows.map(toPointTransactionDto),
    };
  }

  adjustCustomerPoints(actor, id, input = {}, options = {}) {
    const deltaPoints = parseAdjustDelta(input?.deltaPoints ?? input?.delta);
    const reason = String(input?.reason || '').trim();
    assertRule(
      reason.length >= 5 && reason.length <= 300 && !/[\x00-\x1f\x7f]/.test(reason),
      'Lý do điều chỉnh điểm bắt buộc từ 5 đến 300 ký tự và không chứa ký tự điều khiển.',
      400,
    );
    const idempotencyKey =
      String(input?.idempotencyKey ?? options?.idempotencyKey ?? '').trim().slice(0, 128) || null;

    const txResult = withTransaction(this.db, () => {
      const cust = this.repos.customers.findById(id);
      if (!cust) throw new NotFoundException(`Không tìm thấy khách hàng mã "${id}".`);

      if (idempotencyKey) {
        const dupTx = this.repos.customerPoints.findByIdempotencyKey(idempotencyKey);
        if (dupTx) {
          const samePayload =
            dupTx.customer_id === id &&
            dupTx.type === 'ADJUST' &&
            Number(dupTx.delta_points) === deltaPoints;
          assertRule(
            samePayload,
            `Khóa Idempotency-Key "${idempotencyKey}" đã dùng cho giao dịch điều chỉnh điểm khác.`,
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
          );
          return { customer: cust, transaction: dupTx, idempotentReplay: true };
        }
      }

      const currentBalance = Number(cust.loyalty_points) || 0;
      const newBalance = currentBalance + deltaPoints;
      if (newBalance < 0) {
        throw new NghiepVuException(
          `Không thể trừ ${Math.abs(deltaPoints)} điểm: số dư hiện có chỉ còn ${currentBalance} điểm (cấm âm điểm).`,
          409,
          'INSUFFICIENT_POINTS',
        );
      }

      const updatedCust = this.repos.customers.updatePoints(cust.id, newBalance);
      const txRow = this.repos.customerPoints.append({
        customerId: cust.id,
        type: 'ADJUST',
        deltaPoints,
        balanceAfter: newBalance,
        actorId: actor.id,
        actorName: actor.full_name || actor.username,
        idempotencyKey,
        note: `Điều chỉnh thủ công: ${reason}`,
      });

      this.repos.auditLogs.append({
        actor,
        action: 'CUSTOMER_POINTS_ADJUST',
        entityType: 'Customer',
        entityId: cust.id,
        detail: `Điều chỉnh điểm khách hàng ${cust.name} (${deltaPoints > 0 ? `+${deltaPoints}` : deltaPoints} điểm: ${currentBalance} → ${newBalance}) · Lý do: ${reason}`,
        before: { loyaltyPoints: currentBalance },
        after: { loyaltyPoints: newBalance, deltaPoints, reason, transactionId: txRow.id },
      });

      return { customer: updatedCust, transaction: txRow, idempotentReplay: false };
    });

    return {
      customer: toCustomerDto(txResult.customer, this._getLoyaltyConfig().pointValue),
      transaction: toPointTransactionDto(txResult.transaction),
      idempotentReplay: txResult.idempotentReplay,
    };
  }

  // ─── POS CHECKOUT & ORDERS (BR-03, BR-04, BR-05, BR-06) ────────────────────

  listOrders(filters = {}, { actor = null } = {}) {
    const fromDate = String(filters.fromDate || '').trim();
    const toDate = String(filters.toDate || '').trim();
    validateDateRange(fromDate, toDate);

    // F-05: Thu ngân chỉ xem hóa đơn & doanh thu trong ca đang mở của chính mình (ẩn hóa đơn & doanh thu toàn cửa hàng)
    if (actor && actor.role_code === 'CASHIER') {
      const openShift = this.repos.shifts ? this.repos.shifts.findOpenByCashier(actor.id) : null;
      if (!openShift) {
        return {
          items: [],
          summary: {
            total: 0,
            paidCount: 0,
            returnedCount: 0,
            grossRevenue: 0,
            refundedTotal: 0,
            netRevenue: 0,
            shiftScoped: true,
            currentShiftId: null,
          },
        };
      }
      const shiftRows = this.repos.orders.list({
        pagination: filters.pagination,
        search: filters.search || '',
        status: filters.status || '',
        paymentMethod: filters.paymentMethod || '',
        customerId: filters.customerId || '',
        shiftId: openShift.id,
        fromDate,
        toDate,
      });
      const sumRow = this.repos.orders.getSummary({ shiftId: openShift.id });
      const shiftGross = Number(sumRow.gross_revenue) || 0;
      const shiftRefunded = Number(sumRow.refunded_total) || 0;
      const shiftShortfall = Number(sumRow.shortfall_total) || 0;
      return {
        items: shiftRows.map(toOrderSummaryDto),
        summary: {
          total: Number(sumRow.total) || 0,
          paidCount: Number(sumRow.paid_count) || 0,
          returnedCount: Number(sumRow.returned_count) || 0,
          grossRevenue: shiftGross,
          refundedTotal: shiftRefunded,
          netRevenue: Math.max(0, shiftGross - shiftRefunded - shiftShortfall),
          shiftScoped: true,
          currentShiftId: openShift.id,
        },
      };
    }

    const rows = this.repos.orders.list({
      pagination: filters.pagination,
      search: filters.search || '',
      status: filters.status || '',
      paymentMethod: filters.paymentMethod || '',
      customerId: filters.customerId || '',
      fromDate,
      toDate,
    });
    const sumRow = this.repos.orders.getSummary();
    const grossTotal = Number(sumRow.gross_revenue) || 0;
    const refundedTotal = Number(sumRow.refunded_total) || 0;
    const shortfallTotal = Number(sumRow.shortfall_total) || 0;

    return {
      items: rows.map(toOrderSummaryDto),
      summary: {
        total: Number(sumRow.total) || 0,
        paidCount: Number(sumRow.paid_count) || 0,
        returnedCount: Number(sumRow.returned_count) || 0,
        grossRevenue: grossTotal,
        refundedTotal,
        netRevenue: Math.max(0, grossTotal - refundedTotal - shortfallTotal),
      },
    };
  }

  getOrder(id, { canViewCost = false } = {}) {
    const found = this.repos.orders.findById(id);
    if (!found) throw new NotFoundException(`Không tìm thấy hóa đơn mã "${id}".`);
    const pendingReturnMap = this.repos.returns.getPendingQtyMap(id);
    const storeConfig = this.systemService ? this.systemService.getPublicStoreConfig() : null;
    return toOrderDetailDto(found, { canViewCost, storeConfig, pendingReturnMap });
  }

  /**
   * BR-03, BR-04, BR-05, BR-06: Thanh toán POS trong 1 Transaction nguyên tử ở DAL:
   * (1) Khóa & kiểm tra sản phẩm DangKinhDoanh + tồn khả dụng (CẤM xuất âm kho), đóng băng giá bán từ DB
   * (2) Kiểm tra lại khuyến mãi hợp lệ (nếu có) & tính tiền đúng thứ tự BR-04 với VAT từ THAM_SO
   * (3) Xác thực thanh toán Tiền mặt (>= TongThanhToan) hoặc VietQR/Thẻ (có mã tham chiếu)
   * (4) Lưu orders + order_items
   * (5) Trừ stock_qty từng sản phẩm
   * (6) Ghi stock_movements (BAN_HANG)
   * (7) Tăng used_count khuyến mãi & ghi audit_logs (ORDER_CHECKOUT)
   */
  checkout(actor, input, options = {}) {
    const idempotencyKey = resolveCheckoutIdempotencyKey(input?.idempotencyKey, options.idempotencyKey);
    const rawItems = input?.items;
    assertRule(Array.isArray(rawItems) && rawItems.length >= 1, 'Giỏ hàng trống: vui lòng chọn tối thiểu 1 sản phẩm để thanh toán (BR-03).', 400);

    // Mọi khoản thanh toán phải hoàn tất trong giao dịch tạo hóa đơn.
    const hasForbiddenPartial =
      Boolean(input?.partial) ||
      Boolean(input?.isPartial) ||
      Boolean(input?.partialPayment) ||
      Boolean(input?.splitPayment) ||
      Boolean(input?.debt) ||
      Boolean(input?.allowDebt);
    assertRule(
      !hasForbiddenPartial,
      'POS bán lẻ chỉ hỗ trợ thanh toán đủ 100% một lần — nghiêm cấm thanh toán một phần, chia đợt hoặc ghi nợ khách lẻ.',
      400,
    );

    const paymentLegs = input?.payments === undefined ? null : normalizeSplitPayments(input.payments);
    const rawMethod = String(paymentLegs?.[0].method || input?.paymentMethod || input?.payment || 'CASH')
      .trim()
      .toUpperCase();
    assertRule(
      !/(PARTIAL|DEBT|SPLIT|CONG_NO)/.test(rawMethod),
      'POS bán lẻ chỉ hỗ trợ thanh toán đủ 100% một lần — không hỗ trợ ghi nợ hay trả góp.',
      400,
    );
    const methodMap = { CASH: 'CASH', TIENMAT: 'CASH', VIETQR: 'VIETQR', TRANSFER: 'VIETQR', CARD: 'CARD' };
    const paymentMethod = methodMap[rawMethod] || '';
    assertRule(
      ['CASH', 'VIETQR', 'CARD'].includes(paymentMethod),
      'Phương thức thanh toán không hợp lệ (CASH / VIETQR / CARD).',
      400,
    );

    const promoInput = String(input?.promotionCode || input?.promotionId || '').trim();
    const voucherInput = String(input?.voucherCode || input?.voucherId || '').trim();
    // BƯỚC 2a: Chỉ cho phép MỘT trong hai hình thức giảm giá hóa đơn (XOR)
    assertRule(
      !(promoInput && voucherInput),
      'Mỗi hóa đơn chỉ được áp dụng MỘT hình thức giảm giá hóa đơn: Mã Voucher HOẶC Chương trình khuyến mãi (không được dùng đồng thời cả hai).',
      400,
    );

    const customerId = String(input?.customerId || '').trim() || null;
    const redeemPoints = parseRedeemPoints(input?.redeemPoints ?? input?.pointsRedeemed);
    const note = String(input?.note || '').trim();
    const paymentRef = paymentLegs ? paymentLegs[0].paymentRef : String(input?.paymentRef || '').trim();
    const offlineReceiptId = String(input?.offlineReceiptId || '').trim();
    const offlineSoldAt = input?.offlineSoldAt ?? null;
    const reconciliation = options.offlineReconciliation;
    if (reconciliation) {
      assertRule(offlineReceiptId && offlineSoldAt && paymentMethod === 'CASH',
        'Cần phiếu offline có thu tiền mặt và có thời điểm bán để đối chiếu.', 400, 'INVALID_OFFLINE_RECONCILIATION');
    }
    if (offlineSoldAt !== null) {
      const soldMs = typeof offlineSoldAt === 'string' ? Date.parse(offlineSoldAt) : NaN;
      const branchOpenedAt = Date.parse(this.repos.branches.activeSince(currentBranch()));
      assertRule(offlineReceiptId && Number.isFinite(soldMs) && new Date(soldMs).toISOString() === offlineSoldAt &&
        soldMs <= Date.now() && (!Number.isFinite(branchOpenedAt) || soldMs >= branchOpenedAt),
      'Thời điểm bán trên phiếu offline không hợp lệ.', 400, 'INVALID_OFFLINE_SOLD_AT');
    }
    if (offlineReceiptId) {
      const register = this.repos.branches.listRegisters(currentBranch()).find((item) => item.id === currentRegister());
      const prefix = `${currentBranch()}-${register?.code}-`;
      const serial = /^(?:[a-f0-9]{32}-)?(\d{6,15})$/.exec(offlineReceiptId.slice(prefix.length));
      assertRule(idempotencyKey && register && offlineReceiptId.startsWith(prefix) &&
        serial && Number(serial[1]) > 0,
      'Mã phiếu offline không khớp quầy hoặc thiếu khóa giao dịch.', 400, 'INVALID_OFFLINE_RECEIPT');
      assertRule(input.offlineQuote && Number.isSafeInteger(input.offlineQuote.totalAmount) &&
        Array.isArray(input.offlineQuote.lines) && input.offlineQuote.lines.length === rawItems.length,
      'Phiếu offline thiếu giá và thuế đã chốt.', 400, 'INVALID_OFFLINE_QUOTE');
    }

    // Anti-Point Skimming (chặn ngoài TX để AUDIT_LOG SECURITY_BLOCKED không bị rollback)
    if (customerId) {
      const preCust = this.repos.customers.findById(customerId);
      if (preCust) {
        const staffRow = actor?.id && this.repos.staff ? this.repos.staff.findById(actor.id) : null;
        const staffPhone = normalizePhone(actor?.phone || staffRow?.phone || '');
        const custPhone = normalizePhone(preCust.phone || '');
        const staffEmail = String(actor?.email || staffRow?.email || '').trim().toLowerCase();
        const custEmail = String(preCust.email || '').trim().toLowerCase();
        const samePhone = staffPhone.length >= 6 && custPhone === staffPhone;
        const sameEmail = staffEmail.length > 0 && custEmail === staffEmail;
        if (samePhone || sameEmail) {
          this._logSecurityBlock(
            actor,
            'Order',
            customerId,
            `Chặn Anti-Point Skimming: nhân viên ${actor?.username || actor?.id} gắn khách hàng "${preCust.name}" (${customerId}) trùng SĐT/Email cá nhân.`,
          );
          throw new ForbiddenException(
            'Chặn gian lận tích điểm: thu ngân không được gắn hồ sơ khách hàng trùng SĐT hoặc Email của chính mình vào hóa đơn.',
          );
        }
      }
    }

    const write = function* () {
      // F-08A: Kiểm tra Idempotency-Key trước khi khấu trừ kho hay tạo hóa đơn mới
      if (idempotencyKey && typeof this.repos.orders.findByIdempotencyKey === 'function') {
        const existingOrder = this.repos.orders.findByIdempotencyKey(idempotencyKey);
        if (existingOrder) {
          assertRule(!existingOrder.inaccessible && existingOrder.register_id === currentRegister(),
            'Khóa giao dịch đã được sử dụng ở quầy khác.', 409, 'IDEMPOTENCY_KEY_CONFLICT');
          const reqItemsSig = rawItems
            .map((r) => {
              const pid = String(r?.productId || r?.product_id || r?.id || '').trim();
              return `${pid}:${Number(r?.qty)}:${Number(r?.lineDiscount ?? 0)}:${String(r?.unitCode || '').trim().toUpperCase()}`;
            })
            .sort()
            .join('|');
          const existingItemsSig = (existingOrder.items || [])
            .map((i) => `${i.product_id}:${i.sale_unit_qty ?? i.qty}:${Number(i.line_discount) || 0}:${i.sale_unit_code || ''}`)
            .sort()
            .join('|');
          const promoMatches =
            (promoInput === '' && !existingOrder.promotion_id) ||
            (promoInput !== '' &&
              (promoInput.toUpperCase() === String(existingOrder.promotion_code || '').toUpperCase() ||
                promoInput === existingOrder.promotion_id));
          const voucherMatches =
            (voucherInput === '' && !existingOrder.voucher_id) ||
            (voucherInput !== '' &&
              (voucherInput.toUpperCase() === String(existingOrder.voucher_code || '').toUpperCase() ||
                voucherInput === existingOrder.voucher_id));
          const existingPayments = existingOrder.payments || [];
          const refMatches = paymentLegs
            ? existingPayments.length === paymentLegs.length && paymentLegs.every((leg) => existingPayments.some((stored) =>
                stored.method === leg.method && stored.amount === leg.amount && stored.received_amount === leg.receivedAmount &&
                stored.payment_ref.toLowerCase() === leg.paymentRef.toLowerCase()))
            : existingPayments.length <= 1 && (paymentMethod === 'CASH' ||
              paymentRef.toLowerCase() === String(existingOrder.payment_ref || '').trim().toLowerCase());
          const redeemMatches = redeemPoints === (Number(existingOrder.points_redeemed) || 0);
          const compatible =
            actor.id === existingOrder.cashier_id && reqItemsSig === existingItemsSig &&
            paymentMethod === existingOrder.payment_method &&
            (customerId || '') === (existingOrder.customer_id || '') &&
            promoMatches &&
            voucherMatches &&
            refMatches &&
            redeemMatches &&
            (!offlineSoldAt || !existingOrder.offline_sold_at || offlineSoldAt === existingOrder.offline_sold_at);
          assertRule(
            compatible,
            `Khóa chống trùng lặp (Idempotency-Key: "${idempotencyKey}") đã được dùng cho hóa đơn "${existingOrder.id}" với nội dung giỏ hàng hoặc phương thức thanh toán khác (F-08A).`,
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
          );
          if (reconciliation) {
            assertRule(existingOrder.offline_receipt_id === offlineReceiptId && existingOrder.offline_sold_at === offlineSoldAt &&
              existingOrder.shift_id === input.offlineQuote.shiftId,
            'Dữ liệu phiếu không khớp hóa đơn đã đồng bộ.', 409, 'OFFLINE_RECEIPT_CONFLICT');
          }
          if (offlineReceiptId) {
            assertRule(yield this.repos.orders.attachOfflineReceipt(existingOrder.id, offlineReceiptId),
              'Mã phiếu offline đã được liên kết với giao dịch khác.', 409, 'OFFLINE_RECEIPT_CONFLICT');
            existingOrder.offline_receipt_id = offlineReceiptId;
          }
          const replayCust = existingOrder.customer_id
            ? this.repos.customers.findById(existingOrder.customer_id)
            : null;
          return {
            order: existingOrder,
            idempotentReplay: true,
            customerBalanceAfter: replayCust ? Number(replayCust.loyalty_points) || 0 : null,
          };
        }
      }

      // F-07C: Quét lô hết hạn trước khi kiểm tra tồn khả dụng bán hàng
      if (this.repos.batches && typeof this.repos.batches.sweepExpiredBatches === 'function') {
        this.repos.batches.sweepExpiredBatches(todayYmdVn());
      }

      let activeCust = null;
      if (customerId) {
        activeCust = this.repos.customers.findById(customerId);
        assertRule(Boolean(activeCust), `Khách hàng mã "${customerId}" không tồn tại.`, 400);
        assertRule(
          activeCust.status === 'HoatDong',
          `Khách hàng "${activeCust.name}" đang tạm ngừng, không thể gắn hóa đơn.`,
          400,
        );
      }

      // Bước 1: Kiểm tra tồn kho khả dụng + đóng băng giá bán & giá vốn trực tiếp từ DB (không tin giá từ client)
      const seen = new Set();
      const resolvedLines = [];
      let requiresDiscountApproval = false;
      for (const raw of rawItems) {
        const productId = String(raw?.productId || raw?.product_id || raw?.id || '').trim();
        assertRule(productId.length > 0, 'Thiếu mã sản phẩm trong đơn hàng.', 400);
        assertRule(!seen.has(productId), `Sản phẩm "${productId}" bị trùng dòng trong cùng đơn hàng.`, 400);
        seen.add(productId);

        const requestedQty = parsePositiveInt(raw?.qty, `Số lượng bán của ${productId}`);
        const lineDiscount = parseNonNegativeInt(raw?.lineDiscount ?? 0, `Giảm giá dòng hàng ${productId}`);

        const product = this.repos.products.findById(productId);
        assertRule(Boolean(product), `Sản phẩm mã "${productId}" không tồn tại.`, 400);
        assertRule(
          product.status === 'DangKinhDoanh',
          `Sản phẩm "${product.name}" (${product.sku}) đã ngừng kinh doanh, không thể bán (BR-03).`,
          400,
        );

        const { unit, baseQuantity: qty } = resolveProductQuantity(this.repos.products, productId, requestedQty, raw?.unitCode);
        const availableStock = Number(product.stock_qty) || 0;
        const today = todayYmdVn();
        const fefoBatches = this.repos.batches ? this.repos.batches.findSalableFefo(product.id, today) : [];
        const expiredBatches = this.repos.batches ? this.repos.batches.findExpiredByProduct(product.id, today) : [];
        const salableBatchQty = fefoBatches.reduce((s, b) => s + (Number(b.qty_remaining) || 0), 0);
        const expiredQty = expiredBatches.reduce((s, b) => s + (Number(b.qty_remaining) || 0), 0);
        const hasBatchRows = fefoBatches.length > 0 || expiredBatches.length > 0;
        const effectiveAvailable = hasBatchRows ? Math.min(availableStock, salableBatchQty) : availableStock;

        if (qty > effectiveAvailable) {
          if (hasBatchRows && qty > salableBatchQty && expiredQty > 0) {
            assertRule(
              false,
              `Sản phẩm "${product.name}" (${product.sku}) chỉ còn ${salableBatchQty} đv còn hạn sử dụng (đã khóa bán ${expiredQty} đv hết hạn — cần xuất hủy lô hết hạn). Không thể bán ${qty} đv.`,
              400,
              'INSUFFICIENT_STOCK',
            );
          }
          assertRule(
            false,
            `Không đủ tồn kho khả dụng cho "${product.name}" (${product.sku}): yêu cầu ${qty}, tồn khả dụng ${effectiveAvailable}${hasBatchRows ? ` (tồn sổ ${availableStock}, tồn lô còn hạn ${salableBatchQty})` : ''}. Nghiêm cấm xuất âm kho (BR-03).`,
            400,
            'INSUFFICIENT_STOCK',
          );
        }

        const saleUnitPrice = unit?.sale_price ?? product.sale_price;
        const unitPriceSnapshot = Math.round(saleUnitPrice / (unit?.conversion_factor ?? 1));
        const unitCostSnapshot = product.cost_price;
        const lineGross = requestedQty * saleUnitPrice;
        assertRule(Number.isSafeInteger(lineGross), 'Thành tiền dòng hàng vượt giới hạn.', 400);
        assertRule(
          lineDiscount <= lineGross,
          `Giảm giá dòng hàng của "${product.name}" vượt quá thành tiền dòng hàng.`,
          400,
        );

        // M4 Patch (Điểm 1): Giới hạn giảm giá dòng hàng theo RBAC & THAM_SO (TyLeGiamGiaDongToiDa)
        if (lineDiscount > 0 && actor.role_code === 'CASHIER') {
          const maxPct = this._getMaxCashierLineDiscountPct();
          const maxAllowed = Math.round((lineGross * maxPct) / 100);
          if (lineDiscount > maxAllowed) {
            assertRule(input?.overrideToken, `Vượt hạn mức giảm giá tay của Thu ngân cho "${product.name}": tối đa ${maxPct}%. Yêu cầu Quản lý phê duyệt bằng PIN.`,
              403, 'SUPERVISOR_OVERRIDE_REQUIRED');
            requiresDiscountApproval = true;
          }
        }

        // Lập kế hoạch trừ lô theo nguyên tắc FEFO (hạn sử dụng gần nhất xuất trước)
        const batchDeductions = [];
        if (fefoBatches.length > 0) {
          let remain = qty;
          for (const b of fefoBatches) {
            if (remain <= 0) break;
            const take = Math.min(remain, Number(b.qty_remaining) || 0);
            if (take > 0) {
              batchDeductions.push({
                batchId: b.id,
                batchCode: b.batch_code,
                expiryDate: b.expiry_date || '',
                beforeQty: Number(b.qty_remaining) || 0,
                takeQty: take,
                afterQty: (Number(b.qty_remaining) || 0) - take,
                status: b.status,
              });
              remain -= take;
            }
          }
        }

        resolvedLines.push({
          product,
          qty,
          oldStock: availableStock,
          newStock: availableStock - qty,
          batchDeductions,
          lineDiscount,
          lineGross,
          saleUnit: unit ? { code: unit.unit_code, name: unit.unit_name, qty: requestedQty,
            factor: unit.conversion_factor, price: saleUnitPrice } : null,
          unitPriceSnapshot,
          unitCostSnapshot,
        });
      }

      // Bước 2: Tính Tạm tính, kiểm tra lại Voucher HOẶC Khuyến mãi (XOR) & tính VAT từ THAM_SO (BR-04)
      const discountApprovedBy = requiresDiscountApproval
        ? (yield this.consumeLineDiscountApproval(actor, input.overrideToken)) : null;
      const baseSubtotal = resolvedLines.reduce(
        (sum, l) => sum + (l.lineGross - l.lineDiscount),
        0,
      );

      let appliedPromo = null;
      let appliedPromoProductIds = [];
      let appliedVoucher = null;
      let discountMode = 'NONE';
      let invoiceDiscount = 0;
      const checkoutToday = todayYmdVn();

      if (voucherInput) {
        const validatedV = this.validateVoucher(voucherInput, baseSubtotal, customerId);
        appliedVoucher = validatedV.voucherRow;
        discountMode = 'VOUCHER';
        invoiceDiscount = validatedV.discountAmount;
      } else if (promoInput) {
        // F-03: Invoke the single shared scoped promotion engine used by both preview and checkout
        const validatedP = this.validatePromotionForSubtotal(promoInput, baseSubtotal, new Date(), {
          resolvedLines,
        });
        appliedPromo = validatedP.promoRow;
        appliedPromoProductIds = validatedP.productIds || [];
        discountMode = 'PROMOTION';
        invoiceDiscount = validatedP.discountAmount;
      }

      const loyaltyCfg = this._getLoyaltyConfig();
      const afterPromo = Math.max(0, baseSubtotal - invoiceDiscount);
      let pointsDiscount = 0;
      if (redeemPoints > 0) {
        assertRule(
          loyaltyCfg.enabled,
          'Chương trình tích điểm hiện đang tắt trong Thiết lập hệ thống.',
          400,
        );
        assertRule(
          Boolean(activeCust),
          'Phải chọn khách hàng thành viên trước khi quy đổi điểm thưởng.',
          400,
        );
        assertRule(
          redeemPoints >= loyaltyCfg.minRedeemPoints,
          `Số điểm quy đổi tối thiểu là ${loyaltyCfg.minRedeemPoints} điểm.`,
          400,
        );
        const currentCustPoints = Number(activeCust.loyalty_points) || 0;
        if (redeemPoints > currentCustPoints) {
          throw new NghiepVuException(
            `Khách hàng "${activeCust.name}" chỉ còn ${currentCustPoints} điểm, không đủ để đổi ${redeemPoints} điểm.`,
            409,
            'INSUFFICIENT_POINTS',
          );
        }
        const rawPointsDiscount = redeemPoints * loyaltyCfg.pointValue;
        const maxPointsDiscount = Math.floor((afterPromo * loyaltyCfg.maxRedeemPct) / 100);
        assertRule(
          rawPointsDiscount <= maxPointsDiscount && rawPointsDiscount <= afterPromo,
          `Số tiền giảm từ điểm (${rawPointsDiscount.toLocaleString('vi-VN')} ₫) vượt quá giới hạn tối đa ${loyaltyCfg.maxRedeemPct}% tiền hàng (${maxPointsDiscount.toLocaleString('vi-VN')} ₫).`,
          400,
        );
        pointsDiscount = rawPointsDiscount;
      }

      const taxRate = this._getTaxRate();
      const afterDiscount = Math.max(0, afterPromo - pointsDiscount);
      const { lines: lineFinancials, taxAmount, totalAmount } = allocateCheckoutLineFinancials({
        resolvedLines,
        discountMode,
        appliedPromo,
        promoProductIds: appliedPromoProductIds,
        today: checkoutToday,
        invoiceDiscount,
        pointsDiscount,
        defaultRate: taxRate,
      });
      const pointsEarned =
        loyaltyCfg.enabled && activeCust && loyaltyCfg.earnAmountPerPoint > 0
          ? Math.floor(totalAmount / loyaltyCfg.earnAmountPerPoint)
          : 0;
      const pricing = {
        subtotal: baseSubtotal,
        invoiceDiscount,
        pointsDiscount,
        afterDiscount,
        taxRate,
        taxAmount,
        totalAmount,
      };

      if (offlineReceiptId) {
        const quote = input.offlineQuote;
        const quotedLines = new Map(quote.lines.map((line) => [line?.productId, line]));
        const sameLines = resolvedLines.every((line, index) => {
          const quoted = quotedLines.get(line.product.id);
          const tax = lineFinancials[index];
          const unitPrice = line.saleUnit?.price ?? line.product.sale_price;
          return quoted && quoted.unitPrice === unitPrice && quoted.conversionFactor === (line.saleUnit?.factor ?? 1) &&
            quoted.taxRate === tax.taxRate && quoted.taxCategory === tax.taxCategory;
        });
        assertRule(sameLines && quote.totalAmount === pricing.totalAmount,
          'Giá, thuế hoặc ưu đãi của phiếu offline đã thay đổi. Cần đối chiếu giao dịch.', 409, 'OFFLINE_PRICE_CONFLICT');
      }

      // Bước 3: Kiểm tra thanh toán đủ 100% một lần (BR-05 & BƯỚC 3)
      if (input?.paidAmount !== undefined && input?.paidAmount !== null && input?.paidAmount !== '') {
        const paidAmt = parseNonNegativeInt(input.paidAmount, 'Số tiền thanh toán');
        assertRule(
          paidAmt >= pricing.totalAmount,
          `POS chỉ hỗ trợ thanh toán đủ 100% một lần (${pricing.totalAmount.toLocaleString('vi-VN')} ₫), không hỗ trợ thanh toán một phần (${paidAmt.toLocaleString('vi-VN')} ₫).`,
          400,
        );
      }

      let cashReceived = pricing.totalAmount;
      let cashChange = 0;
      if (paymentLegs) {
        assertRule(paymentLegs.reduce((sum, leg) => sum + leg.amount, 0) === pricing.totalAmount,
          'Tổng các khoản thanh toán phải bằng đúng tổng hóa đơn.', 400, 'PAYMENT_TOTAL_MISMATCH');
        const cash = paymentLegs.find((leg) => leg.method === 'CASH');
        cashReceived = cash?.receivedAmount ?? 0;
        cashChange = cash?.changeAmount ?? 0;
      } else if (paymentMethod === 'CASH') {
        cashReceived = parseNonNegativeInt(
          input?.cashReceived !== undefined ? input.cashReceived : input?.received,
          'Tiền khách đưa',
        );
        assertRule(
          cashReceived >= pricing.totalAmount,
          `Tiền khách đưa (${cashReceived.toLocaleString('vi-VN')} ₫) nhỏ hơn Tổng thanh toán (${pricing.totalAmount.toLocaleString('vi-VN')} ₫). Thiếu ${(pricing.totalAmount - cashReceived).toLocaleString('vi-VN')} ₫ (BR-05).`,
          400,
        );
        cashChange = cashReceived - pricing.totalAmount;
      } else {
        assertRule(
          paymentRef.length >= 3 && paymentRef.length <= 100,
          `Thanh toán ${PAYMENT_METHOD_LABELS[paymentMethod]} bắt buộc nhập Mã tham chiếu giao dịch (tối thiểu 3 ký tự) (BR-05).`,
          400,
        );
      }
      const payments = paymentLegs || [
        { method: paymentMethod, amount: pricing.totalAmount, paymentRef: paymentMethod === 'CASH' ? '' : paymentRef,
          receivedAmount: cashReceived, changeAmount: cashChange },
      ];
      for (const leg of payments) {
        const dupRef = leg.paymentRef && (yield this.repos.orders.findByPaymentRef(leg.paymentRef));
        assertRule(!dupRef, `Mã giao dịch "${leg.paymentRef}" đã được sử dụng${dupRef?.branch_id === currentBranch() ? ` cho hóa đơn "${dupRef.id}"` : ''}.`,
          409, 'DUPLICATE_PAYMENT_REF');
      }

      // F-05C: Dùng ca đang mở, hoặc ca gốc đã chốt khi quản lý xác nhận đối chiếu phiếu offline.
      if (options.closedShiftReview) {
        assertRule(payments.some((leg) => leg.method === 'CASH' && leg.amount > 0),
          'Ca không phù hợp với giao dịch.', 409, 'OPEN_SHIFT_REQUIRED');
        throw new NghiepVuException('Phiếu thu tiền mặt thuộc ca gốc đã chốt.', 409, 'OFFLINE_SHIFT_CONFLICT');
      }
      const openShift = this.repos.shifts?.findOpenByCashier(actor.id);
      let saleShift = openShift;
      let offlineCashAmount = 0;
      if (reconciliation) {
        saleShift = this.repos.shifts.findById(String(input.offlineQuote.shiftId || ''));
        assertRule(saleShift?.status === 'DaDong' && saleShift.cashier_id === actor.id && saleShift.register_id === currentRegister(),
          'Ca gốc phải là ca đã chốt của thu ngân tại quầy này.', 409, 'INVALID_OFFLINE_RECONCILIATION_SHIFT');
        assertRule(saleShift.closed_at && offlineSoldAt <= saleShift.closed_at,
          'Thời điểm bán trên phiếu offline sau lúc chốt ca.', 400, 'INVALID_OFFLINE_SOLD_AT');
        offlineCashAmount = payments.find((leg) => leg.method === 'CASH').amount;
        assertRule(offlineCashAmount > 0, 'Phiếu không có tiền mặt cần đối chiếu.', 400, 'INVALID_OFFLINE_RECONCILIATION');
      }
      if (offlineReceiptId && paymentMethod === 'CASH') {
        assertRule(saleShift && input.offlineQuote.shiftId === saleShift.id,
          'Phiếu thu tiền mặt thuộc ca khác hoặc ca gốc đã chốt.', 409, 'OFFLINE_SHIFT_CONFLICT');
        assertRule(!offlineSoldAt || offlineSoldAt >= saleShift.opened_at,
          'Thời điểm bán trên phiếu offline trước lúc mở ca.', 400, 'INVALID_OFFLINE_SOLD_AT');
      }
      if (paymentMethod === 'CASH') {
        assertRule(
          Boolean(saleShift),
          'Chưa mở ca bán hàng — bắt buộc mở ca trước khi thu Tiền mặt (CASH) để đối soát két tiền (F-05C).',
          409,
          'OPEN_SHIFT_REQUIRED',
        );
      }

      // Bước 4: Lưu Hóa đơn & Chi tiết hóa đơn (Price Snapshot + F-02 Scoped Line Allocation Snapshot)
      const order = yield this.repos.orders.create(
        {
          customer_id: customerId,
          cashier_id: actor.id,
          shift_id: saleShift?.id || null,
          discount_mode: discountMode,
          promotion_id: appliedPromo ? appliedPromo.id : null,
          voucher_id: appliedVoucher ? appliedVoucher.id : null,
          subtotal: pricing.subtotal,
          invoice_discount: pricing.invoiceDiscount,
          points_redeemed: redeemPoints,
          points_discount: pricing.pointsDiscount,
          points_earned: pointsEarned,
          point_value_snapshot: loyaltyCfg.pointValue,
          tax_rate: pricing.taxRate,
          tax_amount: pricing.taxAmount,
          total_amount: pricing.totalAmount,
          payment_method: paymentMethod,
          cash_received: cashReceived,
          cash_change: cashChange,
          payment_ref: paymentRef,
          idempotency_key: idempotencyKey,
          offline_sold_at: offlineSoldAt,
          status: 'DaThanhToan',
          note,
          created_at: options._createdAtOverride || undefined,
        },
        resolvedLines.map((l, idx) => ({
          product_id: l.product.id,
          product_name_snapshot: l.product.name,
          unit_price_snapshot: l.unitPriceSnapshot,
          unit_cost_snapshot: l.unitCostSnapshot,
          sale_unit: l.saleUnit,
          qty: l.qty,
          line_discount: l.lineDiscount,
          promo_discount: lineFinancials[idx].promoDiscount,
          pre_tax_line_total: lineFinancials[idx].preTaxLineTotal,
          paid_line_total: lineFinancials[idx].paidLineTotal,
          tax_rate: lineFinancials[idx].taxRate,
          tax_category: lineFinancials[idx].taxCategory,
          taxable_amount: lineFinancials[idx].taxableAmount,
          tax_amount: lineFinancials[idx].taxAmount,
        })),
        payments,
      );
      if (offlineReceiptId) {
        assertRule(yield this.repos.orders.attachOfflineReceipt(order.id, offlineReceiptId),
          'Mã phiếu offline đã được liên kết với giao dịch khác.', 409, 'OFFLINE_RECEIPT_CONFLICT');
        order.offline_receipt_id = offlineReceiptId;
      }
      if (reconciliation) {
        const adjustment = { orderId: order.id, shiftId: saleShift.id, amount: offlineCashAmount,
          approvedBy: reconciliation.approvedBy, reason: reconciliation.reason, createdAt: order.created_at };
        yield this.repos.posControl.addOfflineAdjustment(adjustment);
        yield this.repos.auditLogs.append({ actor, action: 'OFFLINE_CASH_RECONCILED', entityType: 'CashierShift',
          entityId: saleShift.id, detail: offlineReceiptId, after: { ...adjustment, offlineReceiptId } });
      }

      // Bước 5 & 6: Trừ tồn kho theo FEFO (mỗi lô 1 dòng Thẻ kho BAN_HANG kèm mã lô) + lưu truy xuất lô order_item_batches (F-04)
      const orderItemIdByProduct = new Map((order.items || []).map((oi) => [oi.product_id, oi.id]));
      const orderBatchAllocations = [];
      for (const l of resolvedLines) {
        if (l.batchDeductions && l.batchDeductions.length > 0 && this.repos.batches) {
          let runningStock = l.oldStock;
          for (const bd of l.batchDeductions) {
            const nextStatus = bd.afterQty === 0 ? 'DaHet' : bd.status;
            yield this.repos.batches.updateQtyAndStatus(bd.batchId, bd.afterQty, nextStatus);
            const afterStep = runningStock - bd.takeQty;
            yield this.repos.stockMovements.append({
              productId: l.product.id,
              stockBefore: runningStock,
              delta: -bd.takeQty,
              stockAfter: afterStep,
              docType: 'BAN_HANG',
              docId: order.id,
              batchCode: bd.batchCode,
              actorId: actor.id,
              actorName: actor.full_name,
              note: `Bán hàng POS (FEFO) · HĐ ${order.id} · Lô ${bd.batchCode}${bd.expiryDate ? ` (HSD ${bd.expiryDate})` : ''} (${PAYMENT_METHOD_LABELS[paymentMethod]})`,
            });
            orderBatchAllocations.push({
              orderItemId: orderItemIdByProduct.get(l.product.id) || null,
              productId: l.product.id,
              batchId: bd.batchId,
              batchCode: bd.batchCode,
              expiryDate: bd.expiryDate || '',
              qty: bd.takeQty,
              costPrice: l.unitCostSnapshot,
              createdAt: order.created_at,
            });
            runningStock = afterStep;
          }
          yield this.repos.products.updateStock(l.product.id, l.newStock);
        } else {
          yield this.repos.products.updateStock(l.product.id, l.newStock);
          yield this.repos.stockMovements.append({
            productId: l.product.id,
            stockBefore: l.oldStock,
            delta: -l.qty,
            stockAfter: l.newStock,
            docType: 'BAN_HANG',
            docId: order.id,
            actorId: actor.id,
            actorName: actor.full_name,
            note: `Bán hàng POS · Hóa đơn ${order.id} (${PAYMENT_METHOD_LABELS[paymentMethod]})`,
          });
        }
      }
      if (orderBatchAllocations.length > 0 && typeof this.repos.orders.recordItemBatches === 'function') {
        yield this.repos.orders.recordItemBatches(order.id, orderBatchAllocations);
      }

      // Bước 7: Tăng lượt dùng khuyến mãi hoặc ghi nhận sử dụng Voucher
      if (appliedPromo) {
        yield this.repos.promotions.incrementUsedCount(appliedPromo.id);
      }
      if (appliedVoucher) {
        yield this.repos.vouchers.recordRedemption({
          voucherId: appliedVoucher.id,
          orderId: order.id,
          customerId,
          discountAmount: pricing.invoiceDiscount,
        });
      }

      // Bước 7b: Cập nhật sổ cái điểm thưởng khách hàng (đổi điểm trước, tích điểm sau)
      let customerBalanceAfter = activeCust ? Number(activeCust.loyalty_points) || 0 : null;
      if (activeCust && (redeemPoints > 0 || pointsEarned > 0)) {
        let runningPts = Number(activeCust.loyalty_points) || 0;
        if (redeemPoints > 0) {
          runningPts -= redeemPoints;
          yield this.repos.customerPoints.append({
            customerId: activeCust.id,
            type: 'REDEEM',
            deltaPoints: -redeemPoints,
            balanceAfter: runningPts,
            orderId: order.id,
            actorId: actor.id,
            actorName: actor.full_name || actor.username,
            note: `Đổi ${redeemPoints} điểm (-${pricing.pointsDiscount.toLocaleString('vi-VN')} ₫) tại HĐ ${order.id}`,
          });
        }
        if (pointsEarned > 0) {
          runningPts += pointsEarned;
          yield this.repos.customerPoints.append({
            customerId: activeCust.id,
            type: 'EARN',
            deltaPoints: pointsEarned,
            balanceAfter: runningPts,
            orderId: order.id,
            actorId: actor.id,
            actorName: actor.full_name || actor.username,
            note: `Tích ${pointsEarned} điểm từ HĐ ${order.id} (${pricing.totalAmount.toLocaleString('vi-VN')} ₫)`,
          });
        }
        yield this.repos.customers.updatePoints(activeCust.id, runningPts);
        customerBalanceAfter = runningPts;
      }

      // Hook kiểm thử rollback nguyên tử trong test nội bộ (không gọi từ HTTP)
      if (typeof options._beforeCommitHook === 'function') {
        options._beforeCommitHook();
      }

      const totalLineDiscount = resolvedLines.reduce((s, l) => s + l.lineDiscount, 0);
      yield this.repos.auditLogs.append({
        actor,
        action: 'ORDER_CHECKOUT',
        entityType: 'Order',
        entityId: order.id,
        detail: `Thanh toán POS ${order.id}: ${resolvedLines.length} mặt hàng, tổng ${pricing.totalAmount.toLocaleString('vi-VN')} ₫ (${PAYMENT_METHOD_LABELS[paymentMethod]}${appliedVoucher ? `, Voucher ${appliedVoucher.code}` : appliedPromo ? `, KM ${appliedPromo.code}` : ''}${redeemPoints > 0 ? `, đổi ${redeemPoints}đ (-${pricing.pointsDiscount.toLocaleString('vi-VN')} ₫)` : ''}${pointsEarned > 0 ? `, +${pointsEarned}đ` : ''}${totalLineDiscount > 0 ? `, giảm dòng hàng ${totalLineDiscount.toLocaleString('vi-VN')} ₫` : ''})`,
        after: {
          orderId: order.id,
          shiftId: saleShift?.id || null,
          discountMode,
          subtotal: pricing.subtotal,
          totalLineDiscount,
          invoiceDiscount: pricing.invoiceDiscount,
          pointsRedeemed: redeemPoints,
          pointsDiscount: pricing.pointsDiscount,
          pointsEarned,
          customerBalanceAfter,
          taxAmount: pricing.taxAmount,
          totalAmount: pricing.totalAmount,
          paymentMethod,
          discountApprovedBy,
          promotionCode: appliedPromo?.code || null,
          voucherCode: appliedVoucher?.code || null,
        },
      });

      return { order, idempotentReplay: false, customerBalanceAfter };
    }.bind(this);
    return this.runCheckoutWrite(write, result => this.checkoutResponse(result));
  }

  consumeLineDiscountApproval(actor, token) {
    return consumeSupervisorOverride(this.repos, actor, 'LINE_DISCOUNT', token);
  }

  runCheckoutWrite(write, project) {
    const result = withTransaction(this.db, () => {
      const steps = write();
      let step = steps.next();
      while (!step.done) step = steps.next(step.value);
      return step.value;
    });
    return project(result);
  }

  checkoutResponse(txResult) {

    const storeConfig = this.systemService ? this.systemService.getPublicStoreConfig() : null;
    const dto = toOrderDetailDto(txResult.order, { canViewCost: false, storeConfig });
    if (txResult.customerBalanceAfter !== null && txResult.customerBalanceAfter !== undefined) {
      dto.customerBalanceAfter = txResult.customerBalanceAfter;
    }
    return txResult.idempotentReplay ? { ...dto, idempotentReplay: true } : dto;
  }

  /**
   * BR-05: Cấm thanh toán lặp lần 2 trên hóa đơn đã thanh toán.
   */
  payOrder(_actor, orderId) {
    const existing = this.repos.orders.findById(orderId);
    if (!existing) throw new NotFoundException(`Không tìm thấy hóa đơn mã "${orderId}".`);
    if (['DaThanhToan', 'TraMotPhan', 'DaHoanTra'].includes(existing.status)) {
      throw new ConflictException(
        `Hóa đơn "${orderId}" đã được thanh toán (${ORDER_STATUS_LABELS[existing.status] || existing.status}) — nghiêm cấm thanh toán lặp lần 2 (BR-05).`,
      );
    }
    throw new ConflictException(`Hóa đơn "${orderId}" ở trạng thái ${existing.status}, không thể thanh toán.`);
  }

  forbidOrderMutation(orderId) {
    const existing = this.repos.orders.findById(orderId);
    if (!existing) throw new NotFoundException(`Không tìm thấy hóa đơn mã "${orderId}".`);
    throw new ForbiddenException(
      `Hóa đơn "${orderId}" đã thanh toán — nghiêm cấm chỉnh sửa hoặc xóa hóa đơn đã phát hành (BR-05).`,
    );
  }

  // ─── RETURNS (BR-05, BR-06, BR-07, BR-08) ──────────────────────────────────

  listReturns(filters = {}) {
    const fromDate = String(filters.fromDate || '').trim();
    const toDate = String(filters.toDate || '').trim();
    validateDateRange(fromDate, toDate);

    const rows = this.repos.returns.list({
      pagination: filters.pagination,
      search: filters.search || '',
      status: filters.status || '',
      orderId: filters.orderId || '',
      fromDate,
      toDate,
    });
    const sumRow = this.repos.returns.getSummary();
    return {
      items: rows.map(toReturnSummaryDto),
      summary: {
        total: Number(sumRow.total) || 0,
        pendingCount: Number(sumRow.pending_count) || 0,
        approvedCount: Number(sumRow.approved_count) || 0,
        rejectedCount: Number(sumRow.rejected_count) || 0,
        totalRefunded: Number(sumRow.total_refunded) || 0,
      },
    };
  }

  getReturn(id) {
    const found = this.repos.returns.findById(id);
    if (!found) throw new NotFoundException(`Không tìm thấy phiếu trả hàng mã "${id}".`);
    return toReturnDetailDto(found);
  }

  _assertWithinReturnWindow(order, nowDate = new Date()) {
    const windowDays = this._getReturnWindowDays();
    const orderMs = new Date(order.created_at).getTime();
    const elapsedDays = (nowDate.getTime() - orderMs) / 86400000;
    assertRule(
      elapsedDays <= windowDays,
      `Hóa đơn "${order.id}" đã quá thời hạn trả hàng ${windowDays} ngày (đã qua ${Math.floor(elapsedDays)} ngày theo cấu hình SoNgayChoPhepTraHang trong THAM_SO) (BR-05).`,
      400,
    );
  }

  createReturn(actor, input, options = {}) {
    const orderId = String(input?.orderId || '').trim();
    const reason = String(input?.reason || '').trim();
    const restock = input?.restock !== false && input?.restock !== 'damaged_or_expired' && input?.restock !== 0;
    const rawItems = input?.items;

    assertRule(orderId.length > 0, 'Vui lòng nhập mã hóa đơn gốc cần trả hàng (*).', 400);
    assertRule(reason.length >= 3 && reason.length <= 300, 'Vui lòng nhập lý do trả hàng (tối thiểu 3 ký tự) (*).', 400);
    assertRule(Array.isArray(rawItems) && rawItems.length >= 1, 'Vui lòng chọn ít nhất 1 sản phẩm và số lượng cần trả (> 0).', 400);

    const created = this.runOpsTransaction(function* () {
      const order = yield this.repos.orders.findById(orderId);
      if (!order) throw new NotFoundException(`Không tìm thấy hóa đơn gốc mã "${orderId}".`);
      assertRule(
        ['DaThanhToan', 'TraMotPhan'].includes(order.status),
        `Hóa đơn "${orderId}" ở trạng thái ${ORDER_STATUS_LABELS[order.status] || order.status}, không đủ điều kiện lập phiếu trả hàng (BR-05).`,
        400,
      );

      const refNow = options._createdAtOverride ? new Date(options._createdAtOverride) : new Date();
      this._assertWithinReturnWindow(order, refNow);

      const pendingMap = yield this.repos.returns.getPendingQtyMap(orderId);
      const allocatedRefundMap =
        typeof this.repos.returns.getRefundedLineAmountMap === 'function'
          ? (yield this.repos.returns.getRefundedLineAmountMap(orderId, { includePending: true }))
          : new Map();
      const paidMap = allocateOrderPaidTotals(order);
      const orderItemMap = new Map((order.items || []).map((i) => [i.product_id, i]));

      const seen = new Set();
      const returnLines = [];
      let totalRefund = 0;

      for (const raw of rawItems) {
        const productId = String(raw?.productId || raw?.product_id || raw?.id || '').trim();
        assertRule(productId.length > 0, 'Thiếu mã sản phẩm trong phiếu trả hàng.', 400);
        assertRule(!seen.has(productId), `Sản phẩm "${productId}" bị trùng lặp trong phiếu trả hàng.`, 400);
        seen.add(productId);

        const orderItem = orderItemMap.get(productId);
        assertRule(Boolean(orderItem), `Sản phẩm "${productId}" không nằm trong hóa đơn "${orderId}".`, 400);
        // BƯỚC 3: Chặn trả hàng cho sản phẩm không hỗ trợ đổi trả (non_returnable = 1)
        const prodRow = yield this.repos.products.findById(productId);
        assertRule(
          Number(orderItem.non_returnable) !== 1 && Number(prodRow?.non_returnable) !== 1,
          `Sản phẩm "${orderItem.product_name_snapshot}" thuộc nhóm không áp dụng đổi trả (hàng tươi sống / dễ hỏng / chính sách không đổi trả).`,
          400,
        );

        const qty = parsePositiveInt(raw?.qty, `Số lượng trả của ${orderItem.product_name_snapshot}`);
        const purchased = Number(orderItem.qty) || 0;
        const alreadyReturned = Number(orderItem.returned_qty) || 0;
        const pendingQty = pendingMap.get(productId) || 0;
        const maxReturnable = Math.max(0, purchased - alreadyReturned - pendingQty);

        assertRule(
          qty <= maxReturnable,
          `Số lượng trả của "${orderItem.product_name_snapshot}" (${qty}) vượt quá số lượng còn có thể trả (${maxReturnable} = đã mua ${purchased} − đã trả ${alreadyReturned}${pendingQty ? ` − đang chờ duyệt ${pendingQty}` : ''}) (BR-05).`,
          400,
        );

        // F-08D: Phân bổ phần dư làm tròn chính xác đến 0 ₫ khi trả hết số lượng còn lại của dòng hàng
        const paidLineTotal = paidMap.get(productId) || 0;
        const alreadyAllocatedAmt = allocatedRefundMap.get(productId) || 0;
        const remainingLineAmt = Math.max(0, paidLineTotal - alreadyAllocatedAmt);
        const refundLineAmount =
          qty === maxReturnable
            ? remainingLineAmt
            : Math.min(remainingLineAmt, Math.floor((remainingLineAmt * qty) / maxReturnable));

        totalRefund += refundLineAmount;
        returnLines.push({
          product_id: productId,
          qty,
          refund_line_amount: refundLineAmount,
        });
      }

      const ret = (yield this.repos.returns.create(
        {
          order_id: orderId,
          created_by: actor.id,
          reason,
          restock,
          refund_amount: totalRefund,
          created_at: options._createdAtOverride || undefined,
        },
        returnLines,
      ));

      (yield this.repos.auditLogs.append({
        actor,
        action: 'RETURN_CREATE',
        entityType: 'Return',
        entityId: ret.id,
        detail: `Lập phiếu trả hàng ${ret.id} cho hóa đơn ${orderId} (${returnLines.length} mặt hàng, dự kiến hoàn ${totalRefund.toLocaleString('vi-VN')} ₫ — Chờ duyệt)`,
        after: { returnId: ret.id, orderId, restock, refundAmount: totalRefund, status: 'ChoDuyet' },
      }));

      return ret;
    }.bind(this));

    return this.projectOpsResult(created, toReturnDetailDto);
  }

  /**
   * BR-05 & BR-06: Xác nhận phiếu trả hàng trong 1 Transaction nguyên tử:
   * (1) Kiểm tra lại hạn trả hàng theo mốc lập phiếu (returnSlip.created_at) & số lượng trả <= đã mua - đã trả
   * (2) Cập nhật returned_qty trên order_items và trạng thái hóa đơn (TraMotPhan / DaHoanTra)
   * (3) Nếu hàng nguyên vẹn (restock=1): cộng hoàn tồn kho + ghi LichSuTonKho (TRA_HANG)
   * (4) Chuyển phiếu trả sang DaXacNhan + ghi AuditLog (RETURN_APPROVE)
   */
  approveReturn(actor, id, options = {}) {
    const approved = this.runOpsTransaction(function* () {
      const existing = yield this.repos.returns.findById(id);
      if (!existing) throw new NotFoundException(`Không tìm thấy phiếu trả hàng mã "${id}".`);
      if (existing.status !== 'ChoDuyet') {
        throw new ConflictException(
          `Chỉ được duyệt phiếu trả hàng ở trạng thái Chờ duyệt. Phiếu "${id}" hiện ở trạng thái ${existing.status}.`,
        );
      }
      // F-08B: Separation of duties — creator cannot self-approve their own return request
      if (existing.created_by && existing.created_by === actor.id) {
        throw new ForbiddenException(
          `Người lập phiếu trả hàng "${id}" không được tự duyệt phiếu của chính mình (nguyên tắc tách bạch nhiệm vụ — F-08B). Vui lòng để Quản lý / Admin khác xác nhận.`,
        );
      }

      const order = yield this.repos.orders.findById(existing.order_id);
      if (!order) throw new NotFoundException(`Không tìm thấy hóa đơn gốc "${existing.order_id}".`);
      // M4 Patch (Điểm 2): Chốt hạn trả hàng theo thời điểm lập phiếu (existing.created_at) thay vì now
      this._assertWithinReturnWindow(order, new Date(existing.created_at));

      const orderItemMap = new Map((order.items || []).map((i) => [i.product_id, i]));
      const restockChanges = [];
      const today = todayYmdVn();

      for (const item of existing.items) {
        const orderItem = orderItemMap.get(item.product_id);
        assertRule(Boolean(orderItem), `Sản phẩm "${item.product_id}" không còn thuộc hóa đơn gốc.`, 400);
        const purchased = Number(orderItem.qty) || 0;
        const alreadyReturned = Number(orderItem.returned_qty) || 0;
        const qty = Number(item.qty);
        assertRule(
          qty <= purchased - alreadyReturned,
          `Số lượng trả (${qty}) của "${item.product_name}" vượt quá số lượng còn lại có thể trả (${purchased - alreadyReturned}) (BR-05).`,
          400,
        );

        yield this.repos.orders.incrementItemReturnedQty(order.id, item.product_id, qty);

        let restockedQty = 0;
        if (existing.restock) {
          yield this.repos.batches?.sweepExpiredBatches(today, item.product_id);
          const product = yield this.repos.products.findById(item.product_id);
          assertRule(Boolean(product), `Sản phẩm "${item.product_id}" không tồn tại.`, 400);
          const warnDays = Number((yield this.repos.thamSo?.findByCode?.('SoNgayCanhBaoCanDate'))?.gia_tri) || 14;
          const allocations =
            typeof this.repos.orders.findItemBatches === 'function'
              ? (yield this.repos.orders.findItemBatches(order.id, item.product_id))
              : [];

          if (this.repos.batches && allocations.length > 0) {
            // F-04: Restore strictly to exact sold FEFO batch allocations; quarantine if already expired
            const totalAllocAvail = allocations.reduce(
              (s, a) => s + Math.max(0, (Number(a.qty) || 0) - (Number(a.returned_qty) || 0)),
              0,
            );
            assertRule(
              totalAllocAvail >= qty,
              `Số lượng trả (${qty}) của "${item.product_name}" vượt quá số lượng lô đã xuất còn có thể hoàn (${totalAllocAvail}) (F-04).`,
              409,
              'BATCH_RETURN_EXCEEDS_SOLD',
            );

            let remain = qty;
            let runningStock = Number(product.stock_qty) || 0;
            for (const alloc of allocations) {
              if (remain <= 0) break;
              const avail = Math.max(0, (Number(alloc.qty) || 0) - (Number(alloc.returned_qty) || 0));
              if (avail <= 0) continue;
              const restoreQty = Math.min(remain, avail);
              const changed = yield this.repos.orders.incrementItemBatchReturnedQty(alloc.id, restoreQty);
              assertRule(changed === 1, `Xung đột hoàn lô "${alloc.batch_code}" (vượt số lượng đã bán).`, 409);

              const origBatch = yield this.repos.batches.findById(alloc.batch_id);
              const effExpiry = String(origBatch ? origBatch.expiry_date : alloc.expiry_date || '').trim();
              const isExpiredLot = effExpiry !== '' && effExpiry <= today;
              const lotCode = origBatch ? origBatch.batch_code : alloc.batch_code;

              if (isExpiredLot) {
                // Food-Safety Guard: Original batch has expired -> quarantine, NEVER inflate salable stock or fabricate expiry
                if (origBatch) {
                  (yield this.repos.batches.updateQtyAndStatus(
                    origBatch.id,
                    (Number(origBatch.qty_remaining) || 0) + restoreQty,
                    'HetHan',
                  ));
                }
                if (typeof this.repos.products.addDamagedStock === 'function') {
                  yield this.repos.products.addDamagedStock(product.id, restoreQty);
                }
                const syncedStock = yield this.repos.batches.syncProductSalableStock(product.id, today);
                (yield this.repos.stockMovements.append({
                  productId: product.id,
                  stockBefore: runningStock,
                  delta: 0,
                  stockAfter: syncedStock,
                  docType: 'TRA_HANG_HET_HAN',
                  docId: id,
                  batchCode: lotCode,
                  actorId: actor.id,
                  actorName: actor.full_name,
                  note: `Cách ly hàng trả đã quá hạn (${restoreQty} đv) · HĐ ${order.id} · Lô gốc ${lotCode} (HSD ${effExpiry}) không hoàn tồn bán được: ${existing.reason}`,
                }));
                restockChanges.push({
                  productId: product.id,
                  sku: product.sku,
                  batchId: alloc.batch_id,
                  batchCode: lotCode,
                  expiryDate: effExpiry,
                  quarantinedQty: restoreQty,
                  oldStock: runningStock,
                  delta: 0,
                  newStock: syncedStock,
                });
                runningStock = syncedStock;
              } else {
                restockedQty += restoreQty;
                const daysLeft = effExpiry ? diffDaysYmd(today, effExpiry) : null;
                const nextStatus = daysLeft !== null && daysLeft <= warnDays ? 'CanDate' : 'ConHan';
                if (origBatch) {
                  (yield this.repos.batches.updateQtyAndStatus(
                    origBatch.id,
                    (Number(origBatch.qty_remaining) || 0) + restoreQty,
                    nextStatus,
                  ));
                } else {
                  (yield this.repos.batches.create({
                    batchCode: lotCode || `LO-TH-${id}-${product.sku}`,
                    productId: product.id,
                    mfgDate: '',
                    expiryDate: effExpiry,
                    initialQty: restoreQty,
                    qtyRemaining: restoreQty,
                    unitCost: Number(alloc.cost_price) || Number(product.cost_price) || 0,
                    status: nextStatus,
                  }));
                }
                const syncedStock = yield this.repos.batches.syncProductSalableStock(product.id, today);
                (yield this.repos.stockMovements.append({
                  productId: product.id,
                  stockBefore: runningStock,
                  delta: restoreQty,
                  stockAfter: syncedStock,
                  docType: 'TRA_HANG',
                  docId: id,
                  batchCode: lotCode,
                  actorId: actor.id,
                  actorName: actor.full_name,
                  note: `Xác nhận trả hàng nguyên vẹn ${id} từ hóa đơn ${order.id} · Hoàn đúng lô gốc ${lotCode}${effExpiry ? ` (HSD ${effExpiry})` : ''}: ${existing.reason}`,
                }));
                restockChanges.push({
                  productId: product.id,
                  sku: product.sku,
                  batchId: alloc.batch_id,
                  batchCode: lotCode,
                  expiryDate: effExpiry,
                  oldStock: runningStock,
                  delta: restoreQty,
                  newStock: syncedStock,
                });
                runningStock = syncedStock;
              }
              remain -= restoreQty;
            }
          } else {
            // Safe legacy fallback (orders created prior to order_item_batches): NEVER fabricate +180d expiry
            const oldStock = Number(product.stock_qty) || 0;
            let restockBatchCode = '';
            let quarantinedLegacy = false;
            if (this.repos.batches) {
              const salable = yield this.repos.batches.findSalableFefo(product.id, today);
              if (Number(product.has_expiry) === 0) {
                const noExpTarget = salable.find((b) => !b.expiry_date) || salable[0];
                if (noExpTarget) {
                  (yield this.repos.batches.updateQtyAndStatus(
                    noExpTarget.id,
                    Number(noExpTarget.qty_remaining) + qty,
                    noExpTarget.status === 'DaHet' ? 'ConHan' : noExpTarget.status,
                  ));
                  restockBatchCode = noExpTarget.batch_code;
                } else {
                  const createdBatch = (yield this.repos.batches.create({
                    batchCode: `LO-TH-${id}-${product.sku}`,
                    productId: product.id,
                    mfgDate: today,
                    expiryDate: '',
                    initialQty: qty,
                    qtyRemaining: qty,
                    unitCost: Number(product.cost_price) || 0,
                    status: 'ConHan',
                  }));
                  restockBatchCode = createdBatch.batch_code;
                }
                yield this.repos.batches.syncProductSalableStock(product.id, today);
              } else if (salable.length > 0) {
                // Conservative FEFO: assign to earliest-expiry existing salable lot (never extend to farthest lot)
                const targetBatch = salable[0];
                (yield this.repos.batches.updateQtyAndStatus(
                  targetBatch.id,
                  Number(targetBatch.qty_remaining) + qty,
                  targetBatch.status === 'DaHet' ? 'ConHan' : targetBatch.status,
                ));
                restockBatchCode = targetBatch.batch_code;
                yield this.repos.batches.syncProductSalableStock(product.id, today);
              } else {
                // No traceable lot and no active salable batch for perishable SKU -> quarantine (never fabricate expiry)
                quarantinedLegacy = true;
                if (typeof this.repos.products.addDamagedStock === 'function') {
                  yield this.repos.products.addDamagedStock(product.id, qty);
                }
                yield this.repos.batches.syncProductSalableStock(product.id, today);
              }
            } else {
              yield this.repos.products.updateStock(product.id, oldStock + qty);
            }
            const newStock = Number((yield this.repos.products.findById(product.id))?.stock_qty) || 0;
            restockedQty = quarantinedLegacy ? 0 : qty;
            (yield this.repos.stockMovements.append({
              productId: product.id,
              stockBefore: oldStock,
              delta: quarantinedLegacy ? 0 : qty,
              stockAfter: newStock,
              docType: quarantinedLegacy ? 'TRA_HANG_KHONG_RO_HSD' : 'TRA_HANG',
              docId: id,
              batchCode: restockBatchCode,
              actorId: actor.id,
              actorName: actor.full_name,
              note: quarantinedLegacy
                ? `Cách ly hàng trả không rõ lô/HSD (${qty} đv) từ HĐ ${order.id}: ${existing.reason}`
                : `Xác nhận trả hàng nguyên vẹn ${id} từ hóa đơn ${order.id}${restockBatchCode ? ` · Lô ${restockBatchCode}` : ''}: ${existing.reason}`,
            }));
            restockChanges.push({
              productId: product.id,
              sku: product.sku,
              batchCode: restockBatchCode,
              oldStock,
              delta: quarantinedLegacy ? 0 : qty,
              newStock,
            });
          }
          if (restockedQty > 0) {
            const stockBefore = Number(product.stock_qty) || 0;
            const costBefore = Number(product.cost_price) || 0;
            const returnedUnitCost = Number(orderItem.unit_cost_snapshot ?? costBefore);
            (yield this.repos.products.update(product.id, {
              cost_price: computeWeightedAverageCost(stockBefore, costBefore, restockedQty, returnedUnitCost),
            }));
          }
        } else {
          // Hàng lỗi/hư hỏng không nhập lại kho bán được -> cộng vào kho hàng lỗi (damaged_stock_qty)
          if (typeof this.repos.products.addDamagedStock === 'function') {
            yield this.repos.products.addDamagedStock(item.product_id, qty);
          }
        }
        yield this.repos.returns.setItemRestockedQuantity(item.id, restockedQty);
      }

      const refreshedOrder = yield this.repos.orders.findById(order.id);
      const allReturned = (refreshedOrder.items || []).every(
        (i) => Number(i.returned_qty) >= Number(i.qty),
      );
      yield this.repos.orders.updateStatus(order.id, allReturned ? 'DaHoanTra' : 'TraMotPhan');
      if (allReturned && order.status !== 'DaHoanTra') {
        if (order.voucher_id && typeof this.repos.vouchers?.rollbackRedemptionForOrder === 'function') {
          yield this.repos.vouchers.rollbackRedemptionForOrder(order.voucher_id, order.id);
        }
        if (order.promotion_id && typeof this.repos.promotions?.decrementUsedCount === 'function') {
          yield this.repos.promotions.decrementUsedCount(order.promotion_id);
        }
      }

      // Quyết toán điểm thưởng trả hàng zero-loss (hoàn điểm đã đổi -> thu hồi điểm đã tích -> cấn trừ tiền nếu thiếu điểm)
      const baseRefund = Number(existing.refund_amount) || 0;
      let pointsRestored = 0;
      let actualClawback = 0;
      let pointShortfallDeduction = 0;
      let finalRefundAmount = baseRefund;
      let loyaltyBalanceAfter = null;

      const orderPointsRedeemed = Number(order.points_redeemed) || 0;
      const orderPointsEarned = Number(order.points_earned) || 0;
      if (order.customer_id && (orderPointsRedeemed > 0 || orderPointsEarned > 0)) {
        const cust = yield this.repos.customers.findById(order.customer_id);
        if (cust) {
          const prevTotals = yield this.repos.returns.getApprovedPointReturnTotals(order.id);
          const prevRestored = Number(prevTotals.restoredTotal) || 0;
          const prevClawed = Number(prevTotals.clawedTotal) || 0;

          const orderTotal = Number(order.total_amount) || 0;
          let returnRatio = orderTotal > 0 ? Math.min(1, (prevTotals.grossRefundTotal + baseRefund) / orderTotal) : 0;
          if (orderTotal <= 0 && !allReturned) {
            const totalQtyOrdered = (refreshedOrder.items || []).reduce((s, i) => s + (Number(i.qty) || 0), 0);
            const returnedQty = (refreshedOrder.items || []).reduce((s, i) => s + (Number(i.returned_qty) || 0), 0);
            returnRatio = totalQtyOrdered > 0 ? Math.min(1, returnedQty / totalQtyOrdered) : 0;
          }

          const settledRatio = allReturned ? 1 : returnRatio;
          pointsRestored = Math.max(0, Math.floor(orderPointsRedeemed * settledRatio) - prevRestored);
          const unitPointVal = Number(order.point_value_snapshot) > 0
            ? Number(order.point_value_snapshot) : this._getLoyaltyConfig().pointValue;
          const remainingRecovery = Math.max(0, (Math.floor(orderPointsEarned * settledRatio) - prevClawed) *
            unitPointVal - prevTotals.shortfallTotal);
          const pointsClawbackTarget = Math.floor(remainingRecovery / unitPointVal);

          let runningBalance = Number(cust.loyalty_points) || 0;
          if (pointsRestored > 0) {
            runningBalance += pointsRestored;
            (yield this.repos.customerPoints.append({
              customerId: cust.id,
              type: 'RETURN_RESTORE',
              deltaPoints: pointsRestored,
              balanceAfter: runningBalance,
              orderId: order.id,
              returnId: id,
              actorId: actor.id,
              actorName: actor.full_name || actor.username,
              note: `Hoàn lại ${pointsRestored} điểm đã đổi từ HĐ ${order.id} (phiếu trả ${id})`,
            }));
          }

          actualClawback = Math.min(runningBalance, pointsClawbackTarget);
          pointShortfallDeduction = Math.min(baseRefund, remainingRecovery - actualClawback * unitPointVal);
          finalRefundAmount = Math.max(0, baseRefund - pointShortfallDeduction);

          if (actualClawback > 0) {
            runningBalance -= actualClawback;
            (yield this.repos.customerPoints.append({
              customerId: cust.id,
              type: 'RETURN_CLAWBACK',
              deltaPoints: -actualClawback,
              balanceAfter: runningBalance,
              orderId: order.id,
              returnId: id,
              actorId: actor.id,
              actorName: actor.full_name || actor.username,
              note: `Thu hồi ${actualClawback} điểm đã tích từ HĐ ${order.id} (phiếu trả ${id}${pointShortfallDeduction > 0 ? `, cấn trừ thiếu điểm ${pointShortfallDeduction.toLocaleString('vi-VN')} ₫` : ''})`,
            }));
          }

          if (pointsRestored > 0 || actualClawback > 0) {
            yield this.repos.customers.updatePoints(cust.id, runningBalance);
          }
          loyaltyBalanceAfter = runningBalance;
        }
      }

      // F-05A & F-07: Stamp refund_shift_id to ONE active open shift paying out physical cash; block 409 if no shift is open
      const cashTender = order.payments?.length
        ? order.payments.find((leg) => leg.method === 'CASH')?.amount ?? 0
        : order.payment_method === 'CASH' ? order.total_amount : 0;
      const previousRefunds = order.returns.filter((ret) => ret.status === 'DaXacNhan');
      const previousTotal = previousRefunds.reduce((sum, ret) => sum + ret.refund_amount, 0);
      const previousCash = previousRefunds.reduce((sum, ret) => sum +
        (ret.cash_refund_amount ?? (order.payment_method === 'CASH' ? ret.refund_amount : 0)), 0);
      const cashRefundAmount = cashTender === order.total_amount ? finalRefundAmount :
        Math.max(0, Math.min(finalRefundAmount, Math.round((previousTotal + finalRefundAmount) * cashTender /
          order.total_amount) - previousCash));
      let refundShiftId = null;
      if ((cashRefundAmount > 0 || (order.payment_method === 'CASH' && order.total_amount === 0)) && this.repos.shifts) {
        const requestedShiftId = String(options?.refundShiftId || '').trim();
        if (requestedShiftId) {
          const explicitShift = yield this.repos.shifts.findById(requestedShiftId);
          if (!explicitShift || explicitShift.status !== 'DangMo') {
            throw new ConflictException(
              `Ca thu ngân "${requestedShiftId}" không tồn tại hoặc đã đóng, không thể nhận chi hoàn tiền mặt.`,
            );
          }
          refundShiftId = explicitShift.id;
        } else {
          const actorOpenShift = yield this.repos.shifts.findOpenByCashier(actor.id);
          const creatorOpenShift =
            !actorOpenShift && existing.created_by && existing.created_by !== actor.id
              ? (yield this.repos.shifts.findOpenByCashier(existing.created_by))
              : null;
          if (actorOpenShift) {
            refundShiftId = actorOpenShift.id;
          } else if (creatorOpenShift) {
            refundShiftId = creatorOpenShift.id;
          } else {
            const openShifts = yield this.repos.shifts.list({ status: 'DangMo', limit: 5 });
            if (openShifts.length === 1) {
              refundShiftId = openShifts[0].id;
            } else if (openShifts.length > 1) {
              throw new ConflictException(
                'Hiện có nhiều ca thu ngân đang mở tại cửa hàng. Vui lòng chọn rõ mã ca chi hoàn tiền mặt (refundShiftId).',
              );
            }
          }
        }
        if (!refundShiftId) {
          throw new NghiepVuException(
            'Không thể duyệt hoàn trả đơn hàng Tiền mặt khi chưa có ca thu ngân nào đang mở để hạch toán két tiền. Vui lòng mở ca trước khi chi hoàn tiền mặt.',
            409,
            'NO_OPEN_SHIFT_FOR_CASH_REFUND',
          );
        }
      }

      const returnedGross = yield this.repos.returns.getRefundedLineAmountMap(order.id, { includePending: false });
      const soldTaxLines = new Map(order.items.map((line) => [line.product_id, line]));
      for (const item of existing.items) {
        const sold = soldTaxLines.get(item.product_id);
        if (!sold?.tax_category) continue;
        const previousGross = returnedGross.get(item.product_id) ?? 0;
        const amount = Number(item.refund_line_amount) || 0;
        const soldGross = sold.paid_line_total;
        const taxBaseAt = (gross) => soldGross > 0 ? Math.round(gross * sold.taxable_amount / soldGross) : 0;
        const taxableAmount = taxBaseAt(previousGross + amount) - taxBaseAt(previousGross);
        (yield this.repos.returns.setItemTaxSnapshot(item.id, {
          taxRate: sold.tax_rate,
          taxCategory: sold.tax_category,
          taxableAmount,
          taxAmount: amount - taxableAmount,
        }));
      }

      const finalRet = (yield this.repos.returns.updateStatus(id, 'DaXacNhan', {
        approved_by: actor.id,
        resolved_at: new Date().toISOString(),
        refund_shift_id: refundShiftId,
        cash_refund_amount: cashRefundAmount,
        adjustment_einvoice_code: 'RF-DC-' + id,
        refund_amount: finalRefundAmount,
        points_restored: pointsRestored,
        points_clawback: actualClawback,
        point_shortfall_deduction: pointShortfallDeduction,
      }));

      if (typeof options._beforeCommitHook === 'function') {
        options._beforeCommitHook();
      }

      (yield this.repos.auditLogs.append({
        actor,
        action: 'RETURN_APPROVE',
        entityType: 'Return',
        entityId: id,
        detail: `Xác nhận trả hàng ${id} (HĐ ${order.id}, hoàn ${finalRefundAmount.toLocaleString('vi-VN')} ₫${pointShortfallDeduction > 0 ? ` (cấn trừ thiếu điểm ${pointShortfallDeduction.toLocaleString('vi-VN')} ₫)` : ''}${refundShiftId ? ` · Ca ${refundShiftId}` : ''}, ${existing.restock ? 'xử lý hoàn kho theo lô gốc' : 'hàng lỗi không hoàn tồn'})`,
        before: { status: 'ChoDuyet' },
        after: {
          status: 'DaXacNhan',
          orderStatus: allReturned ? 'DaHoanTra' : 'TraMotPhan',
          refundAmount: finalRefundAmount,
          baseRefundAmount: baseRefund,
          pointsRestored,
          pointsClawback: actualClawback,
          pointShortfallDeduction,
          loyaltyBalanceAfter,
          refundShiftId,
          restockChanges,
        },
      }));

      return finalRet;
    }.bind(this));

    return this.projectOpsResult(approved, toReturnDetailDto);
  }

  rejectReturn(actor, id, rejectReason = '') {
    const rejected = this.runOpsTransaction(function* () {
      const existing = yield this.repos.returns.findById(id);
      if (!existing) throw new NotFoundException(`Không tìm thấy phiếu trả hàng mã "${id}".`);
      if (existing.status !== 'ChoDuyet') {
        throw new ConflictException(`Phiếu trả hàng "${id}" không ở trạng thái Chờ duyệt, không thể từ chối.`);
      }
      const clean = String(rejectReason || '').trim();
      const nextReason = clean ? `${existing.reason} · Lý do từ chối: ${clean}` : existing.reason;

      const updated = (yield this.repos.returns.updateStatus(id, 'TuChoi', {
        approved_by: actor.id,
        resolved_at: new Date().toISOString(),
        reason: nextReason,
      }));

      (yield this.repos.auditLogs.append({
        actor,
        action: 'RETURN_REJECT',
        entityType: 'Return',
        entityId: id,
        detail: `Từ chối phiếu trả hàng ${id} (HĐ ${existing.order_id})${clean ? `: ${clean}` : ''}`,
        before: { status: 'ChoDuyet' },
        after: { status: 'TuChoi', rejectReason: clean },
      }));
      return updated;
    }.bind(this));
    return this.projectOpsResult(rejected, toReturnDetailDto);
  }
}

module.exports = {
  SalesService,
  resolveCheckoutIdempotencyKey,
  toShiftDto,
  closeShiftAmounts,
  parseNonNegativeInt,
  parsePositiveInt,
  calculateOrderPricing,
  computePromotionDiscount,
  PROMO_STATUS_LABELS,
  PROMO_SCOPE_LABELS,
  VOUCHER_STATUS_LABELS,
  SHIFT_STATUS_LABELS,
  ORDER_STATUS_LABELS,
  RETURN_STATUS_LABELS,
  PAYMENT_METHOD_LABELS,
};
