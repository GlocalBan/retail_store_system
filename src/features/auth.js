function loginScreen(initialError = '') {
  if (typeof destroyAllCharts === 'function') destroyAllCharts();
  document.body.classList.remove('sidebar-collapsed', 'menu-open');
  const errMsg = initialError || store.loadError || '';
  const demoRoles = [
    {
      username: 'admin',
      label: 'Quản trị viên',
      badge: 'Admin',
      ico: 'shield',
      accent: 'indigo',
      scope: 'Toàn quyền hệ thống, nhân sự, Tham số hệ thống, Audit Log & sao lưu',
    },
    {
      username: 'quanly',
      label: 'Quản lý cửa hàng',
      badge: 'Quản lý',
      ico: 'chart',
      accent: 'teal',
      scope: 'Hàng hóa, khuyến mãi, duyệt nhập/kiểm kê/trả hàng & báo cáo P&L',
    },
    {
      username: 'thungan',
      label: 'Thu ngân POS',
      badge: 'Thu ngân',
      ico: 'cart',
      accent: 'sky',
      scope: 'Bán hàng tại quầy, VietQR/tiền mặt, lập phiếu đổi trả trong hạn',
    },
    {
      username: 'kho',
      label: 'Nhân viên Kho',
      badge: 'Kho',
      ico: 'warehouse',
      accent: 'amber',
      scope: 'Tạo PO/GRN, đếm kiểm kê mù, cận date/hủy hàng & Thẻ kho',
    },
    {
      username: 'ncc01',
      label: 'Nhà cung cấp (NCC003)',
      badge: 'NCC',
      ico: 'truck',
      accent: 'teal',
      scope: 'Cổng NCC: xem đơn đặt hàng gửi tới mình, chấp nhận / báo giá ngược',
    },
  ];

  const demoMode = store?.data?.settings?.demoMode !== false;

  $('#root').innerHTML = `<main class="login">
    <section class="login-story">
      <div class="login-story-inner">
        ${logo()}
        <div class="login-kicker">RETAIL OPERATIONS PLATFORM · OOD 3-TIER</div>
        <h1>Quản trị bán lẻ chuẩn mực.<br><span>Chính xác đến từng giao dịch.</span></h1>
        <p class="login-lead">Kiến trúc 3 tầng tách biệt (Presentation · BLL · DAL), bảo mật RBAC 3 lớp (5 vai trò), xuất kho FEFO theo lô/HSD, giao dịch SQLite nguyên tử và chuẩn hạch toán tách VAT.</p>
        <div class="login-metrics">
          <div class="login-metric-card">
            <div class="login-metric-ico">${icon('shield')}</div>
            <div><b>RBAC 5 vai trò</b><small>Admin · QL · TN · Kho · NCC</small></div>
          </div>
          <div class="login-metric-card">
            <div class="login-metric-ico">${icon('box')}</div>
            <div><b>438 SKU thật</b><small>Ảnh 1:1 + FEFO lô &amp; HSD</small></div>
          </div>
          <div class="login-metric-card">
            <div class="login-metric-ico">${icon('receipt')}</div>
            <div><b>Transaction ACID</b><small>Chặn xuất âm &amp; khóa bất biến</small></div>
          </div>
        </div>
      </div>
      <div class="login-story-foot">RETAILFLOW · KIẾN TRÚC 3 TẦNG · BẢO MẬT RBAC · VẬN HÀNH 100% OFFLINE</div>
    </section>
    <section class="login-form-wrap">
      <div class="login-form">
        <div class="login-form-mobile-logo">${logo()}</div>
        <h2>Đăng nhập hệ thống</h2>
        <p class="login-sub">Xác thực tài khoản qua máy chủ để truy cập đúng phạm vi vai trò được phân quyền.</p>
        <form id="login-form">
          ${field('Tên đăng nhập (*)', 'username', demoMode ? 'admin' : '', 'text', 'required autocomplete="username" placeholder="Nhập tên đăng nhập"')}
          ${field('Mật khẩu (*)', 'password', demoMode ? '123456' : '', 'password', 'required autocomplete="current-password" placeholder="Nhập mật khẩu"')}
          <div id="login-error" class="error-text" role="alert">${e(errMsg)}</div>
          <button type="submit" class="btn primary wide login-submit">Đăng nhập ${icon('arrow')}</button>
        </form>
        ${
          demoMode
            ? `<div class="login-hint">
          <div class="login-hint-head">
            <strong>Tài khoản trải nghiệm (5 vai trò)</strong>
            <span class="badge gray">Mật khẩu chung: <code>123456</code></span>
          </div>
          <div class="role-cards">
            ${demoRoles
              .map(
                (r, idx) => `<button type="button" class="role-card role-${r.accent}${idx === 0 ? ' active' : ''}" data-action="fill-login" data-username="${r.username}" aria-pressed="${idx === 0 ? 'true' : 'false'}">
                  <div class="role-card-icon">${icon(r.ico)}</div>
                  <div class="role-card-body">
                    <div class="role-card-top">
                      <strong>${r.label}</strong>
                      <code>${r.username}</code>
                    </div>
                    <small>${r.scope}</small>
                  </div>
                </button>`,
              )
              .join('')}
          </div>
        </div>`
            : ''
        }
        <div class="login-footer">© 2026 RetailFlow · Hệ thống Quản lý Cửa hàng Bán lẻ</div>
      </div>
    </section>
  </main>`;
  const roleCardsEl = $('.role-cards');
  if (roleCardsEl) {
    roleCardsEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.role-card[data-action="fill-login"]');
      if (!btn) return;
      roleCardsEl.querySelectorAll('.role-card').forEach((card) => {
        const isCurrent = card === btn;
        card.classList.toggle('active', isCurrent);
        card.setAttribute('aria-pressed', isCurrent ? 'true' : 'false');
      });
    });
  }
  if (typeof hydrateIcons === 'function') hydrateIcons();
}

