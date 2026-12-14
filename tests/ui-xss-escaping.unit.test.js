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
