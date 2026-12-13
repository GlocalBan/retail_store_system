/* M3: Gợi ý nhập hàng sắp hết (BR-01 & BR-02) đọc trực tiếp từ SQLite API. */
'use strict';

function restockSuggestionsHTML() {
  const items = apiState.restockSuggestions || [];
  if (!items.length) return '';
  return `<section class="panel restock-panel">
    <div class="panel-head">
      <div>
        <h2>Gợi ý nhập hàng sắp hết (BR-01)</h2>
        <p class="sub">${items.length} mặt hàng đang có tồn kho &le; ngưỡng tối thiểu · Tạo nhanh PO nháp (cần Quản lý duyệt trước khi gửi NCC)</p>
      </div>
      <div class="row gap8 wrap">
        ${badge(`${items.length} cần nhập`, 'yellow')}
        ${typeof canCreateFromRestock === 'function' && canCreateFromRestock() && items.some((p) => p.supplierActive && Number(p.recommendedQty || 0) > 0)
          ? action('restock-draft-po-modal', 'Tạo PO nháp', 'plus', 'primary small')
          : ''}
      </div>
    </div>
    <div class="restock-grid">${items
      .map(
        (p) => `<article class="restock-card">
          <div class="row">
            <div class="product-thumb">${productImage({ imageUrl: p.imageUrl, name: p.name }, 'product-thumb-img')}</div>
            <div>
              <h3>${e(p.name)}</h3>
              <p class="sub"><code>${e(p.sku)}</code> · ${e(p.supplierName)}</p>
            </div>
          </div>
          <div class="restock-levels">
            <span>Còn <b class="negative">${number(p.stockQty)}</b> ${e(p.unitName)}</span>
            <span>Tối thiểu <b>${number(p.minStock)}</b></span>
          </div>
          ${p.pendingDraftQty > 0 ? `<p class="sub">Đang có trong phiếu nháp: <strong>${number(p.pendingDraftQty)}</strong></p>` : ''}
          <p class="restock-recommended">${
            p.recommendedQty > 0
              ? `Gợi ý nhập thêm <strong>${number(p.recommendedQty)}</strong> ${e(p.unitName)}`
              : 'Lượng trong phiếu nháp đã đạt mức bổ sung gợi ý'
          }</p>
          ${action(
            'purchase-restock',
            p.recommendedQty > 0 ? 'Nhập mặt hàng này' : 'Lập phiếu thêm',
            'plus',
            'primary small',
            `data-id="${e(p.productId)}" ${p.supplierActive ? '' : 'disabled'}`,
          )}
          ${!p.supplierActive ? '<p class="sub negative">NCC đã ngừng hợp tác (BR-02)</p>' : ''}
        </article>`,
      )
      .join('')}</div>
    <p class="restock-explanation sub">Số lượng gợi ý = 2 × Tồn tối thiểu − Tồn hiện tại − SL đang ở phiếu Nháp. Bạn có thể điều chỉnh lại trước khi lưu.</p>
  </section>`;
}

function renderSupplierRestockSuggestions() {
  const container = $('#purchase-restock-suggestions');
  const supplierSelect = $('#purchase-supplier');
  if (!container || !supplierSelect) return;
  const sid = supplierSelect.value;
  const items = (apiState.restockSuggestions || []).filter((p) => p.supplierId === sid);
  container.hidden = !items.length;
  if (!items.length) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = `<h3>Mặt hàng sắp hết của nhà cung cấp này</h3>
    <p class="sub">Nhấn để thêm nhanh vào danh sách dòng nhập bên dưới</p>
    <div class="supplier-restock-list">${items
      .map((p) => {
        const added = purchaseLines.some((i) => i.productId === p.productId);
        return `<button type="button" class="supplier-restock-item" data-action="purchase-add-suggestion" data-id="${e(p.productId)}" ${added ? 'disabled' : ''}>
          <span><strong>${e(p.name)}</strong><small>Còn ${number(p.stockQty)} / Ngưỡng ${number(p.minStock)} · Nháp ${number(p.pendingDraftQty)}</small></span>
          <span>${added ? 'Đã thêm' : `+ ${number(p.recommendedQty || 1)}`}</span>
        </button>`;
      })
      .join('')}</div>`;
}

