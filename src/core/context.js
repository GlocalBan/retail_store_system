/* Shared browser state, Lucide v1.76.0 vector icon bridge, and HTML helpers.
 * Lightweight BrowserSessionStore strictly gated by backend RBAC permissions (zero legacy seed/localStorage). */
'use strict';
const { METHODS, ROLES, ROLE_SHORT, ACCESS, PAGE_PERMISSIONS, clone } = Retail;
const DEFAULT_STORE_SETTINGS = {
  name: 'RetailFlow',
  address: '',
  phone: '',
  taxRate: 8,
  bank: '',
  bankAccount: '',
  bankOwner: '',
  receiptNote: '',
  demoMode: false,
  defaultMinStock: 15,
  returnWindowDays: 7,
  maxCashierLineDiscountPct: 10,
  loyaltyEnabled: true,
  loyaltyEarnAmountPerPoint: 20000,
  loyaltyPointValue: 1000,
  loyaltyMinRedeemPoints: 10,
  loyaltyMaxRedeemPct: 50,
};
class BrowserSessionStore {
  constructor() {
    this.authUser = null;
    this.loadError = '';
    this.data = { settings: { ...DEFAULT_STORE_SETTINGS } };
  }
  get user() {
    return this.authUser;
  }
  setAuthenticatedUser(user) {
    this.authUser = user || null;
  }
  hasPermission(permissionCode) {
    const u = this.authUser;
    return Boolean(u && Array.isArray(u.permissions) && u.permissions.includes(permissionCode));
  }
  can(page) {
    const u = this.authUser;
    if (!u || !Array.isArray(u.permissions)) return false;
    const rolePages = ACCESS[u.role] || [];
    const requiredPerm = PAGE_PERMISSIONS[page];
    return Boolean(requiredPerm && u.permissions.includes(requiredPerm) && rolePages.includes(page));
  }
  requirePermission(permissionCode) {
    if (!this.hasPermission(permissionCode)) {
      throw new Error('Bạn không có quyền thực hiện thao tác này.');
    }
  }
}
const store = new BrowserSessionStore();
// Clean up any stale legacy prototype key left in browser localStorage
try {
  if (typeof localStorage !== 'undefined') localStorage.removeItem('retailflow-store');
} catch {
  // ignore storage errors
}

const SIDEBAR_PREF_KEY = 'retailflow-sidebar-collapsed';
let sidebarCollapsed = false;
try {
  sidebarCollapsed = typeof localStorage !== 'undefined' && localStorage.getItem(SIDEBAR_PREF_KEY) === '1';
} catch {
  sidebarCollapsed = false;
}
function setSidebarCollapsed(next) {
  sidebarCollapsed = Boolean(next);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SIDEBAR_PREF_KEY, sidebarCollapsed ? '1' : '0');
    }
  } catch {
    // ignore
  }
  document.body.classList.toggle('sidebar-collapsed', sidebarCollapsed);
}

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escapeHTML = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const e = escapeHTML;
const money = (value) => new Intl.NumberFormat('vi-VN').format(value || 0) + ' ₫';
const number = (value) => new Intl.NumberFormat('vi-VN').format(value || 0);
const date = (value) =>
  new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(new Date(value));
const dateOnly = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(d);
};
const dayKey = (value) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(value));
const match = (value, query) =>
  String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .toLowerCase()
    .includes(
      String(query)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .toLowerCase(),
    );

const LUCIDE_ICON_MAP = {
  layers: 'layers',
  grid: 'layout-grid',
  cart: 'shopping-cart',
  box: 'package',
  receipt: 'receipt',
  warehouse: 'warehouse',
  truck: 'truck',
  users: 'users',
  user: 'user-cog',
  return: 'rotate-ccw',
  chart: 'bar-chart-3',
  branch: 'building-2',
  settings: 'sliders-horizontal',
  search: 'search',
  plus: 'plus',
  close: 'x',
  arrow: 'arrow-right',
  logout: 'log-out',
  bell: 'bell',
  download: 'download',
  upload: 'upload',
  edit: 'pencil',
  eye: 'eye',
  check: 'check',
  cash: 'banknote',
  card: 'credit-card',
  transfer: 'arrow-left-right',
  print: 'printer',
  save: 'save',
  clock: 'clock',
  shield: 'shield-check',
  menu: 'menu',
  trash: 'trash-2',
  scan: 'scan-barcode',
  info: 'info',
  key: 'key-round',
  lock: 'lock',
  unlock: 'lock-open',
  tag: 'tag',
  'collapse-left': 'panel-left-close',
  'collapse-right': 'panel-left-open',
};

