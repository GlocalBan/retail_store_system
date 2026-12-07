'use strict';

const BRANCH_SELECTION_KEY = 'retailflow_branch_selection';
let activeBranchContext = null;

function readBranchSelection() {
  try {
    const selection = JSON.parse(sessionStorage.getItem(BRANCH_SELECTION_KEY) || '{}');
    return { branchId: String(selection.branchId || ''), registerId: String(selection.registerId || '') };
  } catch {
    return {};
  }
}

function clearBranchSelection() {
  activeBranchContext = null;
  try { sessionStorage.removeItem(BRANCH_SELECTION_KEY); } catch {}
}

function branchAdminModal(mode = 'branch') {
  modalContext = { type: 'branch-admin', mode };
  const choices = activeBranchContext.branches.map((branch) => [branch.id, `${branch.code} · ${branch.name}`]);
  const branchSelection = selectField('Chi nhánh', 'branchId', choices, activeBranchContext.branchId, 'required');
  const fields = mode === 'branch'
    ? field('Mã chi nhánh', 'code', '', 'text', 'required placeholder="CN02"') +
      field('Tên chi nhánh', 'name', '', 'text', 'required maxlength="100"') + field('Địa chỉ', 'address', '', 'text', 'maxlength="200"')
    : mode === 'register'
      ? branchSelection + field('Mã quầy', 'code', '', 'text', 'required placeholder="POS-02"') +
        field('Tên quầy', 'name', '', 'text', 'required maxlength="100"')
      : selectField('Nhân viên', 'userId', (apiState.staff || []).filter((user) => user.id !== store.user.id)
          .map((user) => [user.id, `${user.fullName} (${user.username})`]), '', 'required') + branchSelection +
        '<label><input type="checkbox" name="isHq"> Quyền chuyển chi nhánh cho vai trò quản lý</label>';
  showModal('Quản lý chi nhánh và quầy', `<form id="branch-admin-form"><div class="modal-content stack">
    <div class="row gap8">${[['branch', 'Tạo chi nhánh'], ['register', 'Thêm quầy'], ['staff', 'Phân công nhân viên']]
      .map(([key, label]) => action('branch-admin', label, '', key === mode ? 'primary' : '', `data-mode="${key}"`)).join('')}</div>
    ${fields}${formError()}</div><div class="modal-footer">${action('close-modal', 'Đóng')}
    <button type="submit" class="btn primary">Lưu</button></div></form>`);
}

function branchScopeControl() {
  const scope = activeBranchContext;
  if (!scope) return '';
  const label = `${scope.branchCode} · ${scope.registerCode}`;
  if (scope.canSwitch || (store.hasPermission('POS_SELL') && scope.registers.length > 1)) {
    return action('branch-select', label, 'warehouse', 'small', 'aria-label="Đổi chi nhánh hoặc quầy"');
  }
  return `<span class="badge gray" title="Chi nhánh và quầy hiện tại">${e(label)}</span>`;
}

function branchSelectionModal() {
  const scope = activeBranchContext;
  if (!scope) return;
  modalContext = { type: 'branch-select' };
  showModal('Chi nhánh và quầy thu ngân', `<form id="branch-select-form">
    <div class="modal-content stack">
      ${selectField('Chi nhánh', 'branchId', scope.branches.map((branch) => [branch.id, `${branch.code} · ${branch.name}`]), scope.branchId)}
      ${selectField('Quầy', 'registerId', scope.registers.map((register) => [register.id, register.code]), scope.registerId)}
      ${formError()}
    </div><div class="modal-footer">${action('close-modal', 'Hủy')}<button type="submit" class="btn primary">Sử dụng</button></div>
  </form>`);
  const form = $('#branch-select-form');
  const branches = form.elements.namedItem('branchId');
  const registers = form.elements.namedItem('registerId');
  branches.addEventListener('change', async () => {
    const branchId = branches.value;
    try {
      const { item } = await api.branchContext({ branchId });
      if (branches.value === branchId) {
        registers.replaceChildren(...item.registers.map((item) => new Option(item.code, item.id)));
      }
    } catch (error) {
      notify(error.message, true);
    }
  });
}

async function selectBranchScope(branchId, registerId) {
  const { item } = await api.branchContext({ branchId, registerId });
  if (item.branchId === activeBranchContext?.branchId && item.registerId === activeBranchContext?.registerId) {
    closeModal();
    return;
  }
  sessionStorage.setItem(BRANCH_SELECTION_KEY, JSON.stringify({ branchId: item.branchId, registerId: item.registerId }));
  window.location.reload();
}
