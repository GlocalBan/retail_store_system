/* M2: Nhà cung cấp (SQLite Backend + RBAC) & Khách hàng. */
'use strict';

function suppliersApiView() {
  if (!apiState.suppliersLoaded && !apiState.loading.suppliers) {
    loadSuppliersData();
  }
  const canManage = store.hasPermission('SUPPLIER_MANAGE');
  const entries = apiState.suppliers || [];
  const list = entries.filter(
    (x) =>
      match(`${x.id} ${x.name} ${x.phone || ''} ${x.categoryGroup || ''} ${x.areas || ''}`, filters.suppliers || '') &&
      (!filters.supplierStatus || x.status === filters.supplierStatus),
  );
  const p = paginate(list, 'suppliers');
  const areasCount = new Set(
    entries
      .flatMap((s) => String(s.areas || '').split(',').map((x) => x.trim()))
      .filter(Boolean),
  ).size;

  const metrics = [
    ['Tổng nhà cung cấp', number(entries.length), 'Đồng bộ trực tiếp từ CSDL SQLite', 'truck'],
    [
      'Đang hợp tác',
      number(entries.filter((x) => x.active).length),
      'Có thể gắn vào sản phẩm & phiếu nhập',
      'check',
    ],
    [
      'Ngừng hợp tác',
      number(entries.filter((x) => !x.active).length),
      'Soft-Delete bảo toàn chứng từ',
      'lock',
    ],
    ['Vùng cung ứng', number(areasCount), 'Khu vực đối tác phục vụ', 'branch'],
  ];

  const rows = p.items.map((x) => {
    const actionsHtml = [
      action('supplier-api-history', 'Lịch sử', 'receipt', 'small', `data-id="${e(x.id)}" aria-label="Lịch sử nhập ${e(x.name)}"`),
      canManage
        ? action('supplier-edit', 'Sửa', 'edit', 'small', `data-id="${e(x.id)}" aria-label="Sửa ${e(x.name)}"`)
        : '',
      canManage && store.user?.isHq
        ? action('supplier-b2b-terms', 'Kết nối B2B', 'branch', 'small', `data-id="${e(x.id)}"`) : '',
      canManage
        ? action(
            'supplier-toggle-status',
            x.active ? 'Ngừng hợp tác' : 'Khôi phục',
            x.active ? 'lock' : 'unlock',
            x.active ? 'small danger' : 'small teal',
            `data-id="${e(x.id)}" data-next-status="${x.active ? 'NgungHopTac' : 'HoatDong'}" aria-label="${x.active ? 'Ngừng hợp tác' : 'Khôi phục'} ${e(x.name)}"`,
          )
        : '',
    ]
      .filter(Boolean)
      .join('');

    return `<tr>
      <td><code>${e(x.id)}</code></td>
      <td class="name">
        <div>${e(x.name)}</div>
        <div class="sub">${number(x.productCount)} SP · ${number(x.purchaseCount)} phiếu nhập · Hạn CN: ${number(x.paymentTermsDays ?? 30)} ngày</div>
      </td>
      <td>${e(x.categoryGroup || '—')}</td>
      <td>${e(x.phone || '—')}</td>
      <td>${e(x.areas || '—')}</td>
      <td>${x.active ? badge('Đang hợp tác', 'green') : badge('Ngừng hợp tác', 'gray')}</td>
      <td><div class="row gap8 wrap">${actionsHtml}</div></td>
    </tr>`;
  });

  return (
    heading(
      'KHUYẾN MÃI & ĐỐI TÁC / NHÀ CUNG CẤP',
      'Nhà cung cấp',
      'Quản lý hồ sơ đối tác cung ứng, vùng phân phối và trạng thái hợp tác (Soft-Delete).',
      canManage ? action('supplier-new', 'Thêm', 'plus', 'primary') : '',
    ) +
    stats(metrics) +
    `<section class="panel">
      <div class="panel-head">
        <h2>Danh sách nhà cung cấp (${number(list.length)})</h2>
        ${!canManage ? badge('Chế độ tra cứu (Chỉ đọc)', 'gray') : ''}
      </div>
      <div class="table-tools">
        ${filterInput('suppliers', 'Tìm mã NCC, tên đối tác, SĐT, nhóm hàng, khu vực…')}
        ${filterSelect('supplierStatus', [
          ['', 'Tất cả trạng thái'],
          ['HoatDong', 'Đang hợp tác'],
          ['NgungHopTac', 'Ngừng hợp tác'],
        ])}
      </div>
      ${
        apiState.loading.suppliers && !apiState.suppliersLoaded
          ? '<div class="panel-body"><div class="note">Đang tải danh sách nhà cung cấp…</div></div>'
          : table(
              ['Mã NCC', 'Tên đối tác', 'Nhóm hàng cung cấp', 'Điện thoại', 'Vùng cung ứng', 'Trạng thái', 'Thao tác'],
              rows,
            ) + p.foot
      }
    </section>`
  );
}

