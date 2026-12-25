/* M3 + Phase 2: Đặt hàng 2 chiều (PO & Thương lượng), Nhận hàng nhiều đợt (GRN), Công nợ NCC (AP), Trả hàng NCC & Cổng Nhà cung cấp. */
'use strict';

function purchasesView() {
  if (!apiState.catalogMetaLoaded && !apiState.suppliersLoaded && !apiState.loading.catalogMeta) {
    loadCatalogMeta();
  }
  if (!apiState.productsLoaded && !apiState.loading.products) {
    loadProductsData();
  }
  if (!apiState.purchasesLoaded && !apiState.loading.purchases) {
    loadPurchasesData();
  }
  const canApprove = store.hasPermission('PURCHASE_APPROVE');
  const canPayable = store.hasPermission('PAYABLE_MANAGE');
  const canPurchaseCreate = store.hasPermission('PURCHASE_CREATE');
  if (canPurchaseCreate && !apiState.grnsLoaded && !apiState.loading.grns) {
    loadGrnsData();
  }
  if (canPayable && !apiState.payablesLoaded && !apiState.loading.payables) {
    loadPayablesData();
  }
  if (canPurchaseCreate && !apiState.supplierReturnsLoaded && !apiState.loading.supplierReturns) {
    loadSupplierReturnsData();
  }
  if (canPurchaseCreate && purchasesTab === 'b2b-console' && !apiState.b2bLoaded && !apiState.loading.b2b) {
    loadB2bConsoleData();
  }
  const tabs = [
    ['pos', 'PO & Thương lượng'],
    ['grns', 'Nhận hàng (GRN)'],
    ...(canPayable ? [['payables', 'Công nợ NCC (AP)']] : []),
    ['supplier-returns', 'Trả hàng NCC'],
    ...(canPurchaseCreate ? [['b2b-console', 'Trung tâm B2B']] : []),
  ];
  if (!tabs.some(([k]) => k === purchasesTab)) purchasesTab = 'pos';

  const summary = apiState.purchasesSummary || {};
  const paySum = apiState.payablesSummary || {};
  const grnSum = apiState.grnsSummary || {};
  const srSum = apiState.supplierReturnsSummary || {};

  let tabContent = '';
  if (purchasesTab === 'pos') {
    const list = apiState.purchases || [];
    const p = paginate(list, 'purchases');
    const supplierOptions = [['', 'Tất cả nhà cung cấp'], ...(apiState.suppliers || []).map((s) => [s.id, s.name])];
    tabContent = `${restockSuggestionsHTML()}
      <section class="panel">
        <div class="panel-head">
          <div>
            <h2>Đơn đặt hàng (PO) &amp; Quy trình thương lượng 2 chiều</h2>
            <p class="sub">Luồng chuẩn: <code>Nháp → Gửi NCC → NCC phản hồi / Thương lượng → Đã thống nhất → Nhận hàng nhiều đợt (GRN) → Đã nhập đủ</code> (hoặc duyệt trực tiếp từ Nháp).</p>
          </div>
          ${action('b2b-outbox', 'Theo dõi đồng bộ B2B', 'refresh', 'small')}
        </div>
        <div class="table-tools wrap">
          ${filterInput('purchases', 'Tìm mã phiếu, nhà cung cấp, người lập, ghi chú…')}
          ${filterSelect('purchaseSupplier', supplierOptions)}
          ${filterSelect('purchaseStatus', [
            ['', 'Tất cả trạng thái'],
            ['Draft', 'Phiếu nháp'],
            ['GuiNCC', 'Đã gửi NCC'],
            ['NCCPhanHoi', 'NCC phản hồi'],
            ['ThuongLuong', 'Đang thương lượng'],
            ['DaThongNhat', 'Đã thống nhất'],
            ['DangNhanHang', 'Đang nhận hàng (GRN)'],
            ['Confirmed', 'Đã nhập kho đủ'],
            ['Cancelled', 'Đã hủy'],
          ])}
          <input id="filter-purchaseFrom" data-filter="purchaseFrom" type="date" value="${e(filters.purchaseFrom || '')}" aria-label="Từ ngày" title="Từ ngày">
          <input id="filter-purchaseTo" data-filter="purchaseTo" type="date" value="${e(filters.purchaseTo || '')}" aria-label="Đến ngày" title="Đến ngày">
          ${action('purchases-reset', 'Đặt lại', 'return', 'small')}
        </div>
        ${
          apiState.purchaseError
            ? `<div class="panel-body"><div class="note yellow" role="alert"><strong>Lỗi bộ lọc:</strong> ${e(apiState.purchaseError)}</div></div>`
            : ''
        }
        ${
          apiState.loading.purchases && !apiState.purchasesLoaded
            ? loadingBlock('Đang tải danh sách đơn đặt hàng…')
            : table(
                ['Mã PO', 'Nhà cung cấp', 'Ngày lập', 'Mặt hàng / SL', 'Tổng tiền', 'Trạng thái', 'Thao tác'],
                p.items.map(
                  (po) => `<tr>
                    <td class="name"><code>${e(po.id)}</code>${po.expectedDeliveryDate ? `<div class="sub">Giao DK: ${dateOnly(po.expectedDeliveryDate)}</div>` : ''}</td>
                    <td class="name">${e(po.supplierName)}</td>
                    <td>${date(po.createdAt)}</td>
                    <td>${number(po.itemCount)} SP · <strong>${number(po.totalQty)}</strong> đv</td>
                    <td class="money">${money(po.totalAmount)}</td>
                    <td>${status(po.status)}</td>
                    <td>
                      <div class="action-group">
                        ${action('purchase-detail', 'Xem', 'eye', 'xs', `data-id="${e(po.id)}"`)}
                        ${po.status === 'Draft' ? action('purchase-edit', 'Sửa', 'edit', 'xs', `data-id="${e(po.id)}"`) : ''}
                        ${po.status === 'Draft' ? action('purchase-send', 'Gửi NCC', 'arrow', 'xs teal', `data-id="${e(po.id)}"`) : ''}
                        ${po.status === 'NCCPhanHoi' && canApprove ? action('purchase-counter', 'Thương lượng', 'edit', 'xs warning', `data-id="${e(po.id)}"`) : ''}
                        ${po.status === 'NCCPhanHoi' && canApprove ? action('purchase-agree', 'Chốt PO', 'check', 'xs teal', `data-id="${e(po.id)}"`) : ''}
                        ${['DaThongNhat', 'DangNhanHang'].includes(po.status) ? action('grn-new', 'Lập GRN', 'truck', 'xs primary', `data-purchase-id="${e(po.id)}"`) : ''}
                        ${po.status === 'Draft' && canApprove ? action('purchase-confirm', 'Duyệt nhập', 'check', 'xs primary', `data-id="${e(po.id)}"`) : ''}
                      </div>
                    </td>
                  </tr>`,
                ),
              ) + p.foot
        }
      </section>`;
  }

  if (purchasesTab === 'grns') {
    const grns = apiState.grns || [];
    const gp = paginate(grns, 'grns');
    tabContent = `<section class="panel">
      <div class="panel-head">
        <div>
          <h2>Phiếu nhận hàng thực tế theo đợt (GRN · ${number(grns.length)})</h2>
          <p class="sub">Cho phép nhận nhiều đợt từ 1 PO đã thống nhất, nhập HSD bắt buộc cho từng lô, tự động tạo công nợ NCC khi duyệt GRN.</p>
        </div>
        ${action('grn-new', 'Lập phiếu nhận hàng (GRN)', 'plus', 'primary small')}
      </div>
      <div class="table-tools">
        ${filterSelect('grnStatus', [
          ['', 'Tất cả trạng thái'],
          ['ChoDuyet', 'Chờ duyệt nhập kho'],
          ['DaDuyet', 'Đã duyệt nhập kho'],
        ])}
      </div>
      ${
        apiState.loading.grns && !apiState.grnsLoaded
          ? loadingBlock('Đang tải danh sách phiếu nhận hàng (GRN)…')
          : table(
              ['Mã GRN', 'Thuộc PO', 'Nhà cung cấp', 'Người nhận', 'SL nhận / Từ chối QC', 'Giá trị nhận', 'Trạng thái', 'Thao tác'],
              gp.items.map(
                (g) => `<tr>
                  <td class="name"><code>${e(g.id)}</code><div class="sub">${date(g.createdAt)}</div></td>
                  <td><button type="button" class="text-link" data-action="purchase-detail" data-id="${e(g.purchaseId)}"><code>${e(g.purchaseId)}</code></button></td>
                  <td class="name">${e(g.supplierName)}</td>
                  <td>${e(g.receivedByName)}</td>
                  <td><strong>${number(g.totalReceivedQty)}</strong> đv${g.totalRejectedQty ? ` · <span class="negative">QC loại ${number(g.totalRejectedQty)}</span>` : ''}</td>
                  <td class="money">${money(g.totalReceivedAmount)}</td>
                  <td>${status(g.status)}</td>
                  <td>
                    ${g.status === 'ChoDuyet' && canApprove ? action('grn-confirm', 'Duyệt GRN', 'check', 'xs primary', `data-id="${e(g.id)}"`) : '<span class="sub">Đã khóa</span>'}
                  </td>
                </tr>`,
              ),
            ) + gp.foot
      }
    </section>`;
  }

  if (purchasesTab === 'payables') {
    const payables = apiState.payables || [];
    const pp = paginate(payables, 'payables');
    const todayYmd = todayVnYmd();
    const aging = { current: 0, dueSoon: 0, over15: 0, overLate: 0, cCount: 0, sCount: 0, o15Count: 0, olCount: 0 };
    for (const ap of payables) {
      const bal = Number(ap.balanceAmount || 0);
      if (bal <= 0) continue;
      const diff = ap.dueDate
        ? Math.round((Date.parse(String(ap.dueDate).slice(0, 10) + 'T00:00:00Z') - Date.parse(todayYmd + 'T00:00:00Z')) / 86400000)
        : 30;
      if (diff < -15) { aging.overLate += bal; aging.olCount += 1; }
      else if (diff < 0) { aging.over15 += bal; aging.o15Count += 1; }
      else if (diff <= 3) { aging.dueSoon += bal; aging.sCount += 1; }
      else { aging.current += bal; aging.cCount += 1; }
    }
    const agingBar = typeof rfStackedBarSvg === 'function'
      ? rfStackedBarSvg([
          { value: aging.current, color: '#0F766E' },
          { value: aging.dueSoon, color: '#D97706' },
          { value: aging.over15, color: '#EA580C' },
          { value: aging.overLate, color: '#DC2626' },
        ], { height: 10, ariaLabel: 'Phân bổ tuổi nợ nhà cung cấp' })
      : '';
    const agingCard = `<div class="aging-card">
      <div class="between wrap">
        <div>
          <h3>Phân tích tuổi nợ phải trả (AP Aging)</h3>
          <p class="sub">Phân bổ dư nợ còn lại theo hạn thanh toán thực tế</p>
        </div>
        <strong class="money">${money(paySum.totalBalance || 0)}</strong>
      </div>
      <div class="mt8">${agingBar}</div>
      <div class="aging-buckets">
        <div class="aging-bucket"><span class="aging-swatch" style="background:#0F766E"></span><div><span>Trong hạn (${number(aging.cCount)})</span><span class="aging-val">${money(aging.current)}</span></div></div>
        <div class="aging-bucket"><span class="aging-swatch" style="background:#D97706"></span><div><span>Sắp đến hạn ≤3n (${number(aging.sCount)})</span><span class="aging-val">${money(aging.dueSoon)}</span></div></div>
        <div class="aging-bucket"><span class="aging-swatch" style="background:#EA580C"></span><div><span>Quá hạn 1–15n (${number(aging.o15Count)})</span><span class="aging-val">${money(aging.over15)}</span></div></div>
        <div class="aging-bucket"><span class="aging-swatch" style="background:#DC2626"></span><div><span>Quá hạn &gt;15n (${number(aging.olCount)})</span><span class="aging-val negative">${money(aging.overLate)}</span></div></div>
      </div>
    </div>`;
    tabContent = agingCard + `<section class="panel">
      <div class="panel-head">
        <div>
          <h2>Công nợ phải trả Nhà cung cấp (AP · ${number(payables.length)})</h2>
          <p class="sub">Tự động sinh khi duyệt nhập kho / GRN; tự động giảm trừ khi duyệt phiếu Trả hàng NCC.</p>
        </div>
        <div class="row gap8">
          ${badge(`Dư nợ: ${money(paySum.totalBalance || 0)}`, paySum.totalBalance > 0 ? 'yellow' : 'green')}
          ${paySum.overdueCount ? badge(`${paySum.overdueCount} quá hạn`, 'red') : ''}
        </div>
      </div>
      <div class="table-tools">
        ${filterSelect('payableStatus', [
          ['', 'Tất cả trạng thái'],
          ['ChuaThanhToan', 'Chưa thanh toán'],
          ['ThanhToanMotPhan', 'Thanh toán một phần'],
          ['DaThanhToanNCC', 'Đã thanh toán đủ'],
        ])}
      </div>
      ${
        apiState.loading.payables && !apiState.payablesLoaded
          ? loadingBlock('Đang tải sổ công nợ NCC…')
          : table(
              ['Mã công nợ', 'Nhà cung cấp', 'PO / GRN', 'Tổng nợ', 'Đã trả', 'Còn phải trả', 'Hạn thanh toán', 'Trạng thái', 'Thao tác'],
              pp.items.map(
                (ap) => `<tr>
                  <td class="name"><code>${e(ap.id)}</code></td>
                  <td class="name">${e(ap.supplierName)}</td>
                  <td><code>${e(ap.purchaseId)}</code>${ap.receiptId ? `<div class="sub">GRN: <code>${e(ap.receiptId)}</code></div>` : ''}</td>
                  <td class="money">${money(ap.totalAmount)}</td>
                  <td class="money positive">${money(ap.paidAmount)}</td>
                  <td class="money ${ap.balanceAmount > 0 ? 'negative' : ''}"><strong>${money(ap.balanceAmount)}</strong></td>
                  <td>${dateOnly(ap.dueDate)}${payableAgingBadge(ap)}</td>
                  <td>${status(ap.status)}${ap.matchStatus ? `<div>${b2bStatus(ap.matchStatus)}</div>` : ''}</td>
                  <td>
                    <div class="action-group">
                      ${action('payable-detail', 'Lịch sử', 'eye', 'xs', `data-id="${e(ap.id)}"`)}
                      ${ap.balanceAmount > 0
                        ? (ap.matchStatus && ap.matchStatus !== 'MATCHED' ? b2bStatus(ap.matchStatus) :
                          action('payable-pay', 'Ghi nhận chi', 'cash', 'xs primary', `data-id="${e(ap.id)}"`))
                        : '<span class="sub">Đã tất toán</span>'}
                    </div>
                  </td>
                </tr>`,
              ),
            ) + pp.foot
      }
    </section>`;
  }

  if (purchasesTab === 'supplier-returns') {
    const returns = apiState.supplierReturns || [];
    const srp = paginate(returns, 'supplier-returns');
    tabContent = `<section class="panel">
      <div class="panel-head">
        <div>
          <h2>Phiếu trả hàng về Nhà cung cấp (TRA_NCC · ${number(returns.length)})</h2>
          <p class="sub">Khi Quản lý duyệt trả hàng NCC: tự động trừ tồn lô, ghi Thẻ kho <code>TRA_NCC</code> và giảm trừ công nợ NCC trong 1 Transaction.</p>
        </div>
        ${action('supret-new', 'Lập phiếu trả NCC', 'plus', 'danger small')}
      </div>
      <div class="table-tools">
        ${filterSelect('supRetStatus', [
          ['', 'Tất cả trạng thái'],
          ['ChoDuyet', 'Chờ duyệt trả NCC'],
          ['DaDuyet', 'Đã duyệt trả NCC'],
        ])}
      </div>
      ${
        apiState.loading.supplierReturns && !apiState.supplierReturnsLoaded
          ? loadingBlock('Đang tải phiếu trả hàng NCC…')
          : table(
              ['Mã phiếu', 'Nhà cung cấp', 'PO gốc', 'Người lập', 'Tổng giá trị trả', 'Lý do', 'Trạng thái', 'Thao tác'],
              srp.items.map(
                (sr) => `<tr>
                  <td class="name"><code>${e(sr.id)}</code><div class="sub">${date(sr.createdAt)}</div></td>
                  <td class="name">${e(sr.supplierName)}</td>
                  <td>${sr.purchaseId ? `<code>${e(sr.purchaseId)}</code>` : '—'}</td>
                  <td>${e(sr.createdByName)}</td>
                  <td class="money">${money(sr.totalAmount)}</td>
                  <td class="wrap-cell">${e(sr.reason)}</td>
                  <td>${status(sr.status)}</td>
                  <td>
                    ${sr.status === 'ChoDuyet' && canApprove ? action('supret-approve', 'Duyệt trả NCC', 'check', 'xs primary', `data-id="${e(sr.id)}"`) : '<span class="sub">Đã xử lý</span>'}
                  </td>
                </tr>`,
              ),
            ) + srp.foot
      }
    </section>`;
  }

  if (purchasesTab === 'b2b-console') {
    tabContent = b2bConsoleView();
  }

  return (
    heading(
      'QUẢN LÝ KHO / NHẬP HÀNG, GRN & CÔNG NỢ NCC',
      'Nhập hàng & Công nợ NCC',
      'Đặt hàng 2 chiều với NCC, nhận hàng nhiều đợt (GRN) kèm HSD, tự động hạch toán công nợ phải trả và xử lý trả hàng NCC.',
      action('purchase-new', 'Tạo đơn đặt hàng (PO)', 'plus', 'primary'),
    ) +
    stats([
      ['Tổng đơn đặt hàng (PO)', number(summary.total || 0), `${number(summary.draftCount || 0)} nháp · ${number(summary.confirmedCount || 0)} đã nhập đủ`, 'receipt'],
      ['Phiếu nhận hàng (GRN)', number(grnSum.total || 0), `${number(grnSum.pendingCount || 0)} chờ duyệt · ${number(grnSum.approvedCount || 0)} đã duyệt`, 'truck'],
      canPayable
        ? ['Dư nợ NCC hiện tại', money(paySum.totalBalance || 0), `${number(paySum.overdueCount || 0)} khoản quá hạn`, 'cash']
        : ['Tổng giá trị đã nhập', money(summary.totalConfirmedAmount || 0), 'Tính trên PO đã nhập kho', 'truck'],
      ['Phiếu trả hàng NCC', number(srSum.total || 0), `Đã duyệt: ${money(srSum.totalApprovedAmount || 0)}`, 'return'],
    ]) +
    `<div class="tabs">${tabs
      .map(
        ([k, label]) =>
          `<button type="button" class="${purchasesTab === k ? 'active' : ''}" data-action="purchases-tab" data-tab="${k}">${label}</button>`,
      )
      .join('')}</div>${tabContent}`
  );
}

