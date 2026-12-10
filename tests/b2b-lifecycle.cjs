'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const day = (offset) => new Date(Date.now() + 7 * 3600000 + offset * 86400000).toISOString().slice(0, 10);

function client(base) {
  return async (path, { method = 'GET', token, branch, body, status = 200 } = {}) => {
    const response = await fetch(base + path, { method, signal: AbortSignal.timeout(5000), headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(branch ? { 'X-Branch-Id': branch } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path} → ${JSON.stringify(data.error || data)}`);
    return data;
  };
}

async function waitFor(description, operation) {
  for (let i = 0; i < 100; i++) {
    const result = await operation();
    if (result) return result;
    await delay(200);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function erpLogin(erp, username) {
  return (await erp('/api/auth/login', { method: 'POST', body: { username, password: '123456' } })).token;
}

async function supplierLogin(gateway, password) {
  return (await gateway('/api/auth/login', { method: 'POST', body: { password } })).token;
}

async function runLifecycle({ erp, gateway, password, gatewayWebhookUrl, partnerId, log = () => {}, beforeReceipts }) {
  const branch = 'CN02';
  const [admin, manager, operator] = await Promise.all([
    erpLogin(erp, 'admin'), erpLogin(erp, 'quanly'), supplierLogin(gateway, password),
  ]);
  await erp('/api/branches', { method: 'POST', token: admin, status: 201, body: { code: branch, name: 'B2B test branch' } });
  await erp('/api/staff/NV004/branch', { method: 'PATCH', token: admin, body: { branchId: branch } });
  const warehouse = await erpLogin(erp, 'kho');
  await erp('/api/b2b/suppliers/NCC003/terms', { method: 'PUT', token: manager,
    body: { partnerId, endpointUrl: gatewayWebhookUrl, leadTimeDays: 4, minShelfLifePct: 70 } });
  const erpPost = (path, token, body, status = 200) => erp(path, { method: 'POST', token, body, branch, status });
  const newPo = async (qty) => (await erpPost('/api/purchases', warehouse, { supplierId: 'NCC003',
    items: [{ productId: 'SP006', qty, unitCost: 1000, expiryDate: day(80) }] }, 201)).item;
  const po = await newPo(6);
  const receivePo = async (id) => waitFor('supplier PO ' + id, async () =>
    (await gateway('/api/orders', { token: operator })).items.find((row) => row.purchaseId === id && row.branchId === branch));
  const { item: dispatched } = await erpPost('/api/purchases/' + po.id + '/send', warehouse, {});
  const delivered = await receivePo(po.id);
  assert.equal(delivered.correlationId, dispatched.b2b.correlationId);
  const supplierPath = '/api/orders/' + branch + '/' + po.id;
  const send = (kind, body, status = 202) => gateway(supplierPath + '/' + kind, { method: 'POST', token: operator, body, status });
  const supplierDetail = async () => (await gateway(supplierPath, { token: operator })).item;
  await gateway('/api/orders/CN01/' + po.id, { token: operator, status: 404 });
  await send('respond', { action: 'COUNTER', revision: 1, note: 'Xác nhận giao theo hai chuyến',
    expectedDeliveryDate: day(1), items: [{ productId: 'SP006', qty: 6, unitCost: 1000 }] });
  const erpDetail = async () => (await erp('/api/purchases/' + po.id, { token: manager, branch })).item;
  await waitFor('ERP receives counter proposal', async () => (await erpDetail()).status === 'NCCPhanHoi');
  await erpPost('/api/purchases/' + po.id + '/agree', manager, {});
  await waitFor('supplier receives ERP agreement', async () => (await supplierDetail()).status === 'AGREED');
  log(`PO ${po.id}`, 'CN02 and supplier agreement exchanged');

  for (const [index, qty] of [[1, 2], [2, 4]]) {
    await send('asns', { asnNo: 'E2E-ASN-' + index, carrierName: 'Fixture logistics', trackingNo: 'TRACK-' + index,
      expectedArrivalDate: day(0), lines: [{ productId: 'SP006', batchCode: 'E2E-LOT-' + index, mfgDate: day(-1),
        expiryDate: day(90), shippedQty: qty }] });
    await send('invoices', { asnNo: 'E2E-ASN-' + index, invoiceNo: 'E2E-INV-' + index, invoiceDate: day(0),
      subtotal: qty * 1000, vatAmount: 0, totalAmount: qty * 1000, lines: [{ lineNo: 1, qty, unitCost: 1000, vatAmount: 0 }] });
  }
  await waitFor('two ASNs and invoices in ERP', async () => {
    const { asns } = (await erpDetail()).b2b;
    return asns.length === 2 && asns.every((row) => row.invoice_no);
  });
  await beforeReceipts?.();

  for (const [index, receivedQty, rejectedQty] of [[1, 2, 0], [2, 3, 1]]) {
    const { item: grn } = await erpPost('/api/grns', warehouse, { purchaseId: po.id, asnNo: 'E2E-ASN-' + index,
      items: [{ asnLineNo: 1, receivedQty, rejectedQty, qcNote: rejectedQty ? 'Lô rách bao bì' : '' }] }, 201);
    await erpPost('/api/grns/' + grn.id + '/confirm', manager, {});
  }
  const payables = async () => (await erp('/api/payables?supplierId=NCC003', { token: manager, branch })).items.filter((row) => row.purchaseId === po.id);
  const held = (await payables()).find((row) => row.matchStatus === 'VARIANCE_HOLD');
  assert.ok(held);
  const denied = await erpPost('/api/payables/' + held.id + '/pay', manager, { amount: 1 }, 409);
  assert.equal(denied.error.code, 'MATCH_VARIANCE_HOLD');
  const claim = await waitFor('supplier receives debit note', async () =>
    (await supplierDetail()).claims.find((row) => row.kind === 'DOCK_REJECTION'));
  assert.equal(claim.branchId, branch);
  await send('claims', { debitNoteId: claim.debitNoteId, action: 'ACCEPT_CREDIT', creditRef: 'E2E-CREDIT-' + po.id });
  const settled = await waitFor('ERP reconciles credit', async () => {
    const rows = await payables();
    return rows.length === 2 && rows.every((row) => row.matchStatus === 'MATCHED') && rows;
  });
  assert.deepEqual(settled.map((row) => row.totalAmount).sort((a, b) => a - b), [2000, 3000]);
  const settings = (await erp('/api/b2b/suppliers/NCC003/terms', { token: manager })).item;
  for (const row of settled) assert.equal(row.dueDate, day(settings.paymentTermsDays));
  const supplierReceipt = await waitFor('supplier receives both posted GRNs', async () => {
    const order = await supplierDetail();
    return order.asns.every((row) => row.receipt?.branchId === branch) && order;
  });
  assert.equal(supplierReceipt.claims[0].resolution.action, 'ACCEPT_CREDIT');
  log(`GRN ${settled.map((row) => row.receiptId).join(', ')}`, `MATCHED 2000 + 3000 VND; due ${settled[0].dueDate}; credit ${claim.amount} VND`);
  return { branch, po, manager, operator, warehouse, erpPost, newPo, receivePo, erpDetail, supplierDetail, settled };
}

module.exports = { client, waitFor, erpLogin, supplierLogin, runLifecycle };
