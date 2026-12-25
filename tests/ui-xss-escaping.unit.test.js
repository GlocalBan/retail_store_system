'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createContext, runInContext } = require('node:vm');

const input = '</option></select><img src=x onerror=1><button data-action="admin-wipe">';
const escaped = '&lt;/option&gt;&lt;/select&gt;&lt;img src=x onerror=1&gt;&lt;button data-action=&quot;admin-wipe&quot;&gt;';

function fixture() {
  const messages = [];
  const modal = { style: {}, showModal() {} };
  const ui = createContext({
    Retail: {},
    document: {
      addEventListener() {},
      querySelector: selector => selector === '#confirm-modal' ? modal : null,
    },
    window: {
      Notyf: class {
        success(text) { messages.push(['success', text]); }
        error(text) { messages.push(['error', text]); }
      },
    },
    hydrateIcons() {},
    setTimeout() {},
  });
  for (const file of ['src/core/context.js', 'src/shared/ui.js', 'src/features/purchases.js',
    'src/events/actions/sales.js', 'src/events/actions/returns.js']) {
    runInContext(readFileSync(join(__dirname, '..', file), 'utf8'), ui, { filename: file });
  }
  return { ui, messages, modal };
}

test('filterSelect keeps the label inside a single option', () => {
  const { ui } = fixture();
  const html = ui.filterSelect('supplier', [['S1', input]]);
  assert.ok(html.includes('>' + escaped + '</option>'));
  assert.doesNotMatch(html, /<img|<button/);
});

test('notify escapes both Notyf channels exactly once', () => {
  const { ui, messages } = fixture();
  ui.notify(input);
  ui.notify(input, true);
  assert.deepEqual(messages, [['success', escaped], ['error', escaped]]);
});

test('b2bStatus renders unknown status as text and preserves known labels', () => {
  const { ui } = fixture();
  assert.match(ui.b2bStatus('DELIVERED'), /Đã giao/);
  assert.ok(ui.b2bStatus(input).endsWith(escaped + '</span>'));
});

for (const action of ['promo-toggle-status', 'voucher-toggle-status', 'return-approve', 'return-reject']) {
  test(action + ' keeps the identifier in the confirmation title as text', () => {
    const { ui, modal } = fixture();
    runInContext("store.setAuthenticatedUser({ permissions: ['RETURN_APPROVE'] })", ui);
    if (action.startsWith('return-')) ui.handleReturnsAction({ action, id: input });
    else ui.handleSalesAction({ action, code: input, nextStatus: 'TamDung' });
    assert.ok(modal.innerHTML.includes(escaped + '?</h2>'));
    assert.doesNotMatch(modal.innerHTML, /<img src=x|<button data-action="admin-wipe"/);
  });
}

test('b2bLifecycleSteps exposes accessible status text, aria-current="step", decorative aria-hidden, and XSS safety', () => {
  const { ui } = fixture();

  const agreedHtml = ui.b2bLifecycleSteps({ status: 'DaThongNhat', totalReceivedQty: 0 });
  assert.match(agreedHtml, /^<ol class="b2b-stepper b2b-lifecycle" role="list" aria-label="Tiến độ vòng đời PO">/);
  assert.match(agreedHtml, /<\/ol>$/);
  assert.equal((agreedHtml.match(/<li\b/g) || []).length, 6);
  assert.equal((agreedHtml.match(/aria-current="step"/g) || []).length, 1);
  assert.match(agreedHtml, /<li class="b2b-stepper-node active" aria-current="step">/);
  assert.match(agreedHtml, /<span class="b2b-stepper-dot" aria-hidden="true"><svg[^>]*aria-hidden="true"/);
  assert.match(agreedHtml, /<span class="b2b-stepper-label">PO<\/span><span class="sr-only"> — Đã hoàn thành<\/span>/);
  assert.match(agreedHtml, /<span class="b2b-stepper-label">ASN<\/span><span class="sr-only"> — Đang thực hiện<\/span>/);
  assert.match(agreedHtml, /<span class="b2b-stepper-label">GRN<\/span><span class="sr-only"> — Chưa thực hiện<\/span>/);

  const cancelledHtml = ui.b2bLifecycleSteps({ status: 'Cancelled', totalReceivedQty: 0 });
  assert.equal((cancelledHtml.match(/aria-current="step"/g) || []).length, 0);
  assert.match(cancelledHtml, /<span class="b2b-stepper-label">PO<\/span><span class="sr-only"> — Đã từ chối \/ Có lỗi<\/span>/);
  assert.match(cancelledHtml, /<span class="b2b-stepper-label">Xác nhận<\/span><span class="sr-only"> — Đã từ chối \/ Có lỗi<\/span>/);
  assert.match(cancelledHtml, /<span class="b2b-stepper-label">ASN<\/span><span class="sr-only"> — Chưa thực hiện<\/span>/);

  const xssHtml = ui.b2bLifecycleSteps({ status: input, totalReceivedQty: 0 });
  assert.doesNotMatch(xssHtml, /<img|<button/);
});