// ─── 5TH ROLE: SUPPLIER PORTAL VIEW (ncc01 / Admin) ──────────────────────────
function supplierPortalView() {
  if (!apiState.supplierPortalLoaded && !apiState.loading.supplierPortal) {
    loadSupplierPortalData();
  }
  const list = apiState.supplierPortalPurchases || [];
  const p = paginate(list, 'supplier-portal');
  const waiting = list.filter((x) => ['GuiNCC', 'ThuongLuong'].includes(x.status)).length;
  const agreed = list.filter((x) => ['DaThongNhat', 'DangNhanHang'].includes(x.status)).length;
  const done = list.filter((x) => x.status === 'Confirmed').length;

  return (
    heading(
      'CỔNG NHÀ CUNG CẤP (SUPPLIER PORTAL)',
      'Đơn đặt hàng từ RetailFlow',
      `Tài khoản NCC chỉ xem và phản hồi đúng các đơn hàng thuộc mã nhà cung cấp của mình (cách ly dữ liệu 3 lớp RBAC).`,
      action('portal-refresh', 'Tải lại đơn hàng', 'return', 'small'),
    ) +
    stats([
      ['Tổng đơn đặt hàng', number(list.length), 'Chỉ gồm đơn gửi tới NCC của bạn', 'receipt'],
      ['Chờ NCC phản hồi', number(waiting), 'Cần Chấp nhận / Đề xuất giá / Từ chối', 'clock'],
      ['Đã thống nhất giao', number(agreed), 'Đang chuẩn bị / giao hàng theo GRN', 'truck'],
      ['Đã hoàn tất nhập kho', number(done), 'Cửa hàng đã xác nhận nhận đủ', 'check'],
    ]) +
    `<section class="panel">
      <div class="panel-head">
        <div>
          <h2>Danh sách đơn đặt hàng (PO) gửi đến Nhà cung cấp</h2>
          <p class="sub">Bạn có thể xác nhận giao đủ (ACCEPT), đề xuất giá/số lượng mới (COUNTER) hoặc từ chối kèm lý do (REJECT).</p>
        </div>
      </div>
      <div class="table-tools">
        ${filterInput('portalSearch', 'Tìm theo mã PO, ghi chú…')}
        ${filterSelect('portalStatus', [
          ['', 'Tất cả trạng thái'],
          ['GuiNCC', 'Mới gửi — Chờ phản hồi'],
          ['ThuongLuong', 'Cửa hàng thương lượng lại'],
          ['NCCPhanHoi', 'Đã gửi đề xuất'],
          ['DaThongNhat', 'Đã thống nhất'],
          ['DangNhanHang', 'Đang giao nhận'],
          ['Confirmed', 'Hoàn tất'],
        ])}
      </div>
      ${
        apiState.loading.supplierPortal && !apiState.supplierPortalLoaded
          ? '<div class="panel-body"><div class="note">Đang tải danh sách đơn đặt hàng của nhà cung cấp…</div></div>'
          : table(
              ['Mã PO', 'Ngày tạo', 'Ngày giao DK', 'Mặt hàng / SL', 'Tổng giá trị', 'Trạng thái', 'Thao tác'],
              p.items.map(
                (po) => `<tr>
                  <td class="name"><code>${e(po.id)}</code></td>
                  <td>${date(po.createdAt)}</td>
                  <td>${po.expectedDeliveryDate ? dateOnly(po.expectedDeliveryDate) : '—'}</td>
                  <td>${number(po.itemCount)} SP · <strong>${number(po.totalQty)}</strong> đv</td>
                  <td class="money">${money(po.totalAmount)}</td>
                  <td>${status(po.status)}</td>
                  <td>
                    <div class="action-group">
                      ${action('portal-detail', 'Chi tiết', 'eye', 'xs', `data-id="${e(po.id)}"`)}
                      ${
                        ['GuiNCC', 'ThuongLuong'].includes(po.status)
                          ? action('portal-respond', 'Phản hồi PO', 'check', 'xs primary', `data-id="${e(po.id)}"`)
                          : ''
                      }
                    </div>
                  </td>
                </tr>`,
              ),
            ) + p.foot
      }
    </section>`
  );
}

