'use strict';

const login = document.querySelector('#login');
const workspace = document.querySelector('#workspace');
const logout = document.querySelector('#logout');
const view = document.querySelector('#view');
const feedback = document.querySelector('#feedback');
const day = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const amount = new Intl.NumberFormat('vi-VN');
const labels = { AWAITING_SUPPLIER: 'Chờ phản hồi', AWAITING_ERP: 'Chờ ERP xác nhận', AGREED: 'Đã thống nhất', CANCELLED: 'Đã hủy',
  PENDING: 'Chờ gửi', IN_PROGRESS: 'Đang gửi', RETRYING: 'Hẹn gửi lại', DELIVERED: 'Đã giao', DEAD_LETTER: 'Cần xử lý',
  ACCEPT_CREDIT: 'Đã chấp nhận credit', DISPUTE_CLAIM: 'Đã tranh chấp' };
const badgeClass = { DELIVERED: 'green', AGREED: 'green', ACCEPT_CREDIT: 'green', IN_PROGRESS: 'blue', AWAITING_ERP: 'blue',
  PENDING: 'yellow', RETRYING: 'yellow', AWAITING_SUPPLIER: 'yellow', DEAD_LETTER: 'red', CANCELLED: 'red', DISPUTE_CLAIM: 'red' };
function statusPill(code) {
  return el('span', labels[code] || code, { class: 'badge ' + (badgeClass[code] || '') });
}
let token = '';
let viewRequest = 0;

function el(tag, value = '', attributes = {}) {
  const node = document.createElement(tag);
  node.textContent = value;
  for (const [key, content] of Object.entries(attributes)) node.setAttribute(key, content);
  return node;
}

function message(text, error = false) {
  feedback.textContent = text;
  feedback.className = error ? 'error' : '';
}

function signedOut() {
  token = '';
  viewRequest++;
  view.replaceChildren();
  login.hidden = false;
  workspace.hidden = logout.hidden = true;
}

async function request(path, data) {
  const response = await fetch(path, { method: data === undefined ? 'GET' : 'POST', headers: {
    ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
  }, body: JSON.stringify(data) });
  const result = await response.json();
  if (response.status === 401 && token) signedOut();
  if (!response.ok) throw new Error(result.error?.message || 'Yêu cầu chưa hoàn tất.');
  return result;
}

function button(label, run) {
  const node = el('button', label, { type: 'button' });
  node.addEventListener('click', () => run().catch((error) => message(error.message, true)));
  return node;
}

function field(label, name, type = 'text', value = '', attributes = {}) {
  const node = el('label', label);
  node.append(el('input', '', { name, type, value, ...attributes }));
  return node;
}

function table(head, rows) {
  const box = el('div', '', { class: 'scroll' });
  const grid = el('table');
  const header = grid.createTHead().insertRow();
  header.append(...head.map((title) => el('th', title, { scope: 'col' })));
  const body = grid.createTBody();
  for (const fields of rows) {
    const row = body.insertRow();
    for (const value of fields) row.insertCell().append(value instanceof Node ? value : String(value ?? ''));
  }
  box.append(grid);
  return box;
}

function formPanel(title, fields, onSubmit) {
  const panel = el('details');
  const form = el('form');
  const save = el('button', 'Ghi và gửi', { type: 'submit' });
  form.append(...fields, save);
  panel.append(el('summary', title), form);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    const prev = save.textContent;
    save.disabled = true;
    save.textContent = 'Đang ghi nhận giao dịch. Vui lòng chờ.';
    try {
      await onSubmit(new FormData(form));
      message('Đã ghi chứng từ vào hàng đợi.');
    } catch (error) {
      message(error.message, true);
    } finally {
      save.disabled = false;
      save.textContent = prev;
    }
  });
  return panel;
}

function responseForm(order, action, label, save) {
  const fields = [field('Lý do', 'note', 'text', '', { maxlength: 300, ...(action === 'ACCEPT' ? {} : { required: '', minlength: 3 }) })];
  if (action === 'COUNTER') fields.push(field('Ngày giao đề xuất', 'eta', 'date', order.expectedDeliveryDate || day(), { required: '' }),
    table(['Sản phẩm', 'Số lượng', 'Đơn giá'], order.items.map((item, index) => [
      item.productName || item.productId, field('Đề xuất', 'qty-' + index, 'number', item.qty, { required: '', min: 1 }),
      field('VND', 'cost-' + index, 'number', item.unitCost, { required: '', min: 1 }),
    ])));
  return formPanel(label, fields, (form) => save('respond', { action, revision: order.revision, note: form.get('note'),
    ...(action === 'COUNTER' ? { expectedDeliveryDate: form.get('eta'), items: order.items.map((item, index) => ({
      productId: item.productId, qty: Number(form.get('qty-' + index)), unitCost: Number(form.get('cost-' + index)),
    })) } : {}) }));
}

