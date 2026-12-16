# SQLite storage

[Database initialization](../src/server/dal/database.js) defines the tables, additive upgrades and seed data. The [adapter](../src/server/dal/dbAdapter.js) opens SQLite through Node's `DatabaseSync` with foreign keys enabled, WAL and a busy timeout. Transactions use `BEGIN IMMEDIATE`, commit once and roll back on failure. Transaction callbacks are synchronous.

SQLite creates the schema, applies additive migrations and normalizes the branch catalog in one transaction before seeding. A failure in any of these three steps rolls back all three.

## Ownership and relationships

| Area | Tables and relationships | Read/write boundary |
|---|---|---|
| Identity and scope | `users` links to roles and assigned branches. `role_permissions` maps roles to permissions. `registers` belongs to `branches`. | [BranchService](../src/server/bll/branchService.js) resolves the assigned branch, HQ access and active register. |
| Catalog and inventory | `products` links to categories, units and suppliers. `product_units` defines pack conversions. `branch_suppliers` associates suppliers with branches. | CN01 uses inventory fields on `products`. Other branches use `branch_inventory` keyed by branch and product. [Inventory field writes](../src/server/dal/branchInventory.js) |
| Physical stock | `product_batches` records product, branch, lot, expiry, quantity and unit cost. `stock_movements` records document reference, before, delta and after. | Lot balance and sellable balance serve different purposes. Expired units can remain physically present. [Lot repository](../src/server/dal/retailOpsRepositories.js) |
| Warehouse | `purchases` → `purchase_items`. `purchase_receipts` → `purchase_receipt_items`. `supplier_payables` can reference a receipt or a directly confirmed purchase. `supplier_payments`, `supplier_returns` and `supplier_credits` track settlement. | Reconcile quantity in base units and money in VND at confirmation. [WarehouseService](../src/server/bll/warehouseService.js) |
| Transfers and counts | `stock_transfers` links source and destination branches. `stock_transfer_items` and `stock_transfer_batches` retain ordered, dispatched and received detail. `stock_audits` has items and count rounds. `batch_writeoffs` has disposal items. | New dispatches store the source weighted-average cost in `carrying_unit_cost`. Existing `unit_cost` fields retain the allocated lot costs. [Transfer repository](../src/server/dal/stockTransferRepository.js) |
| Sales and cash | `orders` → `order_items` → `order_item_batches`. `order_payments` retains each tender leg. `cashier_shifts` and `shift_cash_movements` identify the till and its inflows/outflows. | Order lines freeze prices, tax and pack quantities. Offline orders can record the capture time in `offline_sold_at` alongside `created_at` and `einvoice_issued_at`. Returns link to the original order and the cash-disbursing shift where applicable. [Sales repositories](../src/server/dal/salesRepositories.js) |
| Offline cash adjustments | `shift_offline_adjustments` links one reconciled order to its original closed shift and approving manager. | Each row stores the cash leg amount, approval reason and posting time. Closing figures remain stored on `cashier_shifts`. |
| Discounts and loyalty | `promotions` and `promotion_products` define promotion scope. `vouchers` and `voucher_redemptions` track usage. `customer_point_transactions` records member balance changes. | Approved `returns` and `return_items` carry refund, tax and point settlement data. A return line records `restocked_qty` for sellable inventory. Older rows can be reconciled using their stock-card entries. |
| Audit and controls | `audit_logs` records operational actions. `pos_exception_logs` records POS exceptions. `tham_so` holds operational settings. | History and issued document snapshots support reconciliation and restore checks. |

## How branch filtering works

[Branch scope](../src/server/dal/branchScope.js) attaches request context using AsyncLocalStorage. Its scoped database wrapper binds registered table reads to the active branch, derives child ownership from a parent and projects branch-specific product balances. Temporary SQLite triggers enforce ownership on writes. Transfer records name two branches explicitly. A shared catalog identity by itself does not confer visibility to another branch's operating records.

## Upgrade and recovery