const icon = (name) => (typeof rfIcon === 'function' ? rfIcon(name) : `<i data-lucide="${LUCIDE_ICON_MAP[name] || 'package'}" class="icon" aria-hidden="true"></i>`);

function hydrateIcons() {
  if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons({
      attrs: {
        class: 'icon',
        'stroke-width': '1.75',
      },
    });
  }
}

const logo = () =>
  `<div class="logo"><div class="logo-mark">${typeof rfLogomark === 'function' ? rfLogomark(34) : icon('layers')}</div><div class="logo-text"><strong>RetailFlow</strong><small>RETAIL OPERATIONS</small></div></div>`;
const action = (name, label, ico = '', kind = '', attrs = '') =>
  `<button type="button" class="btn ${kind}" data-action="${name}" ${attrs}>${ico ? icon(ico) : ''}${label}</button>`;
const ib = (name, ico, label, attrs = '') =>
  `<button type="button" class="icon-btn" data-action="${name}" title="${e(label)}" aria-label="${e(label)}" ${attrs}>${icon(ico)}</button>`;
const empty = (
  label = 'Chưa có dữ liệu',
  desc = 'Các thông tin mới sẽ xuất hiện tại đây.',
  ico = 'box',
) => `<div class="empty">${typeof rfEmptyIllustration === 'function' ? rfEmptyIllustration(ico) : icon(ico)}<strong>${label}</strong><div class="sub">${desc}</div></div>`;
const badge = (label, color = 'green') =>
  `<span class="badge ${color}"><i class="dot"></i>${label}</span>`;