function changePasswordModal(forced = false) {
  if (!store.user) return;
  modalContext = { type: 'change-password', forced: Boolean(forced) };
  const notice = forced
    ? `<div class="note yellow full"><strong>Yêu cầu bảo mật bắt buộc:</strong> Tài khoản của bạn cần đổi mật khẩu mới trước khi tiếp tục sử dụng các chức năng khác.</div>`
    : '';
  const fields =
    notice +
    field('Mật khẩu hiện tại (*)', 'currentPassword', '', 'password', 'required autocomplete="current-password"', true) +
    field('Mật khẩu mới (tối thiểu 6 ký tự) (*)', 'newPassword', '', 'password', 'required minlength="6" maxlength="100" autocomplete="new-password"', true) +
    field('Xác nhận mật khẩu mới (*)', 'confirmPassword', '', 'password', 'required minlength="6" maxlength="100" autocomplete="new-password"', true) +
    formError();
  const cancelBtn = forced ? action('logout', 'Đăng xuất', 'logout') : action('close-modal', 'Hủy');
  showModal(
    forced ? `Bắt buộc đổi mật khẩu · ${e(store.user.username)}` : `Đổi mật khẩu · ${e(store.user.username)}`,
    `<form id="change-password-form"><div class="modal-content form-grid">${fields}</div><div class="modal-footer">${cancelBtn}<button class="btn primary" type="submit">${icon('check')}Lưu mật khẩu mới</button></div></form>`,
  );
}

function profileModal() {
  if (!store.user) return;
  const u = store.user;
  modalContext = { type: 'profile' };
  const fields =
    `<div class="note full"><strong>Tài khoản:</strong> <code>${e(u.username)}</code> &nbsp;·&nbsp; <strong>Vai trò:</strong> ${badge(e(ROLE_SHORT[u.role] || u.role), 'blue')} <span class="sub">${e(ROLES[u.role] || u.role)}</span></div>` +
    field('Họ và tên (*)', 'fullName', u.fullName || u.name || '', 'text', 'required minlength="2" maxlength="150"', true) +
    field('Số điện thoại', 'phone', u.phone || '', 'tel', 'maxlength="18" placeholder="VD: 0901234567"') +
    field('Email', 'email', u.email || '', 'email', 'maxlength="150" placeholder="ten@retailflow.vn"') +
    formError();
  showModal(
    `Hồ sơ cá nhân · ${e(u.username)}`,
    `<form id="profile-form"><div class="modal-content form-grid">${fields}</div><div class="modal-footer">${action('close-modal', 'Đóng')}<button class="btn primary" type="submit">${icon('check')}Cập nhật hồ sơ</button></div></form>`,
  );
}