function supplierApiModal(recordId = '') {
  if (!store.hasPermission('SUPPLIER_MANAGE')) {
    notify('Bạn không có quyền quản lý nhà cung cấp (SUPPLIER_MANAGE).', true);
    return;
  }
  const v = (recordId && apiState.suppliers.find((s) => s.id === recordId)) || {
    name: '',
    phone: '',
    categoryGroup: '',
    areas: 'TP. HCM',
    paymentTermsDays: 30,
    status: 'HoatDong',
  };
  modalContext = { type: 'supplier-api', id: recordId };
  showModal(
    recordId ? `Sửa nhà cung cấp · ${e(v.id)}` : 'Thêm nhà cung cấp mới',
    `<form id="supplier-api-form">
      <div class="modal-content form-grid">
        ${field('Tên nhà cung cấp (*)', 'name', v.name, 'text', 'required minlength="2" maxlength="150"', true)}
        ${field('Số điện thoại (*)', 'phone', v.phone, 'tel', 'required minlength="8" maxlength="24"')}
        ${field('Nhóm hàng cung cấp (*)', 'categoryGroup', v.categoryGroup, 'text', 'required minlength="2" maxlength="120"')}
        ${field('Hạn công nợ (ngày)', 'paymentTermsDays', v.paymentTermsDays ?? 30, 'number', 'required min="0" max="365" step="1"')}
        ${field('Vùng cung ứng (*) (phân tách bằng dấu phẩy)', 'areas', v.areas, 'text', 'required minlength="2" maxlength="250"', true)}
        ${
          recordId
            ? selectField(
                'Trạng thái hợp tác',
                'status',
                [
                  ['HoatDong', 'Đang hợp tác'],
                  ['NgungHopTac', 'Ngừng hợp tác (Soft-Delete)'],
                ],
                v.status,
                '',
                true,
              )
            : ''
        }
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn primary" type="submit">${icon('check')}Lưu</button>
      </div>
    </form>`,
  );
}

async function supplierB2bTermsModal(supplierId) {
  const { item } = await api.getSupplierB2bTerms(supplierId);
  modalContext = { type: 'supplier-b2b-terms', id: supplierId };
  showModal(`Kết nối nhà cung cấp · ${e(supplierId)}`, `<form id="supplier-b2b-terms-form">
    <div class="modal-content form-grid">
      ${field('Mã đối tác', 'partnerId', item.partnerId || '', 'text', 'maxlength="128"')}
      ${field('URL Gateway', 'endpointUrl', item.endpointUrl || '', 'url', '', true)}
      ${field('Thời gian giao (ngày)', 'leadTimeDays', item.leadTimeDays, 'number', 'required min="0" max="365"')}
      ${field('Hạn dùng còn lại tối thiểu (%)', 'minShelfLifePct', item.minShelfLifePct, 'number', 'required min="0" max="100"')}
      ${field('Dung sai giá (%)', 'priceTolerancePct', item.priceTolerancePct, 'number', 'required min="0" max="100"')}
      ${field('Dung sai số lượng (%)', 'qtyTolerancePct', item.qtyTolerancePct, 'number', 'required min="0" max="100"')}
      ${selectField('Gửi PO qua Gateway', 'enabled', [['yes', 'Bật'], ['no', 'Tắt']], item.enabled ? 'yes' : 'no')}
      ${formError()}
    </div>
    <div class="modal-footer">${action('close-modal', 'Hủy')}<button type="submit" class="btn primary">Lưu kết nối</button></div>
  </form>`);
}