const productImage = (p, cls = 'product-thumb-img', attrs = '') => {
  const fullSrc = p && p.imageUrl ? String(p.imageUrl) : 'assets/images/products/default.jpg';
  const useThumb =
    cls !== 'product-modal-img' &&
    fullSrc.startsWith('assets/images/products/') &&
    !fullSrc.includes('/thumbs/') &&
    !fullSrc.endsWith('/default.jpg');
  const src = useThumb
    ? (p && p.thumbUrl) || fullSrc.replace(/^assets\/images\/products\//, 'assets/images/products/thumbs/')
    : fullSrc;
  return `<img class="${cls}" src="${e(src)}" data-fallback-src="${e(fullSrc)}" alt="${e((p && p.name) || 'Sản phẩm')}" loading="lazy" decoding="async" ${attrs} />`;
};
if (typeof document !== 'undefined' && !window.__rfImgFallbackBound) {
  window.__rfImgFallbackBound = true;
  document.addEventListener(
    'error',
    (ev) => {
      const img = ev.target;
      if (img && img.tagName === 'IMG' && img.dataset.fallbackSrc && img.dataset.fallbackApplied !== '1') {
        img.dataset.fallbackApplied = '1';
        img.src = img.dataset.fallbackSrc;
      }
    },
    true,
  );
}
const getExpiryInfo = (expiryDate, nearDays = 14) => {
  if (!expiryDate) return { status: 'valid', label: 'Còn hạn', color: 'green' };
  const expYmd = String(expiryDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expYmd)) return { status: 'valid', label: 'Còn hạn', color: 'green' };
  const todayYmd = dayKey(new Date());
  const [y1, m1, d1] = todayYmd.split('-').map(Number);
  const [y2, m2, d2] = expYmd.split('-').map(Number);
  const diffDays = Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
  if (diffDays <= 0) return { status: 'expired', label: 'Hết hạn', color: 'red' };
  if (diffDays <= nearDays) return { status: 'near_expiry', label: `Cận date - còn ${diffDays} ngày`, color: 'yellow' };
  return { status: 'valid', label: 'Còn hạn', color: 'green' };
};
const expiryBadge = (expiryDate, compact = false) => {
  const info = getExpiryInfo(expiryDate);
  if (compact) {
    if (info.status === 'valid') return '';
    return `<span class="badge ${info.color} expiry-tag">${e(info.label)}</span>`;
  }
  return `<span class="badge ${info.color}"><i class="dot"></i>${e(info.label)}</span>`;
};
const statusLabels = {
  completed: ['Đã thanh toán', 'green'],
  refunded: ['Đã hoàn trả', 'red'],
  cancelled: ['Đã hủy', 'gray'],
  pending: ['Chờ xác nhận', 'yellow'],
  sent_to_supplier: ['Đã gửi NCC', 'blue'],
  supplier_responded: ['NCC đã phản hồi', 'yellow'],
  store_approved: ['Cửa hàng đã duyệt', 'teal'],
  approved: ['Đã hoàn tiền', 'green'],
  rejected: ['Đã từ chối', 'red'],
  draft: ['Bản nháp', 'gray'],
  received: ['Đã nhập kho', 'green'],
  active: ['Đang hoạt động', 'green'],
  Draft: ['Phiếu nháp', 'yellow'],
  GuiNCC: ['Đã gửi NCC', 'blue'],
  NCCPhanHoi: ['NCC phản hồi', 'yellow'],
  ThuongLuong: ['Đang thương lượng', 'yellow'],
  DaThongNhat: ['Đã thống nhất', 'teal'],
  DangNhanHang: ['Đang nhận hàng (GRN)', 'blue'],
  Confirmed: ['Đã nhập kho', 'green'],
  Cancelled: ['Đã hủy', 'red'],
  DangDem: ['Đang đếm mù', 'blue'],
  ChoDemLai: ['Cần đếm lại (Vòng 2)', 'yellow'],
  ChoDuyet: ['Chờ duyệt', 'yellow'],
  DaDuyet: ['Đã duyệt', 'green'],
  DaHuy: ['Đã hủy', 'red'],
  ConHan: ['Còn hạn', 'green'],
  CanDate: ['Cận date', 'yellow'],
  HetHan: ['Hết hạn', 'red'],
  DaHet: ['Đã xuất hết', 'gray'],
  ChuaThanhToan: ['Chưa thanh toán', 'red'],
  ThanhToanMotPhan: ['Thanh toán một phần', 'yellow'],
  DaThanhToanNCC: ['Đã thanh toán NCC', 'green'],
  SapDienRa: ['Sắp diễn ra', 'blue'],
  DangDienRa: ['Đang diễn ra', 'green'],
  TamDung: ['Tạm dừng', 'yellow'],
  KetThuc: ['Đã kết thúc', 'gray'],
  DaThanhToan: ['Đã thanh toán', 'green'],
  TraMotPhan: ['Có hàng hoàn trả', 'yellow'],
  DaHoanTra: ['Đã hoàn trả', 'red'],
  DaXacNhan: ['Đã xác nhận', 'green'],
  TuChoi: ['Đã từ chối', 'red'],
};
const status = (value) => badge(...(statusLabels[value] || [e(value), 'gray']));
const stats = (values) =>
  `<div class="stats">${values.map(([label, value, desc, ico, extra]) => {
    const tone = typeof extra === 'object' && extra?.tone ? extra.tone : '';
    const spark = typeof extra === 'object' && extra?.spark ? extra.spark : '';
    return `<div class="panel stat ${tone ? 'stat-' + tone : ''}"><div class="stat-head"><span class="stat-label">${label}</span><div class="stat-icon ${tone ? 'tone-' + tone : ''}">${icon(ico || 'receipt')}</div></div><div class="stat-main"><div class="money"><h2 class="stat-value">${value}</h2></div>${spark}</div><p class="sub stat-foot">${desc}</p></div>`;
  }).join('')}</div>`;
