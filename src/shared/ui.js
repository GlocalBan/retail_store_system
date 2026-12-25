/* Shared UI primitives: Notyf v3.10.0 offline notifications, modals, filters, pagination & confirmations. */
'use strict';

let _notyfInstance = null;
function getNotyf() {
  if (_notyfInstance) return _notyfInstance;
  if (typeof window !== 'undefined' && typeof window.Notyf === 'function') {
    _notyfInstance = new window.Notyf({
      duration: 2800,
      ripple: false,
      dismissible: true,
      position: { x: 'right', y: 'top' },
      types: [
        {
          type: 'success',
          background: '#047857',
          icon: false,
        },
        {
          type: 'error',
          background: '#b91c1c',
          duration: 5000,
          icon: false,
        },
      ],
    });
  }
  return _notyfInstance;
}

function announceLive(message, isAlert = false) {
  const target = isAlert ? $('#sr-alert') : $('#toasts');
  if (!target || !message) return;
  if (isAlert) {
    target.textContent = '';
    setTimeout(() => { target.textContent = String(message); }, 10);
  }
}

function notify(message, error = false) {
  const text = String(message || (error ? 'Thao tác thất bại.' : 'Thành công.'));
  if (error) announceLive(text, true);
  const notyf = getNotyf();
  if (notyf) {
    const safe = e(text);
    if (error) notyf.error(safe);
    else notyf.success(safe);
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      setTimeout(() => {
        document.querySelectorAll('.notyf__dismiss-btn:not([aria-label])').forEach((btn) => {
          btn.setAttribute('aria-label', 'Đóng thông báo');
        });
      }, 0);
    }
    return;
  }
  const n = document.createElement('div');
  n.className = 'toast' + (error ? ' error' : '');
  n.textContent = text;
  $('#toasts')?.append(n);
  setTimeout(() => n.remove(), 4200);
}

function loadingBlock(label = 'Đang tải dữ liệu…') {
  return '<div class="panel-body" role="status" aria-busy="true" aria-live="polite">' +
    '<div class="skeleton-panel">' +
    '<div class="skeleton-line short"></div>' +
    '<div class="skeleton-line tall"></div>' +
    '<div class="skeleton-line"></div>' +
    '<div class="sub">' + e(label) + '</div>' +
    '</div></div>';
}

let confirmContext = {};

function showModal(title, html, wide = false) {
  if (typeof stopBarcodeCamera === 'function') stopBarcodeCamera();
  const modal = $('#modal');
  modal.className = wide ? 'wide-modal' : '';
  modal.style.width = wide ? '800px' : '540px';
  modal.style.maxWidth = 'calc(100vw - 28px)';
  const closeBtn = modalContext?.forced ? '' : ib('close-modal', 'close', 'Đóng hộp thoại');
  modal.innerHTML = `<div class="modal-header"><h2 id="modal-title">${title}</h2>${closeBtn}</div>${html}`;
  hydrateIcons();
  if (!modal.open) modal.showModal();
  setTimeout(() => {
    const el = $('input:not([type=hidden]),select,button', modal);
    el?.focus();
  }, 30);
}

function closeModal(force = false) {
  if (!force && modalContext?.forced) return;
  if (typeof stopBarcodeCamera === 'function') stopBarcodeCamera();
  const modal = $('#modal');
  if (modal?.open) modal.close();
  if (modal) modal.innerHTML = '';
  modalContext = {};
}

function closeConfirmModal() {
  const cm = $('#confirm-modal');
  if (cm?.open) cm.close();
  if (cm) cm.innerHTML = '';
  confirmContext = {};
}

