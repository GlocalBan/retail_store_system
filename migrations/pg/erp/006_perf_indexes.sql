-- Existing clusters must provision pg_trgm before migrating, as in the
-- PostgreSQL bootstrap. No extension or privilege changes by the app role.
CREATE INDEX idx_products_literal_search ON products USING gin
  (sku gin_trgm_ops, id gin_trgm_ops, name gin_trgm_ops, barcode gin_trgm_ops, brand gin_trgm_ops);

CREATE INDEX idx_orders_branch_shift_time ON orders (branch_id, shift_id, created_at);
CREATE INDEX idx_orders_branch_time ON orders (branch_id, created_at DESC, id DESC);