const table = (headers, rows, cls = '') =>
  `<div class="table-wrap ${cls}"><table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>${rows.length ? '' : empty('Không có kết quả', 'Thử đổi bộ lọc hoặc thêm dữ liệu mới.', 'search')}</div>`;
const field = (label, name, value = '', type = 'text', attrs = '', full = false) =>
  `<label class="field ${full ? 'full' : ''}"><span>${label}</span><input name="${name}" type="${type}" value="${e(value)}" ${attrs}></label>`;
const selectField = (label, name, options, value = '', attrs = '', full = false) =>
  `<label class="field ${full ? 'full' : ''}"><span>${label}</span><select name="${name}" ${attrs}>${options.map(([v, t]) => `<option value="${e(v)}" ${v === value ? 'selected' : ''}>${e(t)}</option>`).join('')}</select></label>`;
const textField = (label, name, value = '', full = true) =>
  `<label class="field ${full ? 'full' : ''}"><span>${label}</span><textarea name="${name}">${e(value)}</textarea></label>`;
const formError = () => '<div class="error-text full" id="form-error" role="alert"></div>';
const foot = (submit = 'Lưu thông tin', cls = 'primary') =>
  `<div class="modal-footer">${action('close-modal', 'Đóng')}<button class="btn ${cls}" type="submit">${icon('check')}${submit}</button></div>`;
const pages = [
  ['dashboard', 'Tổng quan', 'grid', 'Bán hàng & Ca'],
  ['pos', 'Bán hàng POS', 'cart', 'Bán hàng & Ca'],
  ['orders', 'Hóa đơn', 'receipt', 'Bán hàng & Ca'],
  ['returns', 'Đổi trả & Hoàn tiền', 'return', 'Bán hàng & Ca'],
  ['products', 'Sản phẩm & Bảng giá', 'box', 'Kho & Tồn kho'],
  ['inventory', 'Kho & Kiểm kê', 'warehouse', 'Kho & Tồn kho'],
  ['purchases', 'Nhập hàng & B2B', 'truck', 'Mua hàng & B2B'],
  ['suppliers', 'Nhà cung cấp', 'branch', 'Mua hàng & B2B'],
  ['supplier-portal', 'Cổng Nhà cung cấp', 'link', 'Mua hàng & B2B'],
  ['promotions', 'Khuyến mãi & Voucher', 'tag', 'Tài chính & Quản trị'],
  ['customers', 'Khách hàng', 'users', 'Tài chính & Quản trị'],
  ['reports', 'Báo cáo & Thống kê', 'chart', 'Tài chính & Quản trị'],
  ['staff', 'Nhân viên & Phân quyền', 'user', 'Tài chính & Quản trị'],
  ['settings', 'Tham số & Cấu hình', 'settings', 'Tài chính & Quản trị'],
  ['audit-logs', 'Nhật ký kiểm toán', 'shield', 'Tài chính & Quản trị'],
];
function getDefaultPageForUser(user) {
  if (!user) return 'pos';
  const rolePages = ACCESS[user.role] || [];
  const allowed = rolePages.find((p) => store.can(p));
  if (allowed) return allowed;
  if (store.can('staff')) return 'staff';
  return 'forbidden';
}
let page = 'dashboard',
  forbiddenAttempt = '',
  filters = {},
  pagination = {},
  modalContext = {},
  chartDays = 7,
  activeCategory = 'Tất cả',
  productsTab = 'products',
  inventoryTab = 'stock',
  promotionsTab = 'promotions',
  purchasesTab = 'pos',
  b2bConsoleSubTab = 'overview';
let purchaseLines = [];
let auditLines = [];
let posCart = {
  items: [],
  customerId: '',
  discountMode: 'NONE',
  promotionCode: '',
  appliedPromotion: null,
  promoError: '',
  voucherCode: '',
  appliedVoucher: null,
  voucherError: '',
  redeemPoints: 0,
  note: '',
};
let posHeldOrders = [];