async function supplierApiHistory(supplierId) {
  if (!store.hasPermission('SUPPLIER_VIEW')) {
    notify('Bạn không có quyền xem lịch sử nhà cung cấp (SUPPLIER_VIEW).', true);
    return;
  }
  try {
    const res = await api.getSupplierHistory(supplierId);
    const sup = res.supplier;
    const purchases = res.purchases || [];
    showModal(
      `Lịch sử hợp tác · ${e(sup.name)}`,
      `<div class="modal-content stack">
        <div class="note">
          <strong>${e(sup.id)}</strong> · SĐT: ${e(sup.phone)} · Vùng: ${e(sup.areas)} ·
          Hạn công nợ: <strong>${number(sup.paymentTermsDays ?? 30)} ngày</strong> ·
          Đang cung cấp <strong>${number(sup.productCount)}</strong> mặt hàng.
        </div>
        ${table(
          ['Mã phiếu nhập', 'Ngày tạo', 'Giá trị', 'Người lập', 'Trạng thái'],
          purchases.map(
            (o) =>
              `<tr><td><code>${e(o.id)}</code></td><td>${date(o.created_at)}</td><td class="money">${money(o.total_amount)}</td><td>${e(o.created_by_name || '—')}</td><td>${status(o.status)}</td></tr>`,
          ),
        )}
      </div>
      <div class="modal-footer">${action('close-modal', 'Đóng')}</div>`,
      true,
    );
  } catch (err) {
    notify(err.message, true);
  }
}

function customersApiView() {
  if (!apiState.customersLoaded && !apiState.loading.customers) {
    loadCustomersData();
  }
  const entries = apiState.customers || [];
  const p = paginate(entries, 'customers');
  const activeCount = entries.filter((x) => x.active).length;
  const repeatCount = entries.filter((x) => Number(x.orderCount || 0) > 1).length;
  const totalNet = entries.reduce((s, x) => s + Number(x.netSpent || 0), 0);
  const canLoyalty = store.hasPermission('LOYALTY_VIEW');
  const sumPts = apiState.customersSummary || {
    totalOutstandingPoints: entries.reduce((s, x) => s + Number(x.loyaltyPoints || 0), 0),
    holdersCount: entries.filter((x) => Number(x.loyaltyPoints || 0) > 0).length,
    estimatedLiabilityVnd: entries.reduce(
      (s, x) => s + Number(x.estimatedPointValueVnd ?? x.loyaltyValueVnd ?? 0),
      0,
    ),
    pointValue: Number(store.data.settings.loyaltyPointValue ?? 1000),
  };

  return (
    heading(
      'KHUYẾN MÃI & ĐỐI TÁC / KHÁCH HÀNG',
      'Khách hàng',
      'Quản lý hồ sơ khách hàng thân thiết (SQLite), số dư điểm thưởng và lịch sử giao dịch.',
      action('customer-new', 'Thêm khách hàng', 'plus', 'primary'),
    ) +
    stats([
      ['Tổng khách hàng', number(entries.length), 'Đồng bộ từ CSDL SQLite', 'users'],
      ['Đang hoạt động', number(activeCount), 'Có thể gắn vào hóa đơn POS', 'check'],
      ['Khách quay lại', number(repeatCount), 'Đã phát sinh từ 2 hóa đơn trở lên', 'return'],
      ['Tổng chi tiêu ròng', money(totalNet), 'Đã trừ tiền hoàn trả xác nhận', 'receipt'],
    ]) +
    (canLoyalty
      ? `<div class="note mb12" id="loyalty-liability-banner">
          <strong>Công nợ điểm thưởng chưa quy đổi (TK 3387 · Doanh thu chưa thực hiện):</strong>
          Tổng <strong>${number(sumPts.totalOutstandingPoints || 0)} điểm</strong> đang lưu hành (${number(sumPts.holdersCount || 0)} khách có điểm) · Giá trị quy đổi ước tính: <strong class="money">${money(sumPts.estimatedLiabilityVnd || 0)}</strong> (${money(sumPts.pointValue || 1000)}/điểm).
        </div>`
      : '') +
    `<section class="panel">
      <div class="panel-head"><h2>Danh sách khách hàng (${number(entries.length)})</h2></div>
      <div class="table-tools">
        ${filterInput('customers', 'Tìm mã KH, họ tên, số điện thoại, email…')}
        ${filterSelect('customerStatus', [
          ['', 'Tất cả trạng thái'],
          ['HoatDong', 'Đang hoạt động'],
          ['TamNgung', 'Tạm ngừng'],
        ])}
      </div>
      ${
        apiState.loading.customers && !apiState.customersLoaded
          ? '<div class="panel-body"><div class="note">Đang tải danh sách khách hàng…</div></div>'
          : table(
              [
                'Mã KH',
                'Họ tên',
                'Điện thoại',
                'Email',
                'Điểm thưởng',
                'Số hóa đơn',
                'Tổng mua ròng',
                'Trạng thái',
                'Thao tác',
              ],
              p.items.map(
                (x) => `<tr>
                  <td><code>${e(x.id)}</code></td>
                  <td class="name">${e(x.name)}</td>
                  <td>${e(x.phone)}</td>
                  <td>${e(x.email || '—')}</td>
                  <td><strong>${number(x.loyaltyPoints || 0)} điểm</strong><div class="sub">${money(x.estimatedPointValueVnd ?? x.loyaltyValueVnd ?? Number(x.loyaltyPoints || 0) * Number(store.data.settings.loyaltyPointValue ?? 1000))}</div></td>
                  <td>${number(x.orderCount || 0)}</td>
                  <td class="money name">${money(x.netSpent || 0)}</td>
                  <td>${x.active ? badge('Hoạt động', 'green') : badge('Tạm ngừng', 'gray')}</td>
                  <td>
                    <div class="action-group">
                      ${action('customer-edit', 'Sửa', 'edit', 'xs', `data-id="${e(x.id)}"`)}
                      ${canLoyalty ? action('customer-points', 'Sổ điểm', 'tag', 'xs teal', `data-id="${e(x.id)}"`) : ''}
                      ${action('customer-history', 'Lịch sử', 'receipt', 'xs', `data-id="${e(x.id)}"`)}
                    </div>
                  </td>
                </tr>`,
              ),
            ) + p.foot
      }
    </section>`
  );
}

