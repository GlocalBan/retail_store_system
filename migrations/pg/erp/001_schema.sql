CREATE TABLE roles (
  code TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  short_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE permissions (
  code TEXT PRIMARY KEY,
  module TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE tham_so (
  ma_tham_so TEXT PRIMARY KEY,
  ten_tham_so TEXT NOT NULL,
  kieu_du_lieu TEXT NOT NULL CHECK (kieu_du_lieu IN ('STRING', 'NUMBER', 'BOOLEAN')),
  gia_tri TEXT NOT NULL,
  nhom_tham_so TEXT NOT NULL DEFAULT 'CHUNG',
  mo_ta TEXT NOT NULL DEFAULT '',
  tinh_trang TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (tinh_trang IN ('ACTIVE', 'INACTIVE')),
  updated_at TIMESTAMPTZ NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'Hệ thống'
);

CREATE TABLE categories (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'HoatDong' CHECK (status IN ('HoatDong', 'NgungSuDung')),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE units (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'HoatDong' CHECK (status IN ('HoatDong', 'NgungSuDung')),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE branches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  area TEXT NOT NULL DEFAULT 'TP. HCM',
  status TEXT NOT NULL DEFAULT 'HoatDong' CHECK (status IN ('HoatDong', 'DeXuat', 'NgungHoatDong')),
  created_at TIMESTAMPTZ NOT NULL,
  code TEXT
);

CREATE TABLE suppliers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  category_group TEXT NOT NULL DEFAULT '',
  areas TEXT NOT NULL DEFAULT '',
  payment_terms_days BIGINT NOT NULL DEFAULT 30 CHECK (payment_terms_days >= 0 AND payment_terms_days <= 365),
  status TEXT NOT NULL DEFAULT 'HoatDong' CHECK (status IN ('HoatDong', 'NgungHopTac')),
  created_at TIMESTAMPTZ NOT NULL,
  lead_time_days BIGINT NOT NULL DEFAULT 3 CHECK (lead_time_days BETWEEN 0 AND 365),
  min_shelf_life_pct BIGINT NOT NULL DEFAULT 70 CHECK (min_shelf_life_pct BETWEEN 0 AND 100),
  b2b_endpoint_url TEXT,
  b2b_partner_code TEXT,
  b2b_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  b2b_price_tolerance_pct BIGINT NOT NULL DEFAULT 0 CHECK (b2b_price_tolerance_pct BETWEEN 0 AND 100),
  b2b_qty_tolerance_pct BIGINT NOT NULL DEFAULT 0 CHECK (b2b_qty_tolerance_pct BETWEEN 0 AND 100));

CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'HoatDong' CHECK (status IN ('HoatDong', 'TamNgung')),
  loyalty_points BIGINT NOT NULL DEFAULT 0 CHECK (loyalty_points >= 0),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE promotions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('PERCENT', 'FIXED')),
  discount_value BIGINT NOT NULL CHECK (discount_value >= 0),
  min_order_amount BIGINT NOT NULL DEFAULT 0 CHECK (min_order_amount >= 0),
  max_discount BIGINT NOT NULL DEFAULT 0 CHECK (max_discount >= 0),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  usage_limit BIGINT NOT NULL DEFAULT 1000 CHECK (usage_limit >= 1),
  used_count BIGINT NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  scope TEXT NOT NULL DEFAULT 'INVOICE' CHECK (scope IN ('INVOICE', 'CATEGORY', 'PRODUCT', 'NEAR_EXPIRY')),
  category_code TEXT NOT NULL DEFAULT '',
  near_expiry_days BIGINT NOT NULL DEFAULT 14,
  status TEXT NOT NULL DEFAULT 'DangDienRa' CHECK (status IN ('SapDienRa', 'DangDienRa', 'TamDung', 'KetThuc', 'DaHuy')),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE vouchers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('PERCENT', 'FIXED')),
  discount_value BIGINT NOT NULL CHECK (discount_value >= 0),
  min_order_amount BIGINT NOT NULL DEFAULT 0 CHECK (min_order_amount >= 0),
  max_discount BIGINT NOT NULL DEFAULT 0 CHECK (max_discount >= 0),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  usage_limit BIGINT NOT NULL DEFAULT 100 CHECK (usage_limit >= 1),
  used_count BIGINT NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  max_uses_per_customer BIGINT NOT NULL DEFAULT 1 CHECK (max_uses_per_customer >= 1),
  status TEXT NOT NULL DEFAULT 'DangDienRa' CHECK (status IN ('SapDienRa', 'DangDienRa', 'TamDung', 'KetThuc', 'DaHuy')),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE b2b_outbox_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL,
  partner_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  raw_body TEXT NOT NULL CHECK (raw_body IS JSON),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','RETRYING','DELIVERED','DEAD_LETTER')),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  next_attempt_at TIMESTAMPTZ NOT NULL,
  lease_until TIMESTAMPTZ NOT NULL DEFAULT to_timestamp(0),
  lease_token TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  UNIQUE (partner_id, idempotency_key)
);

