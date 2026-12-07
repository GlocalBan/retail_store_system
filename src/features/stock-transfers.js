'use strict';

const TRANSFER_STATUSES = {
  Draft: 'Nháp', InTransit: 'Đang vận chuyển', Received: 'Đã nhận', ReceivedWithDiscrepancy: 'Đã nhận có chênh lệch',
};
let stockTransfers = null;
let stockTransferError = '';
let stockTransfersLoading = false;

async function loadStockTransfers() {
  if (stockTransfersLoading) return;
  stockTransfersLoading = true;
  stockTransferError = '';
  try {
    stockTransfers = await api.listStockTransfers();
  } catch (error) {
    stockTransferError = error.message;
  } finally {
    stockTransfersLoading = false;
    if (page === 'inventory' && inventoryTab === 'transfers') render();
  }
}

function stockTransfersView() {
  if (!stockTransfers && !stockTransferError && !stockTransfersLoading) loadStockTransfers();
  if (stockTransferError) return `<div class="panel-body"><p class="negative" role="alert">${e(stockTransferError)}</p>
    ${action('stock-transfer-refresh', 'Thử lại', 'refresh')}</div>`;
  if (!stockTransfers) return `<div class="panel-body" aria-busy="true">Đang tải phiếu điều chuyển…</div>`;
  const branchId = activeBranchContext?.branchId;
  const hasDestination = stockTransfers.branches.some((branch) => branch.id !== branchId);
  return `<div class="panel-body">${action('stock-transfer-new', 'Tạo phiếu điều chuyển', 'plus', 'primary', hasDestination ? '' : 'disabled')}</div>
    ${table(['Phiếu', 'Chi nhánh xuất', 'Chi nhánh nhận', 'Trạng thái', 'Ngày tạo'], stockTransfers.items.map((item) => `<tr>
      <td><button type="button" class="text-link" data-action="stock-transfer-detail" data-id="${e(item.id)}">${e(item.id)}</button></td>
      <td>${e(item.source_name)}</td><td>${e(item.destination_name)}</td>
      <td>${badge(TRANSFER_STATUSES[item.status], item.status === 'Received' ? 'green' : item.status === 'Draft' ? 'gray' : 'yellow')}</td>
      <td>${date(item.created_at)}</td></tr>`))}`;
}

function stockTransferCreateModal() {
  const destinations = (stockTransfers?.branches || []).filter((branch) => branch.id !== activeBranchContext?.branchId);
  const products = (apiState.products || []).filter((product) => product.active);
  const line = `<div class="row gap8" data-transfer-line>
    ${selectField('Sản phẩm', 'productId', [['', 'Chọn sản phẩm'], ...products.map((p) => [p.id, `${p.sku} · ${p.name}`])], '', 'required')}
    ${field('Số lượng đơn vị cơ sở', 'quantity', '', 'number', 'required min="1" step="1"')}
    <button class="btn small" type="button" data-transfer-remove>Xóa</button></div>`;
  modalContext = { type: 'stock-transfer-new' };
  showModal('Tạo phiếu điều chuyển', `<form id="stock-transfer-create-form"><div class="modal-content stack">
    ${selectField('Chi nhánh nhận', 'destinationBranchId', destinations.map((branch) => [branch.id, branch.name]), '', 'required')}
    <div class="stack" data-transfer-lines>${line}</div><template>${line}</template>
    <button class="btn small" type="button" data-transfer-add>Thêm sản phẩm</button>
    ${field('Ghi chú', 'note', '', 'text', 'maxlength="300"')}${formError()}
    </div><div class="modal-footer">${action('close-modal', 'Hủy')}<button class="btn primary" type="submit">Lưu phiếu nháp</button></div></form>`, true);
  const form = $('#stock-transfer-create-form');
  form.addEventListener('click', (event) => {
    const rows = form.querySelectorAll('[data-transfer-line]');
    if (event.target.closest('[data-transfer-add]') && rows.length < 100) {
      form.querySelector('[data-transfer-lines]').append(form.querySelector('template').content.cloneNode(true));
    }
    const remove = event.target.closest('[data-transfer-remove]');
    if (remove && rows.length > 1) remove.closest('[data-transfer-line]').remove();
  });
}

async function stockTransferDetail(id) {
  const { item } = await api.getStockTransfer(id);
  const branchId = activeBranchContext?.branchId;
  const canDispatch = item.status === 'Draft' && item.source_branch_id === branchId;
  const canReceive = item.status === 'InTransit' && item.destination_branch_id === branchId && item.dispatched_by !== store.user.id;
  modalContext = { type: 'stock-transfer-detail', id };
  showModal('Phiếu điều chuyển tồn kho', `<form id="stock-transfer-receive-form">
    <div class="modal-content stack">
      <p><strong>${e(item.source_branch_id)} → ${e(item.destination_branch_id)}</strong> · ${e(TRANSFER_STATUSES[item.status])}</p>
      ${item.note ? `<p>${e(item.note)}</p>` : ''}
      ${item.variance_reason ? `<p>${e(item.variance_reason)}</p>` : ''}
      ${table(['Sản phẩm', 'Số xuất', 'Số nhận', 'Chênh lệch'], item.items.map((line) => `<tr>
        <td>${e(line.product_name)}</td><td>${number(line.quantity)}</td>
        <td>${canReceive ? `<div class="stack" data-transfer-receive-line="${e(line.product_id)}">
          ${field('Số đơn vị thực nhận', 'received', line.quantity, 'number', 'required min="0" step="1"')}
          ${field('Hạn dùng hàng dư', 'surplusExpiryDate', '', 'date')}
        </div>` : line.received_quantity == null ? '—' : number(line.received_quantity)}</td>
        <td>${line.variance_quantity == null ? '—' : number(line.variance_quantity)}</td></tr>`))}
      ${canReceive ? field('Lý do nếu có chênh lệch', 'varianceReason', '', 'text', 'maxlength="300"') : ''}
      ${formError()}
    </div><div class="modal-footer">${action('close-modal', 'Đóng')}
      ${canDispatch ? action('stock-transfer-dispatch', 'Xuất kho', 'transfer', 'primary', `data-id="${e(id)}"`) : ''}
      ${canReceive ? '<button type="submit" class="btn primary">Xác nhận nhận hàng</button>' : ''}
    </div></form>`, true);
}