function asnForm(order, save) {
  const list = el('div');
  let nextLine = 0;
  const addLine = async () => {
    const index = nextLine++;
    const row = el('div', '', { class: 'fields', 'data-manifest-line': index });
    const label = el('label', 'Sản phẩm');
    const select = el('select', '', { name: 'sku-' + index });
    for (const item of order.items) select.append(el('option', item.productName || item.productId, { value: item.productId }));
    label.append(select);
    row.append(label, field('Số lượng giao', 'qty-' + index, 'number', 1, { required: '', min: 1 }),
      field('Mã lô', 'batch-' + index, 'text', '', { required: '' }),
      field('Ngày sản xuất', 'mfg-' + index, 'date'), field('Hạn dùng', 'exp-' + index, 'date'),
      button('Bỏ dòng', async () => { if (list.children.length > 1) row.remove(); }));
    list.append(row);
  };
  void addLine();
  return formPanel('Lập ASN', [
    field('Số ASN', 'asn', 'text', '', { required: '' }), field('Hãng vận chuyển', 'carrier', 'text', '', { required: '' }),
    field('Mã theo dõi', 'tracking', 'text', '', { required: '' }), field('Ngày giao dự kiến', 'eta', 'date', day(), { required: '' }),
    list, button('Thêm dòng lô', addLine),
  ], (data) => save('asns', { asnNo: data.get('asn'), carrierName: data.get('carrier'), trackingNo: data.get('tracking'),
    expectedArrivalDate: data.get('eta'), lines: [...list.children].map((row) => {
      const key = row.dataset.manifestLine;
      return { productId: data.get('sku-' + key), batchCode: data.get('batch-' + key),
        mfgDate: data.get('mfg-' + key), expiryDate: data.get('exp-' + key), shippedQty: Number(data.get('qty-' + key)) };
    }) }));
}

function invoiceForm(order, asn, save) {
  return formPanel('Nộp hóa đơn · ' + asn.asnNo, [
    field('Số hóa đơn', 'invoiceNo', 'text', '', { required: '' }), field('Ngày hóa đơn', 'invoiceDate', 'date', day(), { required: '' }),
    table(['Lô', 'Số lượng tính tiền', 'Đơn giá', 'Tiền VAT'], asn.lines.map((line) => [
      line.batchCode, field('Số lượng', 'qty-' + line.lineNo, 'number', line.shippedQty, { min: 0, required: '' }),
      field('VND', 'cost-' + line.lineNo, 'number', order.items.find((item) => item.productId === line.productId).unitCost, { min: 0, required: '' }),
      field('VND', 'vat-' + line.lineNo, 'number', 0, { min: 0, required: '' }),
    ])),
  ], (data) => {
    const lines = asn.lines.map((line) => ({ lineNo: line.lineNo, qty: Number(data.get('qty-' + line.lineNo)),
      unitCost: Number(data.get('cost-' + line.lineNo)), vatAmount: Number(data.get('vat-' + line.lineNo)) })).filter((row) => row.qty > 0);
    const subtotal = lines.reduce((sum, row) => sum + row.qty * row.unitCost, 0);
    const vatAmount = lines.reduce((sum, row) => sum + row.vatAmount, 0);
    return save('invoices', { asnNo: asn.asnNo, invoiceNo: data.get('invoiceNo'), invoiceDate: data.get('invoiceDate'),
      subtotal, vatAmount, totalAmount: subtotal + vatAmount, lines });
  });
}

function setActiveNav(id) {
  for (const btnId of ['orders', 'outbox']) {
    const node = document.querySelector('#' + btnId);
    if (node) node.classList.toggle('active', btnId === id);
  }
}

async function orderList() {
  setActiveNav('orders');
  const callId = ++viewRequest;
  const { items } = await request('/api/orders');
  if (callId !== viewRequest) return;
  view.replaceChildren(el('h2', 'Đơn đặt hàng'), items.length ? table(['Chi nhánh', 'PO', 'Phiên bản', 'Trạng thái'], items.map((order) => [
    order.branchId, button(order.purchaseId, () => orderDetail(order)), order.revision, statusPill(order.status),
  ])) : el('p', 'Chưa nhận đơn đặt hàng nào.', { class: 'muted' }));
}