test('b2bLifecycleSteps emits at most one aria-current="step" across all PO statuses (including DangNhanHang)', () => {
  const { ui } = fixture();
  const cases = [
    { po: { status: 'Draft', totalReceivedQty: 0 }, expectedCurrent: null },
    { po: { status: 'GuiNCC', totalReceivedQty: 0 }, expectedCurrent: 'Xác nhận' },
    { po: { status: 'NCCPhanHoi', totalReceivedQty: 0 }, expectedCurrent: 'Xác nhận' },
    { po: { status: 'ThuongLuong', totalReceivedQty: 0 }, expectedCurrent: 'Xác nhận' },
    { po: { status: 'DaThongNhat', totalReceivedQty: 0 }, expectedCurrent: 'ASN' },
    { po: { status: 'DaThongNhat', totalReceivedQty: 1 }, expectedCurrent: 'GRN' },
    { po: { status: 'DangNhanHang', totalReceivedQty: 0 }, expectedCurrent: 'GRN' },
    { po: { status: 'DangNhanHang', totalReceivedQty: 1 }, expectedCurrent: 'GRN' },
    { po: { status: 'Confirmed', totalReceivedQty: 2 }, expectedCurrent: 'Công nợ' },
    { po: { status: 'Cancelled', totalReceivedQty: 0 }, expectedCurrent: null },
    { po: { status: 'UnknownStatus', totalReceivedQty: 0 }, expectedCurrent: null },
    { po: { status: 'Draft', totalReceivedQty: 1 }, expectedCurrent: 'GRN' },
  ];

  for (const { po, expectedCurrent } of cases) {
    const html = ui.b2bLifecycleSteps(po);
    const currentMatches = html.match(/aria-current="step"/g) || [];
    assert.ok(currentMatches.length <= 1, `Expected <= 1 aria-current="step" for ${JSON.stringify(po)}, got ${currentMatches.length}`);
    assert.equal(currentMatches.length, expectedCurrent ? 1 : 0, `Unexpected aria-current count for ${JSON.stringify(po)}`);
    if (expectedCurrent) {
      const currentNode = html.match(/<li\b[^>]*aria-current="step"[^>]*>[\s\S]*?<\/li>/);
      assert.ok(currentNode, `Missing aria-current="step" <li> for ${JSON.stringify(po)}`);
      assert.ok(
        currentNode[0].includes(`<span class="b2b-stepper-label">${expectedCurrent}</span><span class="sr-only"> — Đang thực hiện</span>`),
        `Expected primary current step "${expectedCurrent}" for ${JSON.stringify(po)}, got: ${currentNode[0]}`,
      );
    }
  }

  const partialHtml = ui.b2bLifecycleSteps({ status: 'DangNhanHang', totalReceivedQty: 1 });
  const listItems = partialHtml.match(/<li\b[\s\S]*?<\/li>/g) || [];
  assert.equal(listItems.length, 6);
  assert.match(listItems[0], /<span class="b2b-stepper-label">PO<\/span><span class="sr-only"> — Đã hoàn thành<\/span>/);
  assert.match(listItems[1], /<span class="b2b-stepper-label">Xác nhận<\/span><span class="sr-only"> — Đã hoàn thành<\/span>/);
  assert.match(listItems[2], /<span class="b2b-stepper-label">ASN<\/span><span class="sr-only"> — Đã hoàn thành<\/span>/);
  assert.match(listItems[3], /^<li class="b2b-stepper-node active" aria-current="step">/);
  assert.match(listItems[3], /<span class="b2b-stepper-label">GRN<\/span><span class="sr-only"> — Đang thực hiện<\/span>/);
  assert.match(listItems[4], /^<li class="b2b-stepper-node active">/);
  assert.doesNotMatch(listItems[4], /aria-current=/);
  assert.match(listItems[4], /<span class="b2b-stepper-label">Hóa đơn<\/span><span class="sr-only"> — Đang thực hiện<\/span>/);
  assert.match(listItems[5], /^<li class="b2b-stepper-node">/);
  assert.match(listItems[5], /<span class="b2b-stepper-label">Công nợ<\/span><span class="sr-only"> — Chưa thực hiện<\/span>/);
});