function dataForm(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function heading(eyebrow, title, subtitle, actions = '') {
  return `<div class="page-heading"><div><div class="eyebrow">${eyebrow}</div><h1>${title}</h1><p>${subtitle}</p></div><div class="row gap8 wrap">${actions}</div></div>`;
}

function filterInput(key, placeholder) {
  return `<input id="filter-${key}" data-filter="${key}" value="${e(filters[key] || '')}" placeholder="${placeholder}" aria-label="${placeholder}">`;
}

function filterSelect(key, options) {
  return `<select id="filter-${key}" data-filter="${key}" aria-label="Lọc ${key}">${options.map(([v, t]) => `<option value="${e(v)}" ${(filters[key] || '') === v ? 'selected' : ''}>${e(t)}</option>`).join('')}</select>`;
}

function paginate(list, key) {
  const size = 10;
  const localTotalPages = Math.max(1, Math.ceil(list.length / size));
  const current = Math.min(Math.max(1, pagination[key] || 1), localTotalPages);
  pagination[key] = current;
  const meta = typeof apiState !== 'undefined' ? apiState.serverMeta?.[key] : null;
  const serverPage = Math.max(1, Number(meta?.page || 1));
  const serverLimit = Number(meta?.limit || 200);
  const baseIndex = (serverPage - 1) * serverLimit;
  const pagesPerServerChunk = Math.max(1, Math.ceil(serverLimit / size));
  const globalPage = (serverPage - 1) * pagesPerServerChunk + current;
  const effectiveTotal = meta
    ? Math.max(Number(meta.total || 0), baseIndex + list.length)
    : list.length;
  const globalTotalPages = Math.max(globalPage, Math.ceil(effectiveTotal / size), 1);
  const hasPrev = current > 1 || serverPage > 1;
  const hasNext = current < localTotalPages || Boolean(meta?.hasMore);
  const startRow = list.length ? baseIndex + (current - 1) * size + 1 : 0;
  const endRow = list.length ? baseIndex + Math.min(current * size, list.length) : 0;
  const totalSuffix = meta?.hasMore && effectiveTotal <= baseIndex + list.length ? '+' : '';
  return {
    items: list.slice((current - 1) * size, current * size),
    foot: '<div class="table-foot"><span class="table-foot-meta">' +
      `Trang <strong>${globalPage} / ${globalTotalPages}${totalSuffix}</strong> · Tổng <strong>${number(effectiveTotal)}${totalSuffix}</strong> bản ghi` +
      (list.length ? ` (${startRow}–${endRow})` : '') +
      '</span><div class="row gap8">' +
      action('paginate', '← Trước', '', 'small', `data-key="${key}" data-delta="-1" aria-label="Trang trước" ${hasPrev ? '' : 'disabled'}`) +
      action('paginate', 'Sau →', '', 'small', `data-key="${key}" data-delta="1" aria-label="Trang sau" ${hasNext ? '' : 'disabled'}`) +
      '</div></div>',
  };
}

function confirmation(title, body, onConfirm) {
  const cm = $('#confirm-modal');
  if (!cm) {
    modalContext = { type: 'confirm', onConfirm };
    showModal(
      title,
      `<div class="modal-content"><p class="confirm-body">${body}</p></div><div class="modal-footer">${action('close-modal', 'Hủy')}${action('confirm', 'Xác nhận', 'check', 'primary')}</div>`,
    );
    return;
  }
  confirmContext = { type: 'confirm', onConfirm };
  cm.className = '';
  cm.style.width = '480px';
  cm.style.maxWidth = 'calc(100vw - 28px)';
  cm.innerHTML = `<div class="modal-header"><h2 id="confirm-modal-title">${title}</h2>${ib('close-confirm-modal', 'close', 'Đóng hộp thoại')}</div><div class="modal-content"><p class="confirm-body">${body}</p></div><div class="modal-footer">${action('close-confirm-modal', 'Hủy')}${action('confirm', 'Xác nhận', 'check', 'primary')}</div>`;
  hydrateIcons();
  if (!cm.open) cm.showModal();
  setTimeout(() => {
    const el = $('[data-action="confirm"]', cm) || $('button', cm);
    el?.focus();
  }, 30);
}
function taxBreakdownRows(buckets = []) {
  if (buckets.length === 0) return '';
  return buckets.map((bucket) => {
    const label = bucket.taxCategory === 'KCT' ? 'KCT' : `${number(bucket.taxRate)}%`;
    return `<div class="between" data-tax-bucket="${e(label)}"><span>Thuế VAT (${e(label)}) · Tiền hàng ${money(bucket.taxableAmount)}</span><span class="money">${money(bucket.taxAmount)}</span></div>`;
  }).join('');
}