async function supplierRespondModal(purchaseId, isStoreCounter = false) {
  const res = isStoreCounter ? await api.getPurchase(purchaseId) : await api.getSupplierPortalPurchase(purchaseId);
  const po = res.item;
  if (!po) throw new Error('Không tìm thấy đơn đặt hàng.');
  modalContext = { type: isStoreCounter ? 'purchase-counter' : 'portal-respond', id: po.id };

  showModal(
    isStoreCounter ? `Cửa hàng thương lượng lại · ${e(po.id)}` : `Nhà cung cấp phản hồi PO · ${e(po.id)}`,
    `<form id="${isStoreCounter ? 'purchase-counter-form' : 'portal-respond-form'}">
      <div class="modal-content stack">
        <div class="note">
          Nhà cung cấp: <strong>${e(po.supplierName)}</strong> · Tổng hiện tại: <strong class="money">${money(po.totalAmount)}</strong>
        </div>
        ${
          !isStoreCounter
            ? selectField(
                'Quyết định phản hồi (*)',
                'action',
                [
                  ['ACCEPT', 'ACCEPT — Chấp nhận giao đủ theo điều khoản PO'],
                  ['COUNTER', 'COUNTER — Đề xuất điều chỉnh đơn giá / số lượng'],
                  ['REJECT', 'REJECT — Từ chối đơn đặt hàng (bắt buộc nhập lý do)'],
                ],
                'ACCEPT',
                'required',
              )
            : ''
        }
        ${field('Ngày giao hàng dự kiến', 'expectedDeliveryDate', po.expectedDeliveryDate || addVnDaysYmd(3), 'date')}
        ${table(
          ['SKU', 'Sản phẩm', 'SL đặt/đề xuất', 'Đơn giá (₫)'],
          (po.items || []).map(
            (i) => `<tr>
              <td><code>${e(i.sku)}</code></td>
              <td class="name">${e(i.productName)}</td>
              <td><input type="number" min="1" step="1" value="${i.qty}" data-nego-qty="${e(i.productId)}" aria-label="Số lượng đề xuất ${e(i.productName)}" style="width:88px"></td>
              <td><input type="number" min="0" step="1" value="${i.unitCost}" data-nego-cost="${e(i.productId)}" aria-label="Đơn giá đề xuất ${e(i.productName)}" style="width:110px"></td>
            </tr>`,
          ),
        )}
        <label class="field full">
          <span>Ghi chú thương lượng / Lý do</span>
          <textarea name="note" placeholder="${isStoreCounter ? 'Nhập đề xuất điều chỉnh của cửa hàng…' : 'Ghi chú xác nhận / đề xuất giá / lý do từ chối…'}"></textarea>
        </label>
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn primary" type="submit">${icon('check')}${isStoreCounter ? 'Gửi thương lượng' : 'Gửi phản hồi'}</button>
      </div>
    </form>`,
    true,
  );
}