CREATE TABLE b2b_inbox_events (
  partner_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  body_digest TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (partner_id, idempotency_key),
  UNIQUE (partner_id, event_id)
);

CREATE TABLE runtime_readiness (
  id BIGINT PRIMARY KEY CHECK (id = 1),
  probed_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE role_permissions (
  role_code TEXT NOT NULL,
  permission_code TEXT NOT NULL,
  PRIMARY KEY (role_code, permission_code),
  FOREIGN KEY (role_code) REFERENCES roles(code) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY (permission_code) REFERENCES permissions(code) ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  role_code TEXT NOT NULL,
  supplier_id TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'LOCKED')),
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  token_version BIGINT NOT NULL DEFAULT 1,
  supervisor_pin_hash TEXT,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  is_hq BOOLEAN NOT NULL DEFAULT FALSE,
  FOREIGN KEY (role_code) REFERENCES roles(code) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
);

CREATE TABLE branch_suppliers (
  branch_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  PRIMARY KEY (branch_id, supplier_id),
  FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT,
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT
);

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  barcode TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  pack_size TEXT NOT NULL DEFAULT '',
  category_code TEXT NOT NULL,
  unit_code TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  sale_price BIGINT NOT NULL CHECK (sale_price >= 0),
  cost_price NUMERIC(18,4) NOT NULL CHECK (cost_price >= 0),
  stock_qty BIGINT NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  min_stock BIGINT NOT NULL DEFAULT 15 CHECK (min_stock >= 0),
  image_url TEXT NOT NULL DEFAULT 'assets/images/products/default.jpg',
  thumb_url TEXT NOT NULL DEFAULT '',
  has_expiry BOOLEAN NOT NULL DEFAULT TRUE,
  expiry_warn_days BIGINT NOT NULL DEFAULT 14 CHECK (expiry_warn_days >= 0),
  non_returnable BOOLEAN NOT NULL DEFAULT FALSE,
  case_unit_name TEXT NOT NULL DEFAULT 'Thùng',
  units_per_case BIGINT NOT NULL DEFAULT 12 CHECK (units_per_case >= 1),
  damaged_stock_qty BIGINT NOT NULL DEFAULT 0 CHECK (damaged_stock_qty >= 0),
  status TEXT NOT NULL DEFAULT 'DangKinhDoanh' CHECK (status IN ('DangKinhDoanh', 'NgungKinhDoanh')),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  tax_rate TEXT CHECK (tax_rate IN ('0','5','8','10','KCT')),
  FOREIGN KEY (category_code) REFERENCES categories(code) ON DELETE RESTRICT,
  FOREIGN KEY (unit_code) REFERENCES units(code) ON DELETE RESTRICT,
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT
);