const POINT_TX_TYPE_LABELS = {
  SEED_INIT: ['Khởi tạo điểm (+)', 'green'],
  EARN: ['Tích điểm (+)', 'green'],
  REDEEM: ['Đổi điểm (−)', 'blue'],
  RETURN_RESTORE: ['Hoàn điểm trả hàng (+)', 'teal'],
  RETURN_CLAWBACK: ['Thu hồi điểm trả hàng (−)', 'red'],
  ADJUST: ['Điều chỉnh thủ công', 'yellow'],
};

async function customerPointsModal(customerId) {
  if (!store.hasPermission('LOYALTY_VIEW')) {
    notify('Bạn không có quyền xem sổ điểm thưởng (LOYALTY_VIEW).', true);
    return;
  }
  try {
    const res = await api.getCustomerPoints(customerId, { limit: 100 });
    const c = res.customer;
    const summary = res.summary || {};
    const items = res.items || [];
    const cfg = res.config || {};
    const canAdjust = store.hasPermission('LOYALTY_ADJUST');
    modalContext = { type: 'customer-points', id: c.id };

    showModal(
      `Sổ điểm thưởng · ${e(c.name)} (${e(c.phone)})`,
      `<div class="modal-content stack">
        <div class="detail-grid">
          <div><small>Mã khách hàng</small><strong><code>${e(c.id)}</code></strong></div>
          <div><small>Số dư điểm hiện tại</small><strong class="positive" style="font-size:17px">${number(c.loyaltyPoints || 0)} điểm</strong><div class="sub">${money(summary.estimatedValueVnd ?? c.estimatedPointValueVnd ?? c.loyaltyValueVnd ?? Number(c.loyaltyPoints || 0) * Number(cfg.pointValue || 1000))} (${money(cfg.pointValue || 1000)}/điểm)</div></div>
          <div><small>Đã tích / Hoàn lại</small><strong>+${number(summary.totalEarned || 0)} / +${number(summary.totalRestored || 0)}</strong></div>
          <div><small>Đã đổi / Thu hồi</small><strong>${number(summary.totalRedeemed || 0)} / ${number(summary.totalClawedBack || 0)}</strong></div>
        </div>
        ${
          canAdjust
            ? `<section class="panel">
                <div class="panel-head"><h3>Điều chỉnh điểm thủ công (Chỉ Quản lý · LOYALTY_ADJUST)</h3></div>
                <form id="customer-points-adjust-form">
                  <div class="panel-body form-grid">
                    ${field('Số điểm điều chỉnh (+ cộng / − trừ) (*)', 'deltaPoints', '', 'number', 'required min="-100000" max="100000" step="1" placeholder="VD: 20 hoặc -10"')}
                    ${field('Lý do điều chỉnh (*)', 'reason', '', 'text', 'required minlength="5" maxlength="300" placeholder="VD: Bù điểm khuyến mãi / Xử lý khiếu nại khách hàng"')}
                    <div class="full row gap8">
                      <button class="btn primary" type="submit">${icon('check')}Ghi nhận điều chỉnh điểm</button>
                    </div>
                    ${formError()}
                  </div>
                </form>
              </section>`
            : '<div class="note">Sổ cái điểm thưởng bất biến (append-only). Chỉ Quản lý cửa hàng được điều chỉnh thủ công.</div>'
        }
        ${table(
          ['Thời gian', 'Loại giao dịch', 'Biến động', 'Số dư sau', 'Chứng từ', 'Người thực hiện', 'Ghi chú'],
          items.map((tx) => {
            const [lbl, clr] = POINT_TX_TYPE_LABELS[tx.type] || [e(tx.type), 'gray'];
            const delta = Number(tx.deltaPoints) || 0;
            const refId = tx.returnId || tx.orderId || '—';
            return `<tr>
              <td>${date(tx.createdAt)}</td>
              <td>${badge(lbl, clr)}</td>
              <td class="${delta >= 0 ? 'positive' : 'negative'}"><strong>${delta >= 0 ? `+${number(delta)}` : number(delta)}</strong></td>
              <td><strong>${number(tx.balanceAfter || 0)}</strong></td>
              <td><code>${e(refId)}</code></td>
              <td>${e(tx.actorName || 'Hệ thống')}</td>
              <td class="wrap-cell">${e(tx.note || '')}</td>
            </tr>`;
          }),
        )}
      </div>
      <div class="modal-footer">${action('close-modal', 'Đóng')}</div>`,
      true,
    );
  } catch (err) {
    notify(err.message, true);
  }
}