async function createGrnModal(prefillPurchaseId = '') {
  if (!apiState.purchasesLoaded) await loadPurchasesData(true);
  const eligiblePos = (apiState.purchases || []).filter((p) => ['DaThongNhat', 'DangNhanHang'].includes(p.status));
  if (!eligiblePos.length) {
    throw new Error('Không có đơn đặt hàng (PO) nào ở trạng thái Đã thống nhất / Đang nhận hàng để lập GRN.');
  }
  const targetPoId = (prefillPurchaseId && eligiblePos.some((p) => p.id === prefillPurchaseId) && prefillPurchaseId) || eligiblePos[0].id;
  const detailRes = await api.getPurchase(targetPoId);
  const po = detailRes.item;
  if (po.b2b?.revision) return b2bGrnModal(po, eligiblePos);
  const defaultExp = addVnDaysYmd(180);
  modalContext = { type: 'grn-create', purchaseId: po.id };

  showModal(
    `Lập phiếu nhận hàng (GRN) · PO ${e(po.id)}`,
    `<form id="grn-api-form">
      <div class="modal-content stack">
        ${selectField(
          'Đơn đặt hàng (PO) (*)',
          'purchaseId',
          eligiblePos.map((x) => [x.id, `${x.id} · ${x.supplierName} (${x.statusLabel})`]),
          po.id,
          'id="grn-po-select" required',
          true,
        )}
        <div class="note">
          Nhập số lượng thực nhận cho đợt này (có thể nhận một phần). Sản phẩm quản lý hạn dùng bắt buộc nhập <strong>Hạn sử dụng (*)</strong>.
        </div>
        <div class="row gap8 wrap">
          ${action('grn-scan', 'Quét mã nhận +1', 'scan', 'small teal')}
          ${action('grn-reset-zero', 'Đặt SL về 0 để quét đếm', 'return', 'small')}
        </div>
        ${table(
          ['Sản phẩm', 'Đặt / Đã nhận', 'SL nhận đợt này (*)', 'Đơn giá (₫)', 'HSD (*)', 'Mã lô'],
          (po.items || []).map(
            (i) => `<tr data-scan-product-id="${e(i.productId)}" data-scan-sku="${e(i.sku)}">
              <td class="name"><strong>${e(i.productName)}</strong><div class="sub"><code>${e(i.sku)}</code></div></td>
              <td>${number(i.qty)} / <strong>${number(i.receivedQty || 0)}</strong> (còn ${number(i.remainingQty)})</td>
              <td><input type="number" min="0" max="${i.remainingQty}" step="1" value="${i.remainingQty}" data-grn-qty="${e(i.productId)}" data-base-max="${i.remainingQty}" aria-label="Số lượng nhận ${e(i.productName)}" style="width:82px">
                ${productQuantitySelect(apiState.products?.find((p) => p.id === i.productId), 'Đơn vị nhận', `unit-${i.productId}`, `data-grn-unit="${e(i.productId)}"`)}</td>
              <td><input type="number" min="0" step="1" value="${i.unitCost}" data-grn-cost="${e(i.productId)}" aria-label="Đơn giá nhận ${e(i.productName)}" style="width:105px"></td>
              <td><input type="date" value="${e(i.expiryDate || defaultExp)}" data-grn-exp="${e(i.productId)}" aria-label="Hạn sử dụng ${e(i.productName)}" ${i.hasExpiry !== false ? 'required' : ''}></td>
              <td><input type="text" value="${e(i.batchCode || '')}" data-grn-batch="${e(i.productId)}" aria-label="Mã lô ${e(i.productName)}" placeholder="Tự sinh" style="width:105px"></td>
            </tr>`,
          ),
        )}
        ${textField('Ghi chú nhận hàng / Kiểm tra QC', 'note', 'Kiểm đếm thực nhận tại kho cửa hàng')}
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn primary" type="submit">${icon('check')}Tạo phiếu nhận hàng (GRN)</button>
      </div>
    </form>`,
    true,
  );
}

function b2bStatus(value) {
  const map = {
    PENDING: ['Chờ gửi', 'yellow'],
    IN_PROGRESS: ['Đang gửi', 'blue'],
    RETRYING: ['Hẹn gửi lại', 'yellow'],
    DELIVERED: ['Đã giao', 'green'],
    DEAD_LETTER: ['Cần xử lý', 'red'],
    MATCHED: ['Đã đối chiếu', 'green'],
    VARIANCE_HOLD: ['Tạm giữ thanh toán', 'red'],
    DISPUTED: ['Đang tranh chấp', 'red'],
    OPEN: ['Chờ phản hồi', 'yellow'],
    CREDIT_ACCEPTED: ['Đã nhận credit', 'green'],
    CLOSED: ['Bình thường (CLOSED)', 'green'],
    HALF_OPEN: ['Thử phục hồi (HALF_OPEN)', 'yellow'],
  };
  if (!value) return '—';
  const [label, color] = map[value] || [e(value), 'gray'];
  return badge(label, color);
}