1. Determine the oldest supported table shape from [database.js](../src/server/dal/database.js). Add a column with `ensureColumn` before executing an index statement that references it.
2. Supply defaults/backfills for old receipts and missing branch/register fields. Exercise initial creation, upgrade from populated history and a second startup against that same upgraded fixture.
3. Compare foreign keys, order/tender totals, base-unit quantities and lots after upgrade. For a snapshot round trip, use two disposable databases. [Backup/restore service](../src/server/bll/systemService.js)
4. Snapshot export sweeps expiry across branches and reads the operational table allowlist in the same transaction, using one Vietnamese business date. Restore verifies the snapshot's balances against its export date before sweeping lots that expired later.

SQLite là mặc định cho vận hành. Sprint 2 thêm hai thư mục migration độc lập cho ERP và Gateway. Mỗi lần chạy, migrator xác minh tên database, lấy advisory lock trong giao dịch, áp dụng tệp còn thiếu theo phiên bản và ghi vào `schema_migrations`. Bộ kiểm thử đối chiếu cả tên bảng lẫn tên cột với hai SQLite khởi tạo trong bộ nhớ. [Migration PostgreSQL](../migrations/pg) · [Migrator](../src/server/dal/pgMigrator.js)

Trong ERP, bảng có chủ sở hữu chi nhánh và bảng chi tiết kế thừa quyền qua chứng từ cha dùng `FORCE ROW LEVEL SECURITY`. Phiếu chuyển hiện cho phép đọc ở cả nơi gửi và nơi nhận. Phạm vi giao dịch đọc do máy chủ đặt sau khi kiểm tra JWT, tài khoản, quyền, chi nhánh và quầy. Trước khi chọn chi nhánh, chính sách tra cứu tài khoản cho phép đọc đúng ID đã xác thực từ JWT. [Chính sách](../migrations/pg/erp/003_branch_policies.sql)

Factory mới mặc định dùng `DB_CLIENT=sqlite`. Với `DB_CLIENT=postgres`, factory đọc `DATABASE_URL` cho ERP. Để kết nối Gateway, truyền `connectionString: process.env.GATEWAY_DATABASE_URL` khi tạo adapter riêng. Ví dụ URI cho hai kết nối là `postgresql://retailflow_erp_app:<password>@postgres/retailflow_erp` và `postgresql://retailflow_gateway_app:<password>@postgres/retailflow_gateway`. Trong callback giao dịch, dùng handle `tx` cho mọi truy vấn. Dùng `tx.transaction(fn, { savepoint: true })` khi cần hoàn tác một phần. Adapter gốc sở hữu kết nối và thực hiện `close()`.

Sau `npm ci`, chạy `node scripts/verify-pg-compose.cjs` để tạo volume mới, kiểm tra quyền của hai tài khoản, chạy thử giao dịch rồi xóa fixture. Trình kiểm tra tự sinh mật khẩu và chạy client trên mạng Docker nội bộ. Các quy tắc định giá, chi nhánh và ngày nghiệp vụ được mô tả trong [quy tắc miền](domain-rules.md).

## Migration ERP 004 và ghi POS

Migration 004 khởi tạo năm sequence cho hóa đơn, trả hàng, chuyển kho, GRN và ca thu ngân từ mã số lớn nhất trong dữ liệu hiện có của mọi chi nhánh. Rollback có thể để trống số chứng từ. Mỗi thu ngân chỉ có một ca `DangMo`. Các chính sách sở hữu chi nhánh có `WITH CHECK` tường minh. Hai index duy nhất từ migration 002 tiếp tục bảo vệ khóa checkout và mã phiếu offline. Checkout lưu dấu băm của yêu cầu và phản hồi đã trả trong cùng giao dịch với hóa đơn. [Migration 004](../migrations/pg/erp/004_write_policies_and_sequences.sql)

Migration 005 bổ sung sequence công nợ `CNCC` và index duy nhất cho công nợ gắn với GRN. Dữ liệu phát lại cho các lệnh ghi Wave 3B được lưu trong nhật ký cùng giao dịch nghiệp vụ. Điều chuyển cấp mã `STO-` từ sequence. Các mã UUID đã lưu vẫn được đọc theo mã gốc. [Migration 005](../migrations/pg/erp/005_receipt_payable_sequence.sql)

## Dữ liệu B2B và phục hồi