async function orderDetail(order) {
  const callId = ++viewRequest;
  const path = '/api/orders/' + order.branchId + '/' + order.purchaseId;
  const { item } = await request(path);
  if (callId !== viewRequest) return;
  const save = async (kind, payload) => {
    await request(path + '/' + kind, payload);
    await orderDetail(order);
  };
  view.replaceChildren(el('h2', item.purchaseId + ' · ' + item.branchId),
    el('p', labels[item.status] + ' · ' + item.correlationId + ' · Lần ' + item.revision, { class: 'muted' }),
    button('Làm mới PO', () => orderDetail(order)),
    table(['Sản phẩm', 'Số lượng', 'Đơn giá VND'], item.items.map((row) => [row.productName || row.productId, row.qty, amount.format(row.unitCost)])));
  if (item.status === 'AWAITING_SUPPLIER') {
    for (const [action, label] of [['ACCEPT', 'Xác nhận giao đủ'], ['COUNTER', 'Đề xuất lại'], ['REJECT', 'Từ chối PO']]) {
      view.append(responseForm(item, action, label, save));
    }
  }
  if (item.status === 'AGREED') view.append(asnForm(item, save));
  for (const asn of item.asns) {
    view.append(el('h3', 'ASN ' + asn.asnNo), el('p', [asn.carrierName, asn.trackingNo, asn.expectedArrivalDate,
      asn.receipt?.receiptId || 'Chờ nhận hàng', asn.invoice?.invoiceNo || 'Chờ hóa đơn'].join(' · ')));
    if (!asn.invoice) view.append(invoiceForm(item, asn, save));
  }
  for (const claim of item.claims) {
    view.append(el('h3', 'Debit note · ' + amount.format(claim.amount) + ' ₫'), el('p', claim.reason));
    if (claim.resolution) view.append(el('p', labels[claim.resolution.action]));
    else {
      view.append(formPanel('Chấp nhận credit', [field('Mã credit note', 'ref', 'text', '', { required: '', minlength: 3 })],
        (data) => save('claims', { debitNoteId: claim.debitNoteId, action: 'ACCEPT_CREDIT', creditRef: data.get('ref') })),
      formPanel('Tranh chấp', [field('Lý do', 'reason', 'text', '', { required: '', minlength: 3 })],
        (data) => save('claims', { debitNoteId: claim.debitNoteId, action: 'DISPUTE_CLAIM', reason: data.get('reason') })));
    }
  }
}

async function outbox() {
  setActiveNav('outbox');
  const callId = ++viewRequest;
  const { items } = await request('/api/b2b/outbox');
  if (callId !== viewRequest) return;
  const counts = {
    delivered: items.filter((r) => r.status === 'DELIVERED').length,
    pending: items.filter((r) => ['PENDING', 'IN_PROGRESS'].includes(r.status)).length,
    retrying: items.filter((r) => r.status === 'RETRYING').length,
    dlq: items.filter((r) => r.status === 'DEAD_LETTER').length,
  };
  const kpis = el('div', '', { class: 'kpis' });
  for (const [label, val] of [['Hoạt động / Đã giao', counts.delivered], ['Chờ gửi / Đang gửi', counts.pending], ['Đang thử lại', counts.retrying], ['Cần xử lý (DLQ)', counts.dlq]]) {
    const box = el('div', '', { class: 'kpi' });
    box.append(el('small', label), el('strong', String(val)));
    kpis.append(box);
  }
  const replayCell = (row) => {
    if (row.status !== 'DEAD_LETTER') return '';
    const f = el('form', '', { class: 'replay-inline' });
    const reasonIn = el('input', '', { name: 'reason', type: 'text', value: 'Gửi lại thủ công', maxlength: '300', 'aria-label': 'Lý do gửi lại' });
    const btn = el('button', 'Gửi lại', { type: 'submit' });
    f.append(reasonIn, btn);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await request('/api/b2b/outbox/' + row.eventId + '/replay', { reason: reasonIn.value.trim() || 'Gửi lại thủ công' });
        message('Đã đưa sự kiện vào hàng đợi gửi lại.');
        await outbox();
      } catch (err) {
        message(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
    return f;
  };
  view.replaceChildren(el('h2', 'Theo dõi đồng bộ'), kpis, button('Làm mới', outbox), items.length ?
    table(['Mã liên kết', 'Sự kiện', 'Lần gửi', 'Trạng thái', 'Thao tác'], items.map((row) => [
      row.correlationId, row.eventType, row.attempts,
      (() => {
        const wrap = el('div');
        wrap.append(statusPill(row.status));
        if (row.lastError) wrap.append(el('div', row.lastError, { class: 'muted' }));
        return wrap;
      })(),
      replayCell(row),
    ])) : el('p', 'Chưa có sự kiện gửi đi.', { class: 'muted' }));
}

login.addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = login.elements.password.value;
  login.reset();
  try {
    ({ token } = await request('/api/auth/login', { password }));
    login.hidden = true;
    workspace.hidden = logout.hidden = false;
    await orderList();
    message('');
  } catch (error) {
    message(error.message, true);
  }
});

for (const [id, handler] of [['orders', orderList], ['outbox', outbox]]) {
  document.querySelector('#' + id).addEventListener('click', () => handler().catch((error) => message(error.message, true)));
}
logout.addEventListener('click', async () => {
  try { await request('/api/auth/logout', {}); } catch { /* The local session still ends when offline. */ } finally {
    signedOut();
  }
});