function addSuggestedPurchase(productId) {
  const supplierSelect = $('#purchase-supplier');
  const supplierId = supplierSelect ? supplierSelect.value : '';
  const prod = (apiState.products || []).find((p) => p.id === productId && p.status === 'DangKinhDoanh');
  const sug = (apiState.restockSuggestions || []).find((s) => s.productId === productId);
  const item = prod || sug;
  if (!item) throw new Error('Không tìm thấy sản phẩm đang kinh doanh.');
  if (supplierId && item.supplierId !== supplierId) {
    throw new Error('Sản phẩm không thuộc nhà cung cấp đang chọn.');
  }
  if (purchaseLines.some((i) => i.productId === productId)) {
    throw new Error('Mặt hàng đã có trong danh sách nhập.');
  }
  const qty = Math.max(1, Number(sug?.recommendedQty) || Math.max(1, (item.minStock || 15) * 2 - (item.stockQty || 0)));
  const unitCost = Math.max(0, Number(item.costPrice) || 0);
  if ($('#purchase-product')) $('#purchase-product').value = productId;
  if ($('#purchase-qty')) $('#purchase-qty').value = qty;
  if ($('#purchase-price')) $('#purchase-price').value = unitCost;
  const defaultExp = $('#purchase-expiry')?.value || addVnDaysYmd(180);
  purchaseLines.push({
    productId,
    sku: item.sku || productId,
    name: item.name,
    unitName: item.unitName || '',
    qty,
    unitCost,
    batchCode: '',
    mfgDate: $('#purchase-mfg')?.value || todayVnYmd(),
    expiryDate: item.hasExpiry === false ? '' : defaultExp,
    hasExpiry: item.hasExpiry !== false,
  });
  renderPurchaseLines();
}

function restockDraftPoModal(preselectSupplierId = '') {
  const items = (apiState.restockSuggestions || []).filter((p) => p.supplierActive && Number(p.recommendedQty || 0) > 0);
  if (!items.length) {
    throw new Error('Không có mặt hàng gợi ý nào thuộc nhà cung cấp đang hợp tác.');
  }
  const suppliersMap = new Map();
  for (const item of items) {
    if (!suppliersMap.has(item.supplierId)) {
      suppliersMap.set(item.supplierId, item.supplierName || item.supplierId);
    }
  }
  const supplierList = [...suppliersMap.entries()];
  const selectedSupplier = suppliersMap.has(preselectSupplierId) ? preselectSupplierId : supplierList[0][0];
  const supplierItems = items.filter((p) => p.supplierId === selectedSupplier);
  modalContext = { type: 'restock-po', supplierId: selectedSupplier };
  showModal(
    'Tạo đơn mua nháp từ gợi ý nhập hàng',
    `<form id="restock-po-form">
      <div class="modal-content stack">
        <div class="note yellow"><strong>Lưu ý phê duyệt:</strong> Đơn tạo từ gợi ý có trạng thái <strong>Phiếu nháp (Draft)</strong> — vẫn cần Quản lý duyệt hoặc gửi qua Cổng Nhà cung cấp.</div>
        ${selectField('Nhà cung cấp (*)', 'supplierId', supplierList, selectedSupplier, 'id="restock-po-supplier" required', true)}
        ${table(
          ['Chọn', 'Sản phẩm / SKU', 'Tồn / Ngưỡng', 'SL nhập', 'HSD dự kiến'],
          supplierItems.map((p) => {
            const qty = Math.max(1, Number(p.recommendedQty) || Math.max(1, Number(p.minStock || 15) * 2 - Number(p.stockQty || 0)));
            const defExp = p.hasExpiry === false ? '' : addVnDaysYmd(180);
            return `<tr>
              <td><input type="checkbox" name="restockPick" value="${e(p.productId)}" checked aria-label="Chọn ${e(p.name)}"></td>
              <td class="name"><strong>${e(p.name)}</strong><div class="sub"><code>${e(p.sku)}</code> · ${e(p.unitName)}</div></td>
              <td class="money">${number(p.stockQty)} / ${number(p.minStock)}</td>
              <td><input type="number" min="1" step="1" value="${qty}" data-restock-qty="${e(p.productId)}" aria-label="Số lượng nhập ${e(p.name)}" style="width:88px"></td>
              <td>${p.hasExpiry === false ? '<span class="sub">Không hạn</span>' : `<input type="date" value="${defExp}" min="${addVnDaysYmd(1)}" data-restock-expiry="${e(p.productId)}" aria-label="Hạn sử dụng ${e(p.name)}" required style="width:142px">`}</td>
            </tr>`;
          }),
        )}
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button type="submit" class="btn primary">${icon('check')}Tạo PO nháp</button>
      </div>
    </form>`,
    true,
  );
  $('#restock-po-supplier')?.addEventListener('change', (ev) => restockDraftPoModal(ev.target.value));
}