CREATE TABLE registers (
  id TEXT PRIMARY KEY,
  branch_id TEXT NOT NULL REFERENCES branches(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (branch_id, code)
);

CREATE TABLE revoked_tokens (
  jti TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  actor_username TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  before_json TEXT,
  after_json TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE batch_writeoffs (
  id TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  approved_by TEXT,
  reason TEXT NOT NULL,
  total_qty BIGINT NOT NULL DEFAULT 0 CHECK (total_qty >= 0),
  total_value BIGINT NOT NULL DEFAULT 0 CHECK (total_value >= 0),
  status TEXT NOT NULL DEFAULT 'ChoDuyet' CHECK (status IN ('ChoDuyet', 'DaDuyet', 'DaHuy')),
  created_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE promotion_products (
  promotion_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  PRIMARY KEY (promotion_id, product_id),
  FOREIGN KEY (promotion_id) REFERENCES promotions(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
);

CREATE TABLE cashier_shifts (
  id TEXT PRIMARY KEY,
  cashier_id TEXT NOT NULL,
  opened_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  opening_cash BIGINT NOT NULL DEFAULT 0 CHECK (opening_cash >= 0),
  expected_cash BIGINT NOT NULL DEFAULT 0,
  actual_cash BIGINT,
  variance BIGINT,
  cash_sales BIGINT NOT NULL DEFAULT 0,
  cash_refunds BIGINT NOT NULL DEFAULT 0,
  non_cash_sales BIGINT NOT NULL DEFAULT 0,
  order_count BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'DangMo' CHECK (status IN ('DangMo', 'DaDong')),
  note TEXT NOT NULL DEFAULT '',
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  register_id TEXT NOT NULL DEFAULT 'POS-01',
  FOREIGN KEY (cashier_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE purchases (
  id TEXT PRIMARY KEY,
  supplier_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  approved_by TEXT,
  total_amount BIGINT NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  expected_delivery_date DATE,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'GuiNCC', 'NCCPhanHoi', 'ThuongLuong', 'DaThongNhat', 'DangNhanHang', 'Confirmed', 'Cancelled')),
  created_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE stock_movements (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  stock_before BIGINT NOT NULL,
  delta BIGINT NOT NULL,
  stock_after BIGINT NOT NULL CHECK (stock_after >= 0),
  doc_type TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  batch_code TEXT NOT NULL DEFAULT '',
  actor_id TEXT,
  actor_name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE stock_audits (
  id TEXT PRIMARY KEY,
  created_by TEXT NOT NULL,
  assigned_to TEXT,
  recount_by TEXT,
  approved_by TEXT,
  scope_type TEXT NOT NULL DEFAULT 'TOAN_KHO',
  scope_value TEXT NOT NULL DEFAULT '',
  snapshot_at TIMESTAMPTZ,
  is_blind BOOLEAN,
  requires_recount BOOLEAN NOT NULL DEFAULT FALSE,
  requires_admin_approval BOOLEAN NOT NULL DEFAULT FALSE,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ChoDuyet' CHECK (status IN ('DangDem', 'ChoDemLai', 'ChoDuyet', 'DaDuyet', 'DaHuy')),
  created_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (recount_by) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE product_units (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  unit_code TEXT NOT NULL,
  unit_name TEXT NOT NULL,
  conversion_factor BIGINT NOT NULL CHECK (conversion_factor >= 1),
  barcode TEXT,
  sale_price BIGINT NOT NULL CHECK (sale_price >= 0),
  is_base BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  CHECK (NOT is_base OR (conversion_factor = 1 AND active)),
  UNIQUE (product_id, unit_code)
);

CREATE TABLE supervisor_overrides (
  token_hash TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('LINE_DISCOUNT', 'CASH_DROP', 'PAID_OUT')),
  actor_id TEXT NOT NULL REFERENCES users(id),
  supervisor_id TEXT NOT NULL REFERENCES users(id),
  actor_token_version BIGINT NOT NULL,
  supervisor_token_version BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  CHECK (actor_id != supervisor_id)
);

CREATE TABLE branch_inventory (
  branch_id TEXT NOT NULL REFERENCES branches(id),
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  stock_qty BIGINT NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  cost_price NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (cost_price >= 0),
  damaged_stock_qty BIGINT NOT NULL DEFAULT 0 CHECK (damaged_stock_qty >= 0),
  PRIMARY KEY (branch_id, product_id)
);

CREATE TABLE stock_transfers (
  id TEXT PRIMARY KEY,
  source_branch_id TEXT NOT NULL REFERENCES branches(id),
  destination_branch_id TEXT NOT NULL REFERENCES branches(id),
  status TEXT NOT NULL CHECK (status IN ('Draft', 'InTransit', 'Received', 'ReceivedWithDiscrepancy')),
  created_by TEXT NOT NULL REFERENCES users(id),
  dispatched_by TEXT REFERENCES users(id),
  received_by TEXT REFERENCES users(id),
  note TEXT NOT NULL DEFAULT '',
  variance_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  dispatched_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  CHECK (source_branch_id != destination_branch_id),
  CHECK (received_by IS NULL OR received_by != dispatched_by)
);

CREATE TABLE supplier_catalog_terms (
  supplier_id TEXT NOT NULL REFERENCES suppliers(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  unit_cost NUMERIC(18,4) CHECK (unit_cost >= 0),
  min_order_qty BIGINT NOT NULL DEFAULT 1 CHECK (min_order_qty > 0),
  PRIMARY KEY (supplier_id, product_id)
);

CREATE TABLE product_batches (
  id TEXT PRIMARY KEY,
  batch_code TEXT NOT NULL,
  product_id TEXT NOT NULL,
  mfg_date DATE,
  expiry_date DATE,
  initial_qty BIGINT NOT NULL CHECK (initial_qty >= 0),
  qty_remaining BIGINT NOT NULL CHECK (qty_remaining >= 0),
  unit_cost NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  purchase_id TEXT,
  status TEXT NOT NULL DEFAULT 'ConHan' CHECK (status IN ('ConHan', 'CanDate', 'HetHan', 'DaHet', 'DaHuy')),
  created_at TIMESTAMPTZ NOT NULL,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
  FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE SET NULL
);

CREATE TABLE purchase_items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  purchase_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  qty BIGINT NOT NULL CHECK (qty > 0),
  unit_cost NUMERIC(18,4) NOT NULL CHECK (unit_cost >= 0),
  batch_code TEXT NOT NULL DEFAULT '',
  mfg_date DATE,
  expiry_date DATE,
  FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
);

CREATE TABLE purchase_negotiations (
  id TEXT PRIMARY KEY,
  purchase_id TEXT NOT NULL,
  round_no BIGINT NOT NULL DEFAULT 1,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  proposed_items_json TEXT NOT NULL DEFAULT '[]',
  expected_delivery_date DATE,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE CASCADE,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE supplier_returns (
  id TEXT PRIMARY KEY,
  supplier_id TEXT NOT NULL,
  purchase_id TEXT,
  created_by TEXT NOT NULL,
  approved_by TEXT,
  total_amount BIGINT NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ChoDuyet' CHECK (status IN ('ChoDuyet', 'DaDuyet', 'DaHuy')),
  created_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
  FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT,
  cashier_id TEXT NOT NULL,
  shift_id TEXT,
  discount_mode TEXT NOT NULL DEFAULT 'NONE' CHECK (discount_mode IN ('NONE', 'VOUCHER', 'PROMOTION')),
  promotion_id TEXT,
  voucher_id TEXT,
  subtotal BIGINT NOT NULL CHECK (subtotal >= 0),
  invoice_discount BIGINT NOT NULL DEFAULT 0 CHECK (invoice_discount >= 0),
  points_redeemed BIGINT NOT NULL DEFAULT 0 CHECK (points_redeemed >= 0),
  points_discount BIGINT NOT NULL DEFAULT 0 CHECK (points_discount >= 0),
  points_earned BIGINT NOT NULL DEFAULT 0 CHECK (points_earned >= 0),
  point_value_snapshot BIGINT NOT NULL DEFAULT 0 CHECK (point_value_snapshot >= 0),
  tax_rate NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0),
  tax_amount BIGINT NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total_amount BIGINT NOT NULL CHECK (total_amount >= 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH', 'VIETQR', 'CARD')),
  cash_received BIGINT NOT NULL DEFAULT 0 CHECK (cash_received >= 0),
  cash_change BIGINT NOT NULL DEFAULT 0 CHECK (cash_change >= 0),
  payment_ref TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'DaThanhToan' CHECK (status IN ('DaThanhToan', 'TraMotPhan', 'DaHoanTra', 'DaHuy')),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  einvoice_series TEXT,
  einvoice_number TEXT,
  einvoice_lookup_code TEXT,
  einvoice_status TEXT CHECK (einvoice_status IN ('PENDING_ISSUE','ISSUED','ADJUSTED','CANCELLED')),
  einvoice_issued_at TIMESTAMPTZ,
  offline_receipt_id TEXT,
  offline_sold_at TIMESTAMPTZ CHECK (offline_sold_at IS NULL OR offline_sold_at <= created_at),
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  register_id TEXT NOT NULL DEFAULT 'POS-01',
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT,
  FOREIGN KEY (cashier_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (shift_id) REFERENCES cashier_shifts(id) ON DELETE SET NULL,
  FOREIGN KEY (promotion_id) REFERENCES promotions(id) ON DELETE RESTRICT,
  FOREIGN KEY (voucher_id) REFERENCES vouchers(id) ON DELETE RESTRICT
);

CREATE TABLE stock_audit_rounds (
  id TEXT PRIMARY KEY,
  audit_id TEXT NOT NULL,
  round_no BIGINT NOT NULL DEFAULT 1,
  counted_by TEXT NOT NULL,
  counted_by_name TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (audit_id) REFERENCES stock_audits(id) ON DELETE CASCADE,
  FOREIGN KEY (counted_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE shift_cash_movements (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  shift_id TEXT NOT NULL REFERENCES cashier_shifts(id),
  type TEXT NOT NULL CHECK (type IN ('CASH_DROP', 'PAID_IN', 'PAID_OUT')),
  amount BIGINT NOT NULL CHECK (amount > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 300),
  created_by TEXT NOT NULL REFERENCES users(id),
  approved_by TEXT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL,
  CHECK (type = 'PAID_IN' OR (approved_by IS NOT NULL AND approved_by != created_by))
);

CREATE TABLE stock_transfer_items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  transfer_id TEXT NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id),
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(18,4) CHECK (unit_cost >= 0),
  carrying_unit_cost NUMERIC(18,4) CHECK (carrying_unit_cost >= 0),
  received_quantity BIGINT CHECK (received_quantity >= 0),
  variance_quantity BIGINT,
  UNIQUE (transfer_id, product_id),
  CHECK (received_quantity IS NULL OR variance_quantity = received_quantity - quantity)
);

CREATE TABLE b2b_purchase_terms (
  purchase_id TEXT PRIMARY KEY NOT NULL REFERENCES purchases(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  partner_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL UNIQUE,
  revision BIGINT NOT NULL DEFAULT 1 CHECK (revision > 0),
  verified_revision BIGINT,
  payment_days BIGINT NOT NULL,
  min_shelf_life_pct BIGINT NOT NULL,
  price_tolerance_pct BIGINT NOT NULL,
  qty_tolerance_pct BIGINT NOT NULL,
  CHECK (verified_revision IS NULL OR verified_revision = revision)
);

CREATE TABLE batch_writeoff_items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  writeoff_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  batch_code TEXT NOT NULL DEFAULT '',
  expiry_date DATE,
  qty BIGINT NOT NULL CHECK (qty > 0),
  unit_cost NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  line_value BIGINT NOT NULL DEFAULT 0 CHECK (line_value >= 0),
  reason TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (writeoff_id) REFERENCES batch_writeoffs(id) ON DELETE CASCADE,
  FOREIGN KEY (batch_id) REFERENCES product_batches(id) ON DELETE RESTRICT,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
);

CREATE TABLE voucher_redemptions (
  id TEXT PRIMARY KEY,
  voucher_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT,
  discount_amount BIGINT NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  redeemed_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (voucher_id) REFERENCES vouchers(id) ON DELETE RESTRICT,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
);

CREATE TABLE supplier_return_items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  return_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  batch_id TEXT,
  batch_code TEXT NOT NULL DEFAULT '',
  qty BIGINT NOT NULL CHECK (qty > 0),
  unit_cost NUMERIC(18,4) NOT NULL CHECK (unit_cost >= 0),
  line_total BIGINT NOT NULL DEFAULT 0 CHECK (line_total >= 0),
  reason TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (return_id) REFERENCES supplier_returns(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
  FOREIGN KEY (batch_id) REFERENCES product_batches(id) ON DELETE RESTRICT
);

CREATE TABLE order_items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name_snapshot TEXT NOT NULL,
  unit_price_snapshot BIGINT NOT NULL CHECK (unit_price_snapshot >= 0),
  unit_cost_snapshot NUMERIC(18,4) NOT NULL CHECK (unit_cost_snapshot >= 0),
  qty BIGINT NOT NULL CHECK (qty > 0),
  line_discount BIGINT NOT NULL DEFAULT 0 CHECK (line_discount >= 0),
  promo_discount BIGINT NOT NULL DEFAULT 0 CHECK (promo_discount >= 0),
  pre_tax_line_total BIGINT,
  paid_line_total BIGINT,
  returned_qty BIGINT NOT NULL DEFAULT 0 CHECK (returned_qty >= 0),
  tax_rate BIGINT,
  tax_category TEXT CHECK (tax_category IN ('TAXABLE','KCT')),
  taxable_amount BIGINT CHECK (taxable_amount >= 0),
  tax_amount BIGINT CHECK (tax_amount >= 0),
  sale_unit_code TEXT,
  sale_unit_name TEXT,
  sale_unit_qty BIGINT CHECK (sale_unit_qty > 0),
  sale_unit_factor BIGINT CHECK (sale_unit_factor > 0),
  sale_unit_price BIGINT CHECK (sale_unit_price >= 0),
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
);

CREATE TABLE returns (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  approved_by TEXT,
  refund_shift_id TEXT,
  reason TEXT NOT NULL,
  restock BOOLEAN NOT NULL DEFAULT TRUE,
  refund_amount BIGINT NOT NULL DEFAULT 0 CHECK (refund_amount >= 0),
  points_restored BIGINT NOT NULL DEFAULT 0 CHECK (points_restored >= 0),
  points_clawback BIGINT NOT NULL DEFAULT 0 CHECK (points_clawback >= 0),
  point_shortfall_deduction BIGINT NOT NULL DEFAULT 0 CHECK (point_shortfall_deduction >= 0),
  status TEXT NOT NULL DEFAULT 'ChoDuyet' CHECK (status IN ('ChoDuyet', 'DaXacNhan', 'TuChoi')),
  created_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ,
  adjustment_einvoice_code TEXT,
  cash_refund_amount BIGINT CHECK (cash_refund_amount >= 0),
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (refund_shift_id) REFERENCES cashier_shifts(id) ON DELETE SET NULL
);

CREATE TABLE stock_audit_items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  audit_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  batch_id TEXT,
  batch_code TEXT NOT NULL DEFAULT '',
  expiry_date DATE,
  system_qty BIGINT NOT NULL,
  actual_qty BIGINT NOT NULL CHECK (actual_qty >= 0),
  diff_qty BIGINT NOT NULL,
  round1_qty BIGINT,
  round2_qty BIGINT,
  movements_since_snapshot BIGINT NOT NULL DEFAULT 0,
  effective_system_qty BIGINT,
  reason_code TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  applied_delta BIGINT,
  unit_cost_snapshot NUMERIC(18,4),
  FOREIGN KEY (audit_id) REFERENCES stock_audits(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
  FOREIGN KEY (batch_id) REFERENCES product_batches(id) ON DELETE SET NULL
);

CREATE TABLE order_payments (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('CASH', 'VIETQR', 'CARD')),
  amount BIGINT NOT NULL CHECK (amount >= 0),
  payment_ref TEXT NOT NULL DEFAULT '',
  received_amount BIGINT NOT NULL CHECK (received_amount >= amount),
  change_amount BIGINT NOT NULL CHECK (change_amount = received_amount - amount),
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (order_id, method)
);

CREATE TABLE shift_offline_adjustments (
  order_id TEXT PRIMARY KEY NOT NULL REFERENCES orders(id),
  shift_id TEXT NOT NULL REFERENCES cashier_shifts(id),
  amount BIGINT NOT NULL CHECK (amount > 0),
  approved_by TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 300),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE pos_exception_logs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('LINE_VOID', 'CART_CLEAR', 'RECEIPT_REPRINT', 'OVERRIDE_DENIED')),
  actor_id TEXT NOT NULL REFERENCES users(id),
  shift_id TEXT REFERENCES cashier_shifts(id),
  product_id TEXT,
  order_id TEXT REFERENCES orders(id),
  action TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL
  ,
  event_key TEXT,
  branch_id TEXT NOT NULL DEFAULT 'CN01'
);

CREATE TABLE stock_transfer_batches (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  transfer_item_id BIGINT NOT NULL REFERENCES stock_transfer_items(id) ON DELETE CASCADE,
  source_batch_id TEXT NOT NULL REFERENCES product_batches(id),
  batch_code TEXT NOT NULL,
  expiry_date DATE,
  mfg_date DATE,
  quantity BIGINT NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(18,4) NOT NULL CHECK (unit_cost >= 0),
  received_quantity BIGINT CHECK (received_quantity BETWEEN 0 AND quantity)
);

CREATE TABLE purchase_asns (
  id TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL REFERENCES branches(id),
  purchase_id TEXT NOT NULL REFERENCES b2b_purchase_terms(purchase_id),
  partner_id TEXT NOT NULL,
  asn_no TEXT NOT NULL,
  carrier_name TEXT NOT NULL,
  tracking_no TEXT NOT NULL,
  expected_arrival_date DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (partner_id, asn_no)
);

CREATE TABLE purchase_receipts (
  id TEXT PRIMARY KEY,
  purchase_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  received_by TEXT NOT NULL,
  approved_by TEXT,
  total_received_amount BIGINT NOT NULL DEFAULT 0 CHECK (total_received_amount >= 0),
  status TEXT NOT NULL DEFAULT 'ChoDuyet' CHECK (status IN ('ChoDuyet', 'DaDuyet', 'DaHuy')),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  b2b_asn_id TEXT REFERENCES purchase_asns(id),
  FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE RESTRICT,
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
  FOREIGN KEY (received_by) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE order_item_batches (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  order_id TEXT NOT NULL,
  order_item_id BIGINT,
  product_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  batch_code TEXT NOT NULL DEFAULT '',
  expiry_date DATE,
  qty BIGINT NOT NULL CHECK (qty > 0),
  returned_qty BIGINT NOT NULL DEFAULT 0 CHECK (returned_qty >= 0),
  cost_price NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (cost_price >= 0),
  created_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (order_item_id) REFERENCES order_items(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT,
  FOREIGN KEY (batch_id) REFERENCES product_batches(id) ON DELETE RESTRICT
);

CREATE TABLE return_items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  return_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  qty BIGINT NOT NULL CHECK (qty > 0),
  refund_line_amount BIGINT NOT NULL DEFAULT 0 CHECK (refund_line_amount >= 0),
  tax_rate BIGINT,
  tax_category TEXT CHECK (tax_category IN ('TAXABLE','KCT')),
  taxable_amount BIGINT CHECK (taxable_amount >= 0),
  tax_amount BIGINT CHECK (tax_amount >= 0),
  restocked_qty BIGINT CHECK (restocked_qty BETWEEN 0 AND qty),
  FOREIGN KEY (return_id) REFERENCES returns(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
);

CREATE TABLE customer_point_transactions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('SEED_INIT', 'EARN', 'REDEEM', 'RETURN_RESTORE', 'RETURN_CLAWBACK', 'ADJUST')),
  delta_points BIGINT NOT NULL CHECK (delta_points != 0),
  balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
  order_id TEXT,
  return_id TEXT,
  actor_id TEXT,
  actor_name TEXT NOT NULL DEFAULT 'Hệ thống',
  idempotency_key TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT,
  FOREIGN KEY (return_id) REFERENCES returns(id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE purchase_asn_items (
  asn_id TEXT NOT NULL REFERENCES purchase_asns(id),
  line_no BIGINT NOT NULL CHECK (line_no > 0),
  product_id TEXT NOT NULL REFERENCES products(id),
  batch_code TEXT NOT NULL,
  mfg_date DATE,
  expiry_date DATE,
  shipped_qty BIGINT NOT NULL CHECK (shipped_qty > 0),
  PRIMARY KEY (asn_id, line_no)
);

CREATE TABLE supplier_invoices (
  id TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL REFERENCES branches(id),
  asn_id TEXT NOT NULL UNIQUE REFERENCES purchase_asns(id),
  partner_id TEXT NOT NULL,
  invoice_no TEXT NOT NULL,
  invoice_date DATE NOT NULL,
  subtotal BIGINT NOT NULL CHECK (subtotal >= 0),
  vat_amount BIGINT NOT NULL CHECK (vat_amount >= 0),
  total_amount BIGINT NOT NULL CHECK (total_amount = subtotal + vat_amount),
  UNIQUE (partner_id, invoice_no)
);

CREATE TABLE purchase_receipt_items (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  receipt_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  ordered_qty BIGINT NOT NULL CHECK (ordered_qty >= 0),
  received_qty BIGINT NOT NULL CHECK (received_qty >= 0),
  rejected_qty BIGINT NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
  unit_cost NUMERIC(18,4) NOT NULL CHECK (unit_cost >= 0),
  batch_code TEXT NOT NULL DEFAULT '',
  mfg_date DATE,
  expiry_date DATE,
  qc_note TEXT NOT NULL DEFAULT '',
  b2b_asn_line_no BIGINT CHECK (b2b_asn_line_no > 0),
  b2b_qc_override TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (receipt_id) REFERENCES purchase_receipts(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
);

CREATE TABLE supplier_payables (
  id TEXT PRIMARY KEY,
  supplier_id TEXT NOT NULL,
  purchase_id TEXT NOT NULL,
  receipt_id TEXT,
  total_amount BIGINT NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  paid_amount BIGINT NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  balance_amount BIGINT NOT NULL DEFAULT 0 CHECK (balance_amount >= 0),
  credit_amount BIGINT NOT NULL DEFAULT 0 CHECK (credit_amount >= 0),
  due_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'ChuaThanhToan' CHECK (status IN ('ChuaThanhToan', 'ThanhToanMotPhan', 'DaThanhToanNCC')),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  b2b_match_status TEXT CHECK (b2b_match_status IN ('MATCHED','VARIANCE_HOLD','DISPUTED')),
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
  FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE RESTRICT,
  FOREIGN KEY (receipt_id) REFERENCES purchase_receipts(id) ON DELETE SET NULL
);

CREATE TABLE supplier_invoice_items (
  invoice_id TEXT NOT NULL REFERENCES supplier_invoices(id),
  line_no BIGINT NOT NULL CHECK (line_no > 0),
  qty BIGINT NOT NULL CHECK (qty > 0),
  unit_cost NUMERIC(18,4) NOT NULL CHECK (unit_cost >= 0),
  vat_amount BIGINT NOT NULL CHECK (vat_amount >= 0),
  PRIMARY KEY (invoice_id, line_no)
);

CREATE TABLE debit_notes (
  id TEXT PRIMARY KEY NOT NULL,
  branch_id TEXT NOT NULL REFERENCES branches(id),
  purchase_id TEXT NOT NULL REFERENCES b2b_purchase_terms(purchase_id),
  receipt_id TEXT REFERENCES purchase_receipts(id),
  supplier_return_id TEXT REFERENCES supplier_returns(id),
  kind TEXT NOT NULL CHECK (kind IN ('DOCK_REJECTION','INVOICE_VARIANCE','SUPPLIER_RETURN')),
  source_key TEXT NOT NULL UNIQUE,
  amount BIGINT NOT NULL CHECK (amount >= 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN','CREDIT_ACCEPTED','DISPUTED')),
  credit_amount BIGINT NOT NULL DEFAULT 0 CHECK (credit_amount >= 0 AND credit_amount <= amount),
  credit_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ
);

CREATE TABLE supplier_credits (
  id TEXT PRIMARY KEY,
  supplier_id TEXT NOT NULL,
  supplier_return_id TEXT,
  payable_id TEXT,
  amount BIGINT NOT NULL CHECK (amount >= 0),
  remaining_amount BIGINT NOT NULL CHECK (remaining_amount >= 0),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  branch_id TEXT NOT NULL DEFAULT 'CN01',
  FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT,
  FOREIGN KEY (supplier_return_id) REFERENCES supplier_returns(id) ON DELETE SET NULL,
  FOREIGN KEY (payable_id) REFERENCES supplier_payables(id) ON DELETE SET NULL
);

CREATE TABLE supplier_payments (
  id TEXT PRIMARY KEY,
  payable_id TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount > 0),
  payment_method TEXT NOT NULL DEFAULT 'BANK_TRANSFER',
  payment_ref TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  paid_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (payable_id) REFERENCES supplier_payables(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE three_way_matches (
  receipt_id TEXT PRIMARY KEY NOT NULL REFERENCES purchase_receipts(id),
  branch_id TEXT NOT NULL REFERENCES branches(id),
  payable_id TEXT NOT NULL UNIQUE REFERENCES supplier_payables(id),
  invoice_id TEXT REFERENCES supplier_invoices(id),
  status TEXT NOT NULL CHECK (status IN ('MATCHED','VARIANCE_HOLD','DISPUTED')),
  reason TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE FUNCTION reject_ledger_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append-only ledger %', TG_TABLE_NAME;
END;
$$;
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs
FOR EACH ROW EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER stock_movements_append_only BEFORE UPDATE OR DELETE ON stock_movements
FOR EACH ROW EXECUTE FUNCTION reject_ledger_edit();
CREATE TRIGGER customer_point_transactions_append_only BEFORE UPDATE OR DELETE ON customer_point_transactions
FOR EACH ROW EXECUTE FUNCTION reject_ledger_edit();