function customerApiModal(recordId = '') {
  if (!store.hasPermission('CUSTOMER_MANAGE')) {
    notify('Bạn không có quyền quản lý khách hàng (CUSTOMER_MANAGE).', true);
    return;
  }
  const v = (recordId && (apiState.customers || []).find((x) => x.id === recordId)) || {
    name: '',
    phone: '',
    email: '',
    status: 'HoatDong',
  };
  modalContext = { type: 'customer-api', id: recordId };
  showModal(
    recordId ? `Sửa khách hàng · ${e(v.id)}` : 'Thêm khách hàng mới',
    `<form id="customer-api-form">
      <div class="modal-content form-grid">
        ${field('Họ và tên (*)', 'name', v.name, 'text', 'required minlength="2" maxlength="150"', true)}
        ${field('Số điện thoại (*)', 'phone', v.phone, 'tel', 'required minlength="8" maxlength="20"')}
        ${field('Email (không bắt buộc)', 'email', v.email || '', 'email', 'maxlength="150"')}
        ${
          recordId
            ? selectField(
                'Trạng thái',
                'status',
                [
                  ['HoatDong', 'Đang hoạt động'],
                  ['TamNgung', 'Tạm ngừng'],
                ],
                v.status,
                '',
                true,
              )
            : ''
        }
        ${formError()}
      </div>
      <div class="modal-footer">
        ${action('close-modal', 'Hủy')}
        <button class="btn primary" type="submit">${icon('check')}Lưu</button>
      </div>
    </form>`,
  );
}

function entitiesView(type) {
  if (type === 'suppliers') {
    return suppliersApiView();
  }
  if (type === 'customers') {
    return customersApiView();
  }
  return '';
}

async function customerHistory(customerId) {
  if (!store.hasPermission('CUSTOMER_MANAGE')) {
    notify('Bạn không có quyền xem lịch sử khách hàng.', true);
    return;
  }
  try {
    const res = await api.getCustomerHistory(customerId);
    const c = res.customer;
    const orders = res.orders || [];
    showModal(
      `Lịch sử mua hàng · ${e(c.name)}`,
      `<div class="modal-content">
        <div class="note mb16">
          <strong>${e(c.id)}</strong> · SĐT: ${e(c.phone)} · ${number(orders.length)} hóa đơn · Tổng mua ròng: <strong class="money">${money(c.netSpent)}</strong>
        </div>
        ${orderTable(orders)}
      </div>
      <div class="modal-footer">${action('close-modal', 'Đóng')}</div>`,
      true,
    );
  } catch (err) {
    notify(err.message, true);
  }
}