function b2bEventAge(iso) {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return date(iso);
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'Vừa xong';
  if (mins < 60) return `${mins} phút trước`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} giờ trước`;
  return `${Math.floor(hrs / 24)} ngày trước`;
}

function payableAgingBadge(ap) {
  if (!ap || Number(ap.balanceAmount || 0) <= 0 || !ap.dueDate) return '';
  const today = todayVnYmd();
  const diffDays = Math.round((Date.parse(String(ap.dueDate).slice(0, 10) + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
  if (diffDays < 0) return `<div class="sub"><span class="badge red">Quá hạn ${number(Math.abs(diffDays))} ngày</span></div>`;
  if (diffDays <= 3) return `<div class="sub"><span class="badge yellow">Đến hạn sau ${number(diffDays)} ngày</span></div>`;
  return `<div class="sub"><span class="badge green">Còn ${number(diffDays)} ngày</span></div>`;
}

async function payableDetailModal(payableId) {
  const { item: ap } = await api.getPayable(payableId);
  if (!ap) throw new Error('Không tìm thấy phiếu công nợ NCC.');
  const payments = ap.payments || [];
  showModal(
    `Chi tiết & Lịch sử công nợ · ${e(ap.id)}`,
    `<div class="modal-content stack">
      <div class="detail-grid">
        <div><small>Nhà cung cấp</small><strong>${e(ap.supplierName)}</strong></div>
        <div><small>Chứng từ gốc</small><strong><code>${e(ap.purchaseId)}</code>${ap.receiptId ? ` / <code>${e(ap.receiptId)}</code>` : ''}</strong></div>
        <div><small>Tổng nợ / Đã trả</small><strong class="money">${money(ap.totalAmount)} / ${money(ap.paidAmount)}</strong></div>
        <div><small>Dư nợ còn lại</small><strong class="money ${ap.balanceAmount > 0 ? 'negative' : 'positive'}">${money(ap.balanceAmount)}</strong></div>
        <div><small>Hạn thanh toán</small><strong>${dateOnly(ap.dueDate)}</strong>${payableAgingBadge(ap)}</div>
        <div><small>Đối chiếu B2B / Trạng thái</small><strong>${ap.matchStatus ? b2bStatus(ap.matchStatus) : e(ap.statusLabel || ap.status)}</strong></div>
      </div>
      <h3>Lịch sử thanh toán (${number(payments.length)} đợt)</h3>
      ${payments.length
        ? `<div class="payment-timeline">${payments.map((p) => `<div class="payment-timeline-item">
            <div class="between wrap">
              <div><strong>${e(p.paymentMethod === 'BANK_TRANSFER' ? 'Chuyển khoản ngân hàng' : p.paymentMethod === 'CASH' ? 'Tiền mặt tại quầy' : p.paymentMethod)}</strong> · <code>${e(p.paymentRef || '—')}</code></div>
              <strong class="money positive">+${money(p.amount)}</strong>
            </div>
            <div class="sub">${date(p.createdAt)} · Người ghi nhận: <strong>${e(p.actorName || '—')}</strong>${p.note ? ' · ' + e(p.note) : ''}</div>
          </div>`).join('')}</div>`
        : empty('Chưa phát sinh thanh toán', 'Chứng từ này chưa có đợt chi tiền nào.', 'cash')}
    </div>
    <div class="modal-footer">
      ${action('close-modal', 'Đóng')}
      ${ap.balanceAmount > 0 && (!ap.matchStatus || ap.matchStatus === 'MATCHED') ? action('payable-pay', 'Ghi nhận chi', 'cash', 'primary', `data-id="${e(ap.id)}"`) : ''}
    </div>`,
    true,
  );
}

function b2bReplayModal(eventId, correlationId = '') {
  if (!store.hasPermission('PURCHASE_APPROVE')) {
    notify('Bạn không có quyền gửi lại sự kiện B2B (PURCHASE_APPROVE).', true);
    return;
  }
  modalContext = { type: 'b2b-replay', eventId };
  showModal(
    `Gửi lại sự kiện DLQ · ${e(correlationId || eventId)}`,
    `<form id="b2b-replay-form">
      <div class="modal-content stack">
        <div class="note yellow">Sự kiện lỗi (<code>DEAD_LETTER</code>) sẽ được đưa về hàng đợi <code>PENDING</code> và ghi nhận người thực hiện + lý do vào Nhật ký kiểm toán.</div>
        ${field('Lý do gửi lại (*)', 'reason', 'Gửi lại thủ công', 'text', 'required minlength="2" maxlength="300"')}
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button type="submit" class="btn primary">${icon('refresh')}Xác nhận gửi lại</button>
      </div>
    </form>`,
  );
}

function b2bLifecycleSteps(po) {
  const st = po.status;
  const isCancelled = st === 'Cancelled';
  const confirmed = ['GuiNCC', 'NCCPhanHoi', 'ThuongLuong', 'DaThongNhat', 'DangNhanHang', 'Confirmed'].includes(st);
  const agreed = ['DaThongNhat', 'DangNhanHang', 'Confirmed'].includes(st);
  const hasGrn = Number(po.totalReceivedQty || 0) > 0 || ['DangNhanHang', 'Confirmed'].includes(st);
  const fullyReceived = st === 'Confirmed';
  const steps = [
    ['PO', isCancelled ? 'err' : 'done'],
    ['Xác nhận', isCancelled ? 'err' : agreed ? 'done' : confirmed ? 'active' : ''],
    ['ASN', isCancelled ? '' : hasGrn ? 'done' : agreed ? 'active' : ''],
    ['GRN', isCancelled ? '' : fullyReceived ? 'done' : hasGrn ? 'active' : ''],
    ['Hóa đơn', isCancelled ? '' : fullyReceived ? 'done' : hasGrn ? 'active' : ''],
    ['Công nợ', isCancelled ? '' : fullyReceived ? 'active' : ''],
  ];
  const stateLabels = {
    done: ' — Đã hoàn thành',
    active: ' — Đang thực hiện',
    err: ' — Đã từ chối / Có lỗi',
  };
  const currentStepIdx = steps.findIndex(([, state]) => state === 'active');
  const doneSvg = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
  return `<ol class="b2b-stepper b2b-lifecycle" role="list" aria-label="Tiến độ vòng đời PO">${steps
    .map(([label, state], idx) => `<li class="b2b-stepper-node${state ? ' ' + state : ''}"${idx === currentStepIdx ? ' aria-current="step"' : ''}>
      <span class="b2b-stepper-dot" aria-hidden="true">${state === 'done' ? doneSvg : state === 'err' ? '!' : idx + 1}</span>
      <span class="b2b-stepper-label">${e(label)}</span><span class="sr-only">${e(stateLabels[state] || ' — Chưa thực hiện')}</span>
    </li>`)
    .join('')}</ol>`;
}

function b2bConsoleView() {
  const outbox = apiState.b2bOutbox || [];
  const partners = apiState.b2bStatus || [];
  const pos = apiState.purchases || [];
  const isHqManager = typeof canManageB2bConnections === 'function' && canManageB2bConnections();
  const activeCount = isHqManager
    ? partners.filter((p) => p.enabled && p.circuit !== 'OPEN').length
    : outbox.filter((x) => x.status === 'DELIVERED').length;
  const pendingCount = outbox.filter((x) => ['PENDING', 'IN_PROGRESS'].includes(x.status)).length;
  const retryingCount = outbox.filter((x) => x.status === 'RETRYING').length;
  const dlqCount = outbox.filter((x) => x.status === 'DEAD_LETTER').length;

  const kpis = `<div class="b2b-console-kpis">
    <div class="b2b-kpi-card is-ok"><span class="b2b-kpi-label">${isHqManager ? 'Hoạt động (Đối tác)' : 'Hoạt động (Đã giao)'}</span><strong class="b2b-kpi-value">${number(activeCount)}</strong></div>
    <div class="b2b-kpi-card"><span class="b2b-kpi-label">Chờ gửi / Đang gửi</span><strong class="b2b-kpi-value">${number(pendingCount)}</strong></div>
    <div class="b2b-kpi-card is-warn"><span class="b2b-kpi-label">Đang thử lại</span><strong class="b2b-kpi-value">${number(retryingCount)}</strong></div>
    <div class="b2b-kpi-card ${dlqCount > 0 ? 'is-danger' : ''}"><span class="b2b-kpi-label">Cần xử lý (DLQ)</span><strong class="b2b-kpi-value">${number(dlqCount)}</strong></div>
  </div>`;

  const subTabs = [
    ['overview', 'Tổng quan & Nhà cung cấp'],
    ['lifecycle', 'Vòng đời Đơn mua (PO → Công nợ)'],
    ['queue', `Hàng đợi & DLQ (${number(outbox.length)})`],
  ];

  let body = '';
  if (apiState.loading.b2b && !apiState.b2bLoaded) {
    body = loadingBlock('Đang tải trung tâm vận hành B2B…');
  } else if (b2bConsoleSubTab === 'overview') {
    const q = filters.b2bPartnerSearch || '';
    const circuitFilter = filters.b2bCircuit || '';
    const filteredPartners = partners.filter((p) =>
      match(`${p.supplierCode} ${p.endpointUrl || ''} ${p.activeKeyId || ''}`, q) && (!circuitFilter || p.circuit === circuitFilter),
    );
    body = `<div class="table-tools">
      ${filterInput('b2bPartnerSearch', 'Tìm mã đối tác, endpoint, key ID…')}
      ${filterSelect('b2bCircuit', [['', 'Tất cả mạch'], ['CLOSED', 'CLOSED (Bình thường)'], ['HALF_OPEN', 'HALF_OPEN (Thử phục hồi)'], ['OPEN', 'OPEN (Ngắt mạch)']])}
    </div>` +
    (isHqManager
      ? (filteredPartners.length
          ? `<div class="b2b-conn-grid">${filteredPartners.map((p) => {
              const circuitBadge = p.circuit === 'OPEN' ? badge(`OPEN (${number(p.failures || 0)} lỗi)`, 'red') : b2bStatus(p.circuit || 'CLOSED');
              return `<article class="b2b-conn-card">
                <div class="b2b-conn-head">
                  <div>
                    <div class="b2b-conn-title">${e(p.supplierCode)}</div>
                    <div class="sub">${e(p.endpointUrl || p.source || 'env')}</div>
                  </div>
                  <div class="row gap4">${p.enabled ? badge('Đang bật', 'green') : badge('Đang tắt', 'gray')}${circuitBadge}</div>
                </div>
                <div class="b2b-conn-meta">
                  <div><small>Khóa chính (Masked)</small><strong><code>${e(p.activeKeyId || 'env-key')}</code></strong></div>
                  <div><small>Khóa chuyển tiếp (Grace)</small><strong>${p.graceKeyId ? `<code>${e(p.graceKeyId)}</code>` : 'Không có'}</strong></div>
                  <div><small>Luồng / Timeout</small><strong>${number(p.maxConcurrency || 1)} luồng · ${number(p.timeoutMs || 4000)}ms</strong></div>
                  <div><small>Chờ / DLQ / Đã giao</small><strong>${number(p.queue || 0)} / <span class="${p.deadLetter ? 'negative' : ''}">${number(p.deadLetter || 0)}</span> / ${number(p.delivered || 0)}</strong></div>
                </div>
              </article>`;
            }).join('')}</div>`
          : empty('Không có đối tác B2B khớp bộ lọc', 'Cấu hình kết nối B2B tại mục Nhà cung cấp (Trụ sở HQ).', 'branch'))
      : '<div class="panel-body"><div class="note">Cấu hình khóa HMAC và Circuit Breaker được quản lý ở cấp Trụ sở (HQ). Tại chi nhánh hiện tại bạn vẫn theo dõi được vòng đời đơn mua và hàng đợi đồng bộ ở các tab bên cạnh.</div></div>');
  } else if (b2bConsoleSubTab === 'lifecycle') {
    const recentPos = pos.slice(0, 15);
    body = recentPos.length
      ? table(
          ['Mã PO / NCC', 'Tiến độ nhận (GRN)', 'Chuỗi vòng đời (PO → Công nợ)', 'Trạng thái', 'Thao tác'],
          recentPos.map((po) => `<tr>
            <td class="name"><code>${e(po.id)}</code><div class="sub">${e(po.supplierName)}</div></td>
            <td class="money"><strong>${number(po.totalReceivedQty || 0)}</strong> / ${number(po.totalQty)} đv<div class="sub">${money(po.totalAmount)}</div></td>
            <td>${b2bLifecycleSteps(po)}</td>
            <td>${status(po.status)}</td>
            <td>${action('purchase-detail', 'Chi tiết & ASN', 'eye', 'xs', `data-id="${e(po.id)}"`)}</td>
          </tr>`),
        )
      : empty('Chưa có đơn đặt hàng B2B', 'Tạo đơn đặt hàng hoặc tạo PO nháp từ gợi ý nhập hàng.', 'truck');
  } else {
    const qFilter = filters.b2bQueueStatus || '';
    const qSearch = filters.b2bQueueSearch || '';
    const rows = outbox.filter((item) =>
      (!qFilter || item.status === qFilter) && match(`${item.correlationId} ${item.eventType} ${item.partnerId || ''} ${item.lastError || ''}`, qSearch),
    );
    body = `<div class="table-tools">
      ${filterInput('b2bQueueSearch', 'Tìm mã liên kết, sự kiện, lỗi…')}
      ${filterSelect('b2bQueueStatus', [['', 'Tất cả trạng thái'], ['PENDING', 'Chờ gửi (PENDING)'], ['IN_PROGRESS', 'Đang gửi (IN_PROGRESS)'], ['RETRYING', 'Đang thử lại (RETRYING)'], ['DELIVERED', 'Đã giao (DELIVERED)'], ['DEAD_LETTER', 'Cần xử lý (DEAD_LETTER)']])}
    </div>` +
    (rows.length
      ? table(
          ['Chi nhánh / Đối tác / Mã liên kết', 'Sự kiện', 'Lần gửi', 'Trạng thái & Lỗi', 'Thao tác'],
          rows.map((item) => `<tr>
            <td>${e(item.branchId)} · ${e(item.partnerId || '—')}<div class="sub"><code>${e(item.correlationId)}</code></div></td>
            <td>${e(item.eventType)}</td>
            <td class="money">${number(item.attempts)} lần<div class="sub">${b2bEventAge(item.createdAt)}</div></td>
            <td class="wrap-cell">${b2bStatus(item.status)}${item.lastError ? `<div class="sub negative">${e(item.lastError)}</div>` : ''}${item.replayReason ? `<div class="sub">Replay: ${e(item.replayReason)}</div>` : ''}</td>
            <td>${item.status === 'DEAD_LETTER' && store.hasPermission('PURCHASE_APPROVE')
              ? action('b2b-replay-modal', 'Gửi lại (DLQ)', 'refresh', 'xs primary', `data-id="${e(item.eventId)}" data-correlation="${e(item.correlationId)}"`)
              : '<span class="sub">—</span>'}</td>
          </tr>`),
          'b2b-queue-table',
        )
      : empty('Hàng đợi B2B sạch', 'Không có sự kiện nào khớp điều kiện lọc hiện tại.', 'check'));
  }

  return `${kpis}<section class="panel">
    <div class="panel-head">
      <div>
        <h2>Trung tâm vận hành Nhà cung cấp (B2B Supplier Console)</h2>
        <p class="sub">Giám sát trạng thái kết nối, mạch Circuit Breaker, vòng đời PO → ASN → GRN → Hóa đơn → Công nợ và xử lý hàng đợi DLQ.</p>
      </div>
      ${action('b2b-refresh', 'Làm mới dữ liệu', 'refresh', 'small')}
    </div>
    <div class="b2b-subtabs" role="tablist" aria-label="Phân khu trung tâm B2B">
      ${subTabs.map(([k, label]) => `<button type="button" role="tab" aria-selected="${b2bConsoleSubTab === k}" class="${b2bConsoleSubTab === k ? 'active' : ''}" data-action="b2b-subtab" data-subtab="${k}">${label}</button>`).join('')}
    </div>
    ${apiState.b2bError ? `<div class="panel-body"><div class="note red" role="alert">${e(apiState.b2bError)}</div></div>` : ''}
    ${body}
  </section>`;
}

async function b2bOutboxModal() {
  const { items } = await api.listB2bOutbox();
  showModal('Theo dõi đồng bộ B2B', `<div class="modal-content stack">${items.length
    ? table(['Chi nhánh / Mã liên kết', 'Sự kiện', 'Lần gửi', 'Trạng thái', 'Thao tác'], items.map((item) => `<tr>
      <td>${e(item.branchId)} · <code>${e(item.correlationId)}</code></td><td>${e(item.eventType)}</td>
      <td>${number(item.attempts)}</td><td>${b2bStatus(item.status)}<div class="sub">${e(item.lastError || '')}</div></td>
      <td>${item.status === 'DEAD_LETTER' && store.hasPermission('PURCHASE_APPROVE')
        ? action('b2b-replay-modal', 'Gửi lại', 'refresh', 'small', `data-id="${e(item.eventId)}" data-correlation="${e(item.correlationId)}"`) : ''}</td></tr>`))
    : '<p>Chi nhánh chưa có sự kiện B2B.</p>'}</div>
    <div class="modal-footer">${action('b2b-outbox', 'Làm mới', 'refresh')}${action('close-modal', 'Đóng')}</div>`, true);
}

function b2bGrnModal(po, eligiblePos, selected = '') {
  const incoming = po.b2b.asns.filter((row) => !row.receipt_id);
  const asn = incoming.find((row) => row.asn_no === selected) || incoming[0];
  modalContext = { type: 'grn-create', purchaseId: po.id };
  showModal(`Kiểm hàng ASN · PO ${e(po.id)}`, `<form id="b2b-grn-form">
    <div class="modal-content stack">
      ${selectField('Đơn đặt hàng', 'purchaseId', eligiblePos.map((row) => [row.id, `${row.id} · ${row.supplierName}`]),
        po.id, 'id="grn-po-select" required', true)}
      ${asn ? `${selectField('Chuyến hàng ASN', 'asnNo', incoming.map((row) => [row.asn_no, `${row.asn_no} · ${row.expected_arrival_date}`]),
        asn.asn_no, 'id="b2b-grn-asn" required', true)}
      ${table(['Sản phẩm / lô', 'Hạn dùng', 'Đã gửi', 'Nhận', 'Từ chối', 'Lý do từ chối / ngoại lệ'], asn.lines.map((line) => `
          <tr data-asn-line="${line.line_no}">
            <td>${e(po.items.find((row) => row.productId === line.product_id)?.productName || line.product_id)}
              <div class="sub">${e(line.batch_code)}</div></td><td>${e(line.expiry_date || '—')}</td>
            <td>${number(line.shipped_qty)}</td>
            <td><input aria-label="Số lượng nhận" data-qc-accepted type="number" min="0" max="${line.shipped_qty}" value="${line.shipped_qty}" required></td>
            <td><input aria-label="Số lượng từ chối" data-qc-rejected type="number" min="0" max="${line.shipped_qty}" value="0" required></td>
            <td><input aria-label="Lý do từ chối" data-qc-reason maxlength="300" placeholder="Lý do từ chối">
              <input aria-label="Lý do ngoại lệ hạn dùng" data-qc-override maxlength="300" placeholder="Ngoại lệ hạn dùng"></td>
          </tr>`))}`
        : '<p>PO này chưa có ASN sẵn sàng để nhận.</p>'}
      ${formError()}
    </div>
    <div class="modal-footer">${action('close-modal', 'Đóng')}
      ${asn ? '<button type="submit" class="btn primary">Lập GRN chờ duyệt</button>' : ''}</div>
  </form>`, true);
  $('#b2b-grn-asn')?.addEventListener('change', (event) => b2bGrnModal(po, eligiblePos, event.target.value));
}

async function payablePayModal(payableId) {
  const res = await api.getPayable(payableId);
  const ap = res.item;
  if (!ap) throw new Error('Không tìm thấy phiếu công nợ NCC.');
  modalContext = { type: 'payable-pay', id: ap.id };

  showModal(
    `Thanh toán công nợ NCC · ${e(ap.id)}`,
    `<form id="payable-pay-form">
      <div class="modal-content stack">
        <div class="detail-grid">
          <div><small>Nhà cung cấp</small><strong>${e(ap.supplierName)}</strong></div>
          <div><small>Chứng từ gốc</small><strong><code>${e(ap.purchaseId)}</code>${ap.receiptId ? ` / ${e(ap.receiptId)}` : ''}</strong></div>
          <div><small>Tổng nợ / Đã trả</small><strong class="money">${money(ap.totalAmount)} / ${money(ap.paidAmount)}</strong></div>
          <div><small>Dư nợ còn lại</small><strong class="money negative">${money(ap.balanceAmount)}</strong></div>
        </div>
        ${(ap.payments || []).length ? `<div class="note">Đã thanh toán <strong>${number(ap.payments.length)}</strong> đợt trước đó (gần nhất: ${money(ap.payments[0].amount)} lúc ${date(ap.payments[0].createdAt)}).</div>` : ''}
        ${field('Số tiền thanh toán đợt này (₫) (*)', 'amount', ap.balanceAmount, 'number', `required min="1" max="${ap.balanceAmount}" step="1"`)}
        ${selectField(
          'Phương thức chi (*)',
          'paymentMethod',
          [
            ['BANK_TRANSFER', 'Chuyển khoản ngân hàng'],
            ['CASH', 'Tiền mặt tại quầy'],
          ],
          'BANK_TRANSFER',
          'required',
        )}
        ${field('Mã ủy nhiệm chi / tham chiếu', 'paymentRef', `UNC${Date.now().toString().slice(-6)}`, 'text', 'maxlength="100"')}
        ${textField('Ghi chú thanh toán', 'note', `Thanh toán công nợ ${ap.id}`)}
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn primary" type="submit">${icon('check')}Ghi nhận thanh toán</button>
      </div>
    </form>`,
  );
}

async function supplierReturnModal() {
  if (!apiState.suppliersLoaded) await loadCatalogMeta(true);
  const batchesRes = await api.listBatches({});
  const batches = (batchesRes.items || []).filter((b) => Number(b.qtyRemaining) > 0 && b.status !== 'DaHuy');
  const activeSuppliers = (apiState.suppliers || []).filter((s) => s.status === 'HoatDong');
  if (!activeSuppliers.length || !batches.length) {
    throw new Error('Cần có nhà cung cấp hoạt động và lô hàng còn tồn để lập phiếu trả NCC.');
  }
  const firstBatch = batches[0];
  modalContext = { type: 'supret-create' };

  showModal(
    'Lập phiếu trả hàng về Nhà cung cấp (TRA_NCC)',
    `<form id="supret-api-form">
      <div class="modal-content stack">
        <div class="note yellow">
          Phiếu trả NCC sau khi Quản lý duyệt sẽ trừ tồn lô hàng, ghi Thẻ kho <code>TRA_NCC</code> và tự động giảm trừ công nợ NCC (nếu gắn PO/GRN).
        </div>
        ${selectField(
          'Nhà cung cấp (*)',
          'supplierId',
          activeSuppliers.map((s) => [s.id, `${s.name} (${s.id})`]),
          activeSuppliers[0].id,
          'required',
          true,
        )}
        ${selectField(
          'Lô hàng xuất trả (*)',
          'batchId',
          batches.map((b) => [b.id, `${b.batchCode} · ${b.productName} (${b.sku}) · Tồn lô: ${b.qtyRemaining} · Vốn: ${money(b.unitCost)}`]),
          firstBatch.id,
          'required',
          true,
        )}
        <div class="form-grid">
          ${field('Số lượng trả NCC (*)', 'qty', 1, 'number', 'required min="1" step="1"')}
          ${field('Mã PO gốc (tùy chọn, để giảm công nợ)', 'purchaseId', firstBatch.purchaseId || '', 'text', 'placeholder="VD: PN0001"')}
        </div>
        <label class="field full">
          <span>Lý do trả hàng NCC (*)</span>
          <textarea name="reason" required minlength="3" maxlength="300" placeholder="VD: Hàng lỗi nhà sản xuất, giao sai quy cách, bao bì móp méo…"></textarea>
        </label>
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn danger" type="submit">${icon('return')}Gửi phiếu trả NCC</button>
      </div>
    </form>`,
    true,
  );
}

async function purchaseModal(prefillProductId = '', editPurchaseId = '') {
  if (!apiState.suppliersLoaded || !apiState.productsLoaded) {
    await Promise.all([loadCatalogMeta(true), loadProductsData(true)]);
  }
  let editingPo = null;
  if (editPurchaseId) {
    const res = await api.getPurchase(editPurchaseId);
    editingPo = res.item;
    if (!editingPo || editingPo.status !== 'Draft') {
      throw new Error('Chỉ được chỉnh sửa phiếu nhập đang ở trạng thái Nháp (Draft).');
    }
  }

  const activeSuppliers = (apiState.suppliers || []).filter((s) => s.status === 'HoatDong');
  if (!activeSuppliers.length) {
    throw new Error('Chưa có nhà cung cấp nào đang ở trạng thái Hoạt động (BR-02).');
  }

  const prefillProd = prefillProductId
    ? (apiState.products || []).find((p) => p.id === prefillProductId && p.status === 'DangKinhDoanh')
    : null;
  if (prefillProductId && (!prefillProd || !activeSuppliers.some((s) => s.id === prefillProd.supplierId))) {
    throw new Error('Sản phẩm hoặc nhà cung cấp đã ngừng hoạt động, không thể nhập hàng (BR-02).');
  }

  const defaultExp = addVnDaysYmd(180);
  const initialSupplierId = editingPo?.supplierId || prefillProd?.supplierId || activeSuppliers[0].id;
  purchaseLines = editingPo
    ? (editingPo.items || []).map((i) => ({
        productId: i.productId,
        sku: i.sku,
        name: i.productName,
        unitName: i.unitName,
        qty: i.qty,
        unitCost: i.unitCost,
        batchCode: i.batchCode || '',
        mfgDate: i.mfgDate || '',
        expiryDate: i.expiryDate || defaultExp,
        hasExpiry: i.hasExpiry !== false,
      }))
    : [];

  modalContext = { type: 'purchase-api', id: editingPo?.id || '' };
  showModal(
    editingPo ? `Sửa đơn đặt hàng nháp · ${e(editingPo.id)}` : 'Tạo đơn đặt hàng / phiếu nhập (Draft)',
    `<form id="purchase-api-form">
      <div class="modal-content stack">
        <div class="note">
          Phiếu lưu ở trạng thái <strong>Nháp (Draft)</strong> — có thể gửi qua Cổng NCC để thương lượng 2 chiều hoặc Quản lý duyệt nhập kho trực tiếp. Sản phẩm có HSD bắt buộc nhập <strong>Hạn sử dụng (*)</strong>.
        </div>
        ${selectField(
          'Nhà cung cấp đang hoạt động (*)',
          'supplierId',
          activeSuppliers.map((s) => [s.id, `${s.name} (${s.id})`]),
          initialSupplierId,
          'id="purchase-supplier" required',
        )}
        <div id="purchase-restock-suggestions"></div>
        <div class="form-grid">
          ${selectField('Sản phẩm thuộc NCC (*)', 'productId', [], '', 'id="purchase-product"', true)}
          ${field('Số lượng nhập (*)', 'qty', 10, 'number', 'id="purchase-qty" min="1" step="1"')}
          ${field('Đơn giá nhập (₫) (*)', 'unitCost', 0, 'number', 'id="purchase-price" min="0" step="1"')}
          ${field('Hạn sử dụng (*)', 'expiryDate', defaultExp, 'date', 'id="purchase-expiry"')}
          ${field('Ngày sản xuất', 'mfgDate', todayVnYmd(), 'date', 'id="purchase-mfg"')}
          ${field('Mã lô (tự sinh nếu trống)', 'batchCode', '', 'text', 'id="purchase-batch" placeholder="VD: LO-2026-01"')}
        </div>
        <div class="row gap8 wrap">
          ${action('purchase-line-add', 'Thêm vào phiếu', 'plus', 'small')}
          ${action('purchase-scan', 'Quét mã thêm SP', 'scan', 'small teal')}
        </div>
        <div id="purchase-lines"></div>
        ${textField('Ghi chú chứng từ nhập hàng', 'note', editingPo?.note || '')}
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn primary" type="submit">${icon('check')}${editingPo ? 'Lưu thay đổi' : 'Lưu phiếu nháp'}</button>
      </div>
    </form>`,
    true,
  );

  updatePurchaseOptions(!editingPo);
  if (prefillProd && !editingPo) {
    addSuggestedPurchase(prefillProd.id);
  }
}

function updatePurchaseOptions(resetLines = true) {
  const sid = $('#purchase-supplier')?.value || '';
  const products = (apiState.products || []).filter((p) => p.status === 'DangKinhDoanh' && p.supplierId === sid);
  const select = $('#purchase-product');
  if (select) {
    select.innerHTML = products.length
      ? products
          .map(
            (p) =>
              `<option value="${e(p.id)}">${e(p.sku)} · ${e(p.name)} (Tồn: ${number(p.stockQty)} ${e(p.unitName)})</option>`,
          )
          .join('')
      : '<option value="">— NCC này chưa có sản phẩm đang kinh doanh —</option>';
  }
  const priceInput = $('#purchase-price');
  if (priceInput) {
    priceInput.value = products[0] ? Number(products[0].costPrice || 0) : 0;
  }
  if (resetLines) {
    purchaseLines = [];
  }
  renderPurchaseLines();
}

function renderPurchaseLines() {
  const host = $('#purchase-lines');
  if (!host) return;
  const totalAmount = purchaseLines.reduce((sum, i) => sum + i.qty * i.unitCost, 0);
  host.innerHTML =
    table(
      ['Mã SKU', 'Mặt hàng', 'SL (*)', 'Đơn giá (₫) (*)', 'Hạn sử dụng (*)', 'Mã lô', 'Thành tiền', ''],
      purchaseLines.map(
        (i, index) => `<tr data-scan-product-id="${e(i.productId)}" data-scan-sku="${e(i.sku)}">
          <td><code>${e(i.sku)}</code></td>
          <td class="name">${e(i.name)}</td>
          <td><input class="purchase-line-input" type="number" min="1" step="1" required value="${i.qty}" data-purchase-field="qty" data-index="${index}" aria-label="Số lượng nhập ${e(i.name)}"></td>
          <td><input class="purchase-line-input purchase-line-price" type="number" min="0" step="1" required value="${i.unitCost}" data-purchase-field="unitCost" data-index="${index}" aria-label="Đơn giá nhập ${e(i.name)}"></td>
          <td><input type="date" ${i.hasExpiry !== false ? 'required' : ''} value="${e(i.expiryDate || '')}" data-purchase-field="expiryDate" data-index="${index}" aria-label="Hạn sử dụng ${e(i.name)}"></td>
          <td><input type="text" style="width:110px" value="${e(i.batchCode || '')}" data-purchase-field="batchCode" data-index="${index}" placeholder="Tự sinh" aria-label="Mã lô ${e(i.name)}"></td>
          <td class="money">${money(i.qty * i.unitCost)}</td>
          <td>${ib('purchase-line-delete', 'trash', 'Xóa dòng hàng', `data-index="${index}"`)}</td>
        </tr>`,
      ),
    ) +
    `<div class="right mt16"><strong>Tổng tiền phiếu nhập: ${money(totalAmount)}</strong></div>`;
  renderSupplierRestockSuggestions();
}

async function purchaseDetail(purchaseId, isPortal = false) {
  const res = isPortal ? await api.getSupplierPortalPurchase(purchaseId) : await api.getPurchase(purchaseId);
  const po = res.item;
  if (!po) throw new Error('Không tìm thấy đơn đặt hàng.');
  const canApprove = store.hasPermission('PURCHASE_APPROVE');
  const isDraft = po.status === 'Draft';

  showModal(
    `Chi tiết đơn đặt hàng (PO) · ${e(po.id)}`,
    `<div class="modal-content stack">
      <div class="detail-grid">
        <div><small>Mã PO</small><strong><code>${e(po.id)}</code></strong></div>
        <div><small>Trạng thái</small><div>${status(po.status)}</div></div>
        <div><small>Nhà cung cấp</small><strong>${e(po.supplierName)}</strong></div>
        <div><small>Người lập phiếu</small><strong>${e(po.createdByName)}</strong></div>
        <div><small>Ngày lập / Giao DK</small><strong>${date(po.createdAt)}${po.expectedDeliveryDate ? ` · Giao: ${dateOnly(po.expectedDeliveryDate)}` : ''}</strong></div>
        <div><small>Tiến độ nhận hàng</small><strong>${number(po.totalReceivedQty || 0)} / ${number(po.totalQty)} đv</strong></div>
      </div>
      ${table(
        ['Sản phẩm', 'Mã SKU', 'Đặt / Đã nhận', 'Đơn giá', 'Lô / HSD', 'Thành tiền'],
        (po.items || []).map(
          (i) => `<tr>
            <td class="name">
              <div class="product-cell">
                <div class="product-thumb">${productImage({ imageUrl: i.imageUrl, name: i.productName }, 'product-thumb-img')}</div>
                <div><strong>${e(i.productName)}</strong><div class="sub">${e(i.unitName)}</div></div>
              </div>
            </td>
            <td><code>${e(i.sku)}</code></td>
            <td class="right"><strong>${number(i.qty)}</strong> / ${number(i.receivedQty || 0)}</td>
            <td class="money">${money(i.unitCost)}</td>
            <td>${i.batchCode ? `<code>${e(i.batchCode)}</code><br>` : ''}<small>${i.expiryDate ? `HSD: ${dateOnly(i.expiryDate)}` : 'Không hạn'}</small></td>
            <td class="money"><strong>${money(i.lineTotal)}</strong></td>
          </tr>`,
        ),
      )}
      <div class="b2b-recon-grid">
        <div class="b2b-recon-cell"><small>1. Đơn đặt hàng (PO)</small><strong>${number(po.totalQty)} đv · ${money(po.totalAmount)}</strong></div>
        <div class="b2b-recon-cell ${Number(po.totalReceivedQty || 0) !== Number(po.totalQty || 0) && Number(po.totalReceivedQty || 0) > 0 ? 'is-diff' : ''}"><small>2. Thực nhận kho (GRN)</small><strong>${number(po.totalReceivedQty || 0)} / ${number(po.totalQty)} đv</strong></div>
        <div class="b2b-recon-cell ${(po.b2b?.asns || []).some((r) => r.match_status && r.match_status !== 'MATCHED') ? 'is-diff' : ''}"><small>3. Đối chiếu 3 bên (PO · GRN · HĐ)</small><strong>${(po.b2b?.asns || []).length ? `${number(po.b2b.asns.length)} chuyến ASN` : status(po.status)}</strong></div>
      </div>
      <div class="right"><strong>Tổng cộng (${number(po.totalQty)} sản phẩm): ${money(po.totalAmount)}</strong></div>
      ${po.b2b?.warnings.map((warning) => `<p class="note yellow">${e(warning)}</p>`).join('') || ''}
      ${po.b2b?.correlationId ? `<h3>Chuyến hàng và đối chiếu B2B</h3>
        <p class="sub">${e(po.b2b.branchId)} · <code>${e(po.b2b.correlationId)}</code> · Phiên bản ${number(po.b2b.revision)}</p>
        ${po.b2b.asns.length ? table(['ASN', 'Dự kiến giao', 'GRN', 'Hóa đơn', 'Đối chiếu'], po.b2b.asns.map((row) =>
          `<tr><td>${e(row.asn_no)}</td><td>${e(row.expected_arrival_date)}</td><td>${e(row.receipt_id || 'Chưa nhận')}</td>
            <td>${e(row.invoice_no || 'Đang chờ')}</td><td>${b2bStatus(row.match_status)}</td></tr>`)) : '<p>Chưa nhận ASN.</p>'}
        ${po.b2b.debitNotes.map((note) => `<p class="sub">${e(note.reason)} · ${money(note.amount)} · ${b2bStatus(note.status)}</p>`).join('')}` : ''}
      ${
        (po.negotiations || []).length
          ? `<div class="note"><strong>Lịch sử thương lượng 2 chiều (${po.negotiations.length} vòng):</strong><br>${po.negotiations
              .map(
                (n) =>
                  `• Vòng ${n.roundNo} · <code>${e(n.action)}</code> bởi <strong>${e(n.actorName)}</strong> (${date(n.createdAt)}): ${e(n.note || '—')}`,
              )
              .join('<br>')}</div>`
          : ''
      }
      <p class="sub"><strong>Ghi chú:</strong> ${e(po.note || 'Không có ghi chú.')}</p>
    </div>
    <div class="modal-footer wrap">
      ${!isPortal && isDraft ? action('purchase-edit', 'Sửa nháp', 'edit', '', `data-id="${e(po.id)}"`) : ''}
      ${!isPortal && isDraft ? action('purchase-send', 'Gửi NCC', 'arrow', 'teal', `data-id="${e(po.id)}"`) : ''}
      ${!isPortal && po.status === 'NCCPhanHoi' && canApprove ? action('purchase-counter', 'Thương lượng lại', 'edit', 'warning', `data-id="${e(po.id)}"`) : ''}
      ${!isPortal && po.status === 'NCCPhanHoi' && canApprove ? action('purchase-agree', 'Chốt thỏa thuận', 'check', 'teal', `data-id="${e(po.id)}"`) : ''}
      ${!isPortal && ['DaThongNhat', 'DangNhanHang'].includes(po.status) ? action('grn-new', 'Lập phiếu nhận (GRN)', 'truck', 'primary', `data-purchase-id="${e(po.id)}"`) : ''}
      ${!isPortal && isDraft && canApprove ? action('purchase-cancel', 'Hủy phiếu', 'trash', 'danger', `data-id="${e(po.id)}"`) : ''}
      ${!isPortal && isDraft && canApprove ? action('purchase-confirm', 'Duyệt nhập trực tiếp', 'check', 'primary', `data-id="${e(po.id)}"`) : ''}
      ${isPortal && !po.b2b?.revision && ['GuiNCC', 'ThuongLuong'].includes(po.status) ? action('portal-respond', 'Phản hồi đơn hàng', 'check', 'primary', `data-id="${e(po.id)}"`) : ''}
      ${action('close-modal', 'Đóng')}
    </div>`,
    true,
  );
}
