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

function portalEmpty(title, subtitle) {
  const wrap = el('div', '', { class: 'portal-empty' });
  wrap.innerHTML = '<svg width="64" height="64" viewBox="0 0 80 80" fill="none" aria-hidden="true"><rect x="16" y="16" width="48" height="48" rx="12" fill="#F0FDFA" stroke="#99F6E4" stroke-width="1.5"/><path d="M29 33l11-6 11 6v14l-11 6-11-6V33Z" fill="#FFFFFF" stroke="#0F766E" stroke-width="1.75" stroke-linejoin="round"/><path d="M29 33l11 6 11-6M40 39v14" stroke="#0F766E" stroke-width="1.5" stroke-linecap="round"/></svg>';
  wrap.append(el('strong', title), el('p', subtitle, { class: 'muted' }));
  return wrap;
}

function orderStepper(item) {
  const wrap = el('div', '', { class: 'portal-stepper', role: 'list', 'aria-label': 'Tiến độ xử lý đơn hàng' });
  const hasAsn = (item.asns || []).length > 0;
  const hasInv = (item.asns || []).some((a) => Boolean(a.invoice));
  const agreed = item.status === 'AGREED' || hasAsn;
  const steps = [
    ['Nhận PO', 'done'],
    ['Xác nhận', agreed ? 'done' : item.status === 'AWAITING_SUPPLIER' ? 'active' : ''],
    ['Giao hàng ASN', hasAsn ? 'done' : agreed ? 'active' : ''],
    ['Hóa đơn & Đối chiếu', hasInv ? 'done' : hasAsn ? 'active' : ''],
  ];
  steps.forEach(([label, state], idx) => {
    const node = el('div', '', { class: 'portal-step ' + state, role: 'listitem' });
    node.append(el('span', state === 'done' ? '✓' : String(idx + 1), { class: 'step-dot' }), el('span', label));
    wrap.append(node);
  });
  return wrap;
}

async function orderList() {
  setActiveNav('orders');
  const callId = ++viewRequest;
  const { items } = await request('/api/orders');
  if (callId !== viewRequest) return;
  const head = el('div', '', { class: 'portal-view-head' });
  const refreshBtn = button('Làm mới', orderList);
  refreshBtn.className = 'btn-secondary';
  head.append(el('h2', 'Đơn đặt hàng (PO)'), refreshBtn);
  const kpis = el('div', '', { class: 'kpis' });
  const statsList = [
    ['Tổng đơn PO', items.length, ''],
    ['Chờ phản hồi', items.filter((o) => o.status === 'AWAITING_SUPPLIER').length, 'is-warn'],
    ['Đã thống nhất', items.filter((o) => o.status === 'AGREED').length, 'is-ok'],
    ['Đã hủy', items.filter((o) => o.status === 'CANCELLED').length, 'is-danger'],
  ];
  for (const [label, val, cls] of statsList) {
    const box = el('div', '', { class: 'kpi ' + cls });
    box.append(el('small', label), el('strong', String(val)));
    kpis.append(box);
  }
  view.replaceChildren(
    head,
    kpis,
    items.length
      ? table(['Chi nhánh', 'Mã PO', 'Phiên bản', 'Trạng thái'], items.map((order) => [
          order.branchId, button(order.purchaseId, () => orderDetail(order)), el('span', 'v' + order.revision, { class: 'num' }), statusPill(order.status),
        ]))
      : portalEmpty('Chưa nhận đơn đặt hàng nào', 'Các đơn PO từ hệ thống RetailFlow ERP sẽ xuất hiện tại đây.'),
  );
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
  const head = el('div', '', { class: 'portal-view-head' });
  const titleWrap = el('div');
  titleWrap.append(el('h2', item.purchaseId + ' · ' + item.branchId), el('p', item.correlationId + ' · Phiên bản ' + item.revision, { class: 'muted' }));
  const actWrap = el('div', '', { class: 'replay-inline' });
  const backBtn = button('← Danh sách PO', orderList);
  backBtn.className = 'btn-secondary';
  actWrap.append(statusPill(item.status), backBtn);
  head.append(titleWrap, actWrap);
  const refBtn = button('Làm mới PO', () => orderDetail(order));
  refBtn.className = 'btn-secondary';
  view.replaceChildren(
    head,
    refBtn,
    orderStepper(item),
    table(['Sản phẩm', 'Số lượng', 'Đơn giá (₫)'], item.items.map((row) => [
      row.productName || row.productId,
      el('span', amount.format(row.qty), { class: 'num' }),
      el('span', amount.format(row.unitCost) + ' ₫', { class: 'num' }),
    ])),
  );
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
  for (const [label, val, cls] of [['Hoạt động / Đã giao', counts.delivered, 'is-ok'], ['Chờ gửi / Đang gửi', counts.pending, ''], ['Đang thử lại', counts.retrying, 'is-warn'], ['Cần xử lý (DLQ)', counts.dlq, counts.dlq > 0 ? 'is-danger' : '']]) {
    const box = el('div', '', { class: 'kpi ' + cls });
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
  const head = el('div', '', { class: 'portal-view-head' });
  const refBtn = button('Làm mới', outbox);
  refBtn.className = 'btn-secondary';
  head.append(el('h2', 'Theo dõi đồng bộ & DLQ'), refBtn);
  view.replaceChildren(head, kpis, items.length ?
    table(['Mã liên kết', 'Sự kiện', 'Lần gửi', 'Trạng thái', 'Thao tác'], items.map((row) => [
      row.correlationId, row.eventType, row.attempts,
      (() => {
        const wrap = el('div');
        wrap.append(statusPill(row.status));
        if (row.lastError) wrap.append(el('div', row.lastError, { class: 'muted' }));
        return wrap;
      })(),
      replayCell(row),
    ])) : portalEmpty('Hàng đợi đồng bộ sạch', 'Chưa phát sinh sự kiện gửi đi hoặc lỗi cần xử lý.'));
}

login.addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = login.elements.password.value;
  login.reset();
  try {
    ({ token } = await request('/api/auth/login', { password }));
    login.hidden = true;
    workspace.hidden = logout.hidden = false;
    if (window.location.hash === '#outbox') await outbox();
    else await orderList();
    message('');
  } catch (error) {
    message(error.message, true);
  }
});

for (const [id, handler] of [['orders', orderList], ['outbox', outbox]]) {
  document.querySelector('#' + id).addEventListener('click', () => {
    if (window.location.hash !== '#' + id) history.replaceState(null, '', '#' + id);
    handler().catch((error) => message(error.message, true));
  });
}
window.addEventListener('hashchange', () => {
  if (!token) return;
  const run = window.location.hash === '#outbox' ? outbox : orderList;
  run().catch((error) => message(error.message, true));
});
logout.addEventListener('click', async () => {
  try { await request('/api/auth/logout', {}); } catch { /* The local session still ends when offline. */ } finally {
    signedOut();
  }
});