- Hai migration [ERP](../migrations/pg/erp/005_b2b_leases_and_restore.sql) và [Gateway](../migrations/pg/gateway/003_gateway_leases_and_indexes.sql) bổ sung `lease_owner`, `lease_expires_at`, trạng thái `IN_PROGRESS` và index cho hàng đợi. Migrator lưu cả tên tệp nên hai migration ERP có tiền tố 005 được theo dõi riêng. Các cột `lease_token` và `lease_until` vẫn tồn tại để đọc dữ liệu cũ.
- PostgreSQL giữ 64 bảng nghiệp vụ ERP và 7 bảng Gateway, cộng một bảng cấu hình riêng trong mỗi database. Inbox có khóa theo đối tác và mã sự kiện. Mỗi lần nhận kiểm tra mã băm nội dung khi trùng khóa. Chỉ giao dịch ghi thành công cả nghiệp vụ và inbox mới được xác nhận. Dùng `node scripts/verify-pg-compose.cjs` để kiểm tra trên hai database dùng một lần.

- ERP lưu điều khoản NCC theo SKU tại `supplier_catalog_terms` và điều khoản đã chụp khi gửi PO tại `b2b_purchase_terms`. `suppliers.payment_terms_days` là nguồn kỳ hạn hiện có. Các cột bổ sung được tạo trước index.
- `purchase_asns` và `purchase_asn_items` giữ chuyến giao và lô. GRN tham chiếu ASN và vị trí dòng kiểm hàng. Hóa đơn theo ASN nằm trong `supplier_invoices` và `supplier_invoice_items`. `three_way_matches` tham chiếu GRN, hóa đơn và công nợ, còn `debit_notes` giữ lý do, số tiền, nguồn và phản hồi credit. Các liên kết đi qua cùng chi nhánh PO.
- Cả hai SQLite có `b2b_inbox_events` và `b2b_outbox_events`, chứa mã đối tác, mã chi nhánh, mã liên kết và trạng thái gửi. Gateway lưu thêm `gateway_orders`, `gateway_asns`, `gateway_invoices` và `gateway_debit_notes` trong volume riêng.
- Bản sao JSON ERP gồm toàn bộ bảng B2B và kiểm tra liên kết chi nhánh khi nhập lại. Bản sao cũ có thể thiếu các bảng mới. Khi phục hồi cả hai dịch vụ, dùng bản sao ERP và bản sao SQLite Gateway cùng mốc vận hành. Khóa HMAC và mật khẩu thuộc cấu hình môi trường. [Lược đồ và kiểm tra ownership](../src/server/b2b/erpSchema.js) · [Kiểm thử round-trip](../tests/b2b-core.test.js)

### Nâng cấp ERP lên migration 006

Trên cụm mới, `docker/postgres/init-roles-and-dbs.sql` tạo `pg_trgm` trong schema `retailflow_erp_app` bằng quyền khởi tạo. Với cụm hiện hữu, trước khi chạy migrator, DBA kết nối đúng database `retailflow_erp`, đặt `SET search_path = retailflow_erp_app;` rồi chạy `CREATE EXTENSION IF NOT EXISTS pg_trgm;`. Kiểm tra dưới vai trò ứng dụng rằng `gin_trgm_ops` hiện diện trong đường dẫn tra cứu. Nếu extension đã nằm ở schema khác mà vai trò không nhìn thấy, dừng để DBA xử lý. Không cấp quyền tạo extension cho ứng dụng.

`006_perf_indexes.sql` thêm GIN cho tìm kiếm mã, SKU, tên, mã vạch và thương hiệu cùng B-tree cho hóa đơn theo chi nhánh, ca và thời gian. Không thay đổi số bảng hay chính sách FORCE RLS.

**Đối chiếu nhập kho.** Sau duyệt, `supplier_payables.receipt_id` trỏ tới `purchase_receipts.id`, còn `product_batches.purchase_id` trỏ tới PO trong `purchase_receipts.purchase_id`. Một PO có thể nhận nhiều đợt. Đối chiếu cùng chi nhánh, sản phẩm và `batch_code` trên dòng `purchase_receipt_items` của đúng GRN. Kiểm tra lượng ban đầu, lượng còn lại và dư nợ trong cùng ảnh chụp giao dịch.

