'use strict';

const { assertRule } = require('../bll/errors.js');
const { TOKEN } = require('./protocol.js');

function number(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) {
  assertRule(Number.isSafeInteger(value) && value >= min && value <= max, `${label} không hợp lệ.`, 400, 'B2B_INVALID_FIELD');
  return value;
}

function text(value, label, min = 1, max = 160) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  assertRule(trimmed.length >= min && trimmed.length <= max, `${label} không hợp lệ.`, 400, 'B2B_INVALID_FIELD');
  return trimmed;
}

function date(value, label) {
  const time = typeof value === 'string' ? Date.parse(value + 'T00:00:00.000Z') : NaN;
  assertRule(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value,
    `${label} không hợp lệ.`, 400, 'B2B_INVALID_DATE');
  return value;
}

function identifier(value, label) {
  assertRule(typeof value === 'string' && TOKEN.test(value), `${label} không hợp lệ.`, 400, 'B2B_INVALID_FIELD');
  return value;
}

function lines(value) {
  assertRule(Array.isArray(value) && value.length > 0 && value.length <= 250,
    'Chứng từ B2B cần có từ 1 đến 250 dòng.', 400, 'B2B_INVALID_LINES');
  return value;
}

function asnInput(input) {
  const items = lines(input?.lines).map((row, index) => {
    const mfgDate = row?.mfgDate ? date(row.mfgDate, 'Ngày sản xuất') : '';
    const expiryDate = row?.expiryDate ? date(row.expiryDate, 'Hạn dùng') : '';
    assertRule((!mfgDate && !expiryDate) || (mfgDate && expiryDate && expiryDate > mfgDate),
      'Ngày sản xuất và hạn dùng của lô không hợp lệ.', 400, 'B2B_INVALID_LOT');
    return { lineNo: index + 1, productId: identifier(row?.productId, 'Sản phẩm'),
      batchCode: text(row?.batchCode, 'Mã lô'), mfgDate, expiryDate, shippedQty: number(row?.shippedQty, 'Số lượng giao', 1, 1000000000) };
  });
  assertRule(new Set(items.map((row) => JSON.stringify([row.productId, row.batchCode]))).size === items.length,
    'ASN có nhiều dòng cho cùng sản phẩm và mã lô.', 400, 'B2B_INVALID_LOT');
  return {
    asnNo: identifier(input?.asnNo, 'Số ASN'), carrierName: text(input?.carrierName, 'Đơn vị vận chuyển'),
    trackingNo: text(input?.trackingNo, 'Mã theo dõi'),
    expectedArrivalDate: date(input?.expectedArrivalDate, 'Ngày dự kiến giao'),
    lines: items,
  };
}

function invoiceInput(input) {
  const items = lines(input?.lines).map((row) => {
    const qty = number(row?.qty, 'Số lượng hóa đơn', 1, 1000000000);
    const unitCost = number(row?.unitCost, 'Đơn giá hóa đơn');
    const net = number(qty * unitCost, 'Tiền dòng hóa đơn');
    return { lineNo: number(row?.lineNo, 'Dòng ASN', 1, 250), qty, unitCost,
      vatAmount: number(row?.vatAmount, 'Thuế dòng hóa đơn', 0, net) };
  });
  const subtotal = number(items.reduce((sum, item) => sum + item.qty * item.unitCost, 0), 'Tiền hàng hóa đơn');
  const vatAmount = number(items.reduce((sum, item) => sum + item.vatAmount, 0), 'Thuế hóa đơn');
  const totalAmount = number(subtotal + vatAmount, 'Tổng hóa đơn');
  assertRule(new Set(items.map((row) => row.lineNo)).size === items.length && input.subtotal === subtotal &&
    input.vatAmount === vatAmount && input.totalAmount === totalAmount,
  'Tổng hóa đơn hoặc dòng ASN không khớp.', 400, 'B2B_INVOICE_TOTAL_MISMATCH');
  return { asnNo: identifier(input.asnNo, 'Số ASN'), invoiceNo: identifier(input.invoiceNo, 'Số hóa đơn'),
    invoiceDate: date(input.invoiceDate, 'Ngày hóa đơn'), subtotal, vatAmount, totalAmount, lines: items };
}

function responseInput(payload, action) {
  const result = { revision: number(payload?.revision, 'Phiên bản PO', 1), action,
    note: text(payload?.note, 'Lý do phản hồi', action === 'ACCEPT' ? 0 : 3, 300) };
  if (action !== 'COUNTER') return result;
  result.expectedDeliveryDate = date(payload.expectedDeliveryDate, 'Ngày giao đề xuất');
  result.items = lines(payload.items).map((row) => {
    const qty = number(row?.qty, 'Số lượng đề xuất', 1, 1000000000);
    const unitCost = number(row?.unitCost, 'Đơn giá đề xuất', 1);
    number(qty * unitCost, 'Tiền dòng đề xuất');
    return { productId: identifier(row?.productId, 'Sản phẩm'), qty, unitCost };
  });
  number(result.items.reduce((sum, row) => sum + row.qty * row.unitCost, 0), 'Tổng tiền đề xuất');
  assertRule(new Set(result.items.map((row) => row.productId)).size === result.items.length,
    'Đề xuất có sản phẩm trùng.', 400, 'B2B_INVALID_LINES');
  return result;
}

module.exports = { number, text, date, identifier, lines, asnInput, invoiceInput, responseInput };