## Phục hồi ERP PostgreSQL trong Wave 4B

- ERP `008_audit_branch.sql` thêm `audit_logs.branch_id`, chỉ mục theo chi nhánh và thời gian, cùng `FORCE ROW LEVEL SECURITY`. SQLite thêm cột trước chỉ mục. Khi nâng cấp hoặc khôi phục, giữ `NULL` cho nhật ký cũ thiếu chi nhánh. Phát lại cũ trên PostgreSQL chỉ đọc biên nhận trùng mã đơn đã xác minh hoặc khóa băm gắn người dùng và chi nhánh trong giao dịch.
- Cả ERP và Gateway lưu SHA-256 của nội dung SQL trong `schema_migrations.checksum`. Lần nâng cấp đầu điền giá trị thiếu dưới khóa migration. Thiếu tệp đã ghi nhận hoặc lệch checksum sẽ dừng migration.
- Migration `007_wave2a_connections.sql` của ERP và `004_wave2a_connections.sql` của Gateway thêm `b2b_connections` theo mã đối tác và bốn cột nullable `delivery_id`, `replayed_by`, `replay_reason`, `replayed_at` trên outbox. ERP dùng chính sách RLS giới hạn theo mã nhân viên trong giao dịch phân công. Thanh toán khóa dòng công nợ trước khi kiểm tra số dư và ghi lịch sử.
- Bản sao API loại trừ bảng cấu hình chứa khóa. Phục hồi giữ cấu hình đích, mặc định rỗng trên cài đặt mới. Kiểm tra SHA-256 trước khi chuyển `retailflow-postgres-v1` hoặc `formatVersion=1` với `schemaVersion=v2.0.0` sang v2.1.0. Bốn cột mới nhận `NULL`. Khi chuyển trực tiếp SQLite, công cụ chuyển cả cấu hình nếu có. Bảo vệ tệp nguồn và giới hạn quyền đọc hai database.
- Mỗi lần xuất đọc 64 bảng nghiệp vụ trong cùng giao dịch `REPEATABLE READ READ ONLY`, với `app.scope_mode=global`. Bản sao giữ ngày dân sự, thời điểm UTC đến micro giây, boolean 0/1 và chuỗi số thập phân. Số nguyên vượt giới hạn chính xác của JSON trên JavaScript dùng chuỗi.
- Phục hồi yêu cầu quyền quản trị trước khi nhận tệp và kiểm tra lại trong giao dịch. DAL khóa toàn bộ bảng bằng `NOWAIT`, xác minh lược đồ và 47 bảng bật `FORCE ROW LEVEL SECURITY`. Lệnh `TRUNCATE … RESTRICT` thay toàn bộ tập bảng cùng lúc, giữ nguyên các trigger bảo vệ sổ. Dữ liệu được nạp từ bảng cha đến bảng con theo khóa ngoại trong `pg_constraint`.
- DAL dò cột identity bằng `pg_get_serial_sequence` và đối chiếu danh sách với `pg_sequences`. Hiện có 14 identity và 6 sequence chứng từ gồm `order_doc_seq`, `return_doc_seq`, `transfer_doc_seq`, `receipt_doc_seq`, `shift_doc_seq` và `payable_doc_seq`. Mỗi sequence dùng `ALTER SEQUENCE … RESTART` trong giao dịch trước khi gọi `setval` theo ID hoặc hậu tố số lớn nhất. Bảng trống bắt đầu từ 1. [Thử lỗi sau lần đặt số cuối](../tests/pg-sprint4-backup-runtime.test.js)

## Chuyển cả cặp SQLite sang PostgreSQL

[Dịch vụ chuyển dữ liệu](../src/server/dal/pgSqliteMigrator.js) đọc bản sao tạm của hai tệp và các tệp WAL, SHM đi kèm. `--dry-run` hủy giao dịch sau bước lập kế hoạch. Lần nạp thật từ chối đích có dữ liệu theo mặc định. Cả hai đích được kiểm tra trước khi ghi, mỗi database có một giao dịch. Gateway commit trước ERP. Nếu một commit lỗi, giữ trạng thái bảo trì và kiểm tra lại cả hai đích.

- ERP có 65 bảng, 47 bảng ép RLS, 14 identity và 6 bộ đếm chứng từ. Gateway có 8 bảng, hiện có 0 identity. Danh sách được truy vấn từ catalog khi chạy.
- Sau commit, công cụ đọc lại từng đích, đối chiếu số dòng và SHA-256 theo khóa chính sau chuẩn hóa. Tổng kiểm soát gồm tồn bán được theo lô và chi nhánh, hóa đơn, ca tiền, công nợ, inbox và outbox. `--verify-only` chạy lại bước đọc khi hai phía vẫn dừng ghi.
- Bản sao API ERP không bao gồm Gateway. Giữ cặp sao lưu đồng thời và bản kê SHA-256 riêng. [Quy trình đối chiếu và phục hồi](pg-cutover-runbook.md).

### Kiểm tra thẻ kho trước khi phục hồi

Dùng Node.js 24 và bản sao JSON ERP đã xuất, tối đa 10 MiB như giới hạn của API phục hồi. Chạy trên máy tin cậy, giữ bản gốc riêng và chỉ cấp quyền đọc tệp.

```sh
node scripts/check-backup-stock.cjs /path/to/backup.json
```

Lệnh đọc tệp vào bộ nhớ, không kết nối cơ sở dữ liệu, chỉ in thống kê. Mã thoát 0 nghĩa là các phép đối chiếu kho đã chạy không có cảnh báo. Mã 1 nghĩa là không đọc hoặc không kiểm tra được bản sao, bao gồm lỗi số học. Mã 2 yêu cầu xem xét thủ công. Không dùng kết quả này để tự động phục hồi. Công cụ không xác minh toàn bộ lược đồ, nguồn gốc bản sao, tệp ngoài hay dữ liệu Gateway.

- Cả hai đường phục hồi kiểm từng dòng thẻ kho trước khi ghi. Tồn trước và tồn sau phải không âm, tổng tồn trước và biến động phải bằng tồn sau. Số JSON phải là số nguyên an toàn. PostgreSQL cũng hỗ trợ chuỗi số nguyên có dấu 64 bit ngoài phạm vi an toàn theo định dạng xuất. Dữ liệu sai kiểu trả HTTP 400 `INVALID_BACKUP_ROW`, sai số dư trả HTTP 400 `INVALID_BACKUP_INVARIANT`. Không tự sửa chứng từ. Giữ bản gốc và đối chiếu với sổ nguồn.
- Báo cáo dùng ngày xuất tại Việt Nam. `pendingExpiryPairs` đếm cặp chi nhánh và sản phẩm có lô đến hạn chưa chuyển trạng thái. `balanceMismatchPairs` đếm cặp mà số dư khác cả tổng lô bán được lẫn tổng đó cộng lô đến hạn chưa quét. Kiểm tra số dư CN01 trên sản phẩm và các chi nhánh khác trong sổ chi nhánh.
- `discontinuousPairs` đếm cặp có chuỗi số dư ngắt, `closingMismatchPairs` đếm cặp lệch số cuối. Khi thiếu thời điểm đáng tin cậy hoặc có hai dòng cùng mili giây, bỏ hai phép so này cho cặp đó và tăng `ambiguousPairs`. Tỷ lệ `ambiguousShare` tính trên tất cả các cặp. `missingHistoryPairs` đếm cặp còn số dư hoặc lô liên quan mà thiếu lịch sử. Các nhóm cảnh báo có thể trùng nhau.
- Cảnh báo về chuỗi là tín hiệu để đối chiếu chứng từ. Ngày ghi có thể khác thứ tự hạch toán. SQLite v1 thiếu lịch sử có thể được báo `historyAvailable=false` nếu còn các bảng và thời điểm cần thiết. Bản xuất thiếu dữ liệu để tính tồn không thể đối chiếu bằng lệnh này. Các điều kiện phục hồi khác vẫn được áp dụng. Luôn diễn tập phục hồi vào đích tách biệt trước khi chuyển đổi.
