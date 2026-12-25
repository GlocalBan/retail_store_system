# Changelog

## [Unreleased]

### Fixed

- (`RF221-REL-01`) Kịch bản lưu giữ GHCR (`scripts/release-retention.cjs` và `.github/workflows/cd.yml`) bổ sung cơ chế retry có giới hạn kèm linear backoff (`REQUIRE_PUBLISHED_RELEASE=true`, `RELEASE_CONFIRM_MAX_ATTEMPTS=6`, `RELEASE_CONFIRM_DELAY_MS=2000`) để chờ GitHub Release vừa tạo đồng bộ trên Releases List API, ghi log cấu trúc `RELEASE_CONFIRM_RETRY` / `RELEASE_CONFIRMED` / `RELEASE_NOT_CONFIRMED`, và fail-closed (mã thoát `1`, `0` lệnh `DELETE`) nếu vẫn chưa xác nhận được release ổn định (thiếu, `draft` hoặc `prerelease`).

## [2.2.1] - 2026-12-26

### Fixed

- (#64, PR #89, `RF221-AUD-01`) Bảo toàn trạng thái đối chiếu và thứ tự đồng bộ hàng chờ POS ngoại tuyến khi gặp lỗi tạm thời HTTP `503 DB_BUSY_RETRYABLE`, tra cứu mã thanh toán bằng transaction con (savepoint) trong `pgCheckoutService` khi đối chiếu phiếu ca đã chốt trên PostgreSQL tránh thanh toán trùng, và làm mới ngay `offlineOrders`, `apiState` (`loadPosData(true)`) cùng hộp thoại hàng chờ/biên lai đang mở ngay sau khi đồng bộ thành công một phần mà không kích hoạt đồng bộ lặp đệ quy.

### Changed

- Cập nhật phụ thuộc bảo trì đã merge trên `main`: `#67` (`prettier 3.10.3`) và `#68` (`lucide 1.95.0`).

## [2.2.0] - 2026-12-25

### Fixed

- (#62) Phục hồi bản sao ERP trên cả SQLite và PostgreSQL nay từ chối trước khi ghi đích (HTTP `400` `INVALID_BACKUP_INVARIANT`) nếu tồn tại số dư âm hoặc dòng thẻ kho `stock_movements` vi phạm `stock_before + delta = stock_after`, đồng thời bảo toàn độ chính xác số nguyên 64-bit (`int8::text` + `BigInt`) và bổ sung CLI ngoại tuyến `scripts/verify-backup-ledger.cjs`.
- (#56, `RF22-AUD-01`) Kịch bản lưu giữ GHCR (`scripts/release-retention.cjs`) bảo vệ mọi digest `@sha256:` được tham chiếu trong nội dung các GitHub Release giữ lại (cả khối `<!-- cd-verified-images:start/end -->` lẫn ghi chú thủ công, xử lý đúng nhãn gói đứng trước hoặc sau digest trên cùng một dòng nhiều digest theo dấu phân tách và tiền tố gói gắn trực tiếp, tách riêng cho ERP `retail_store_system` và Gateway `retail_store_system-gateway`, đồng thời bảo vệ phòng thủ trên cả hai gói khi digest trần hoặc ngữ cảnh mơ hồ) ngay cả khi không gắn tag và cũ hơn 24 giờ với lý do `KEPT_RELEASE_DIGEST`, bảo vệ toàn bộ manifest con OCI đa kiến trúc/lồng nhau, và kiểm tra lại nội dung release trực tiếp bằng cùng bộ phân tích ngay trước mỗi lệnh `DELETE`.
- (#62, `RF22-AUD-02`, `RF22-AUD-02-R4A`, `RF22-AUD-02-R4B`, `RF22-AUD-02-R5`, `RF22-AUD-02-R6`) Đồng bộ hóa 100% kiểm định cấu trúc và phạm vi chi nhánh giữa `POST /api/system/restore`, `pgBackupFormat.validate()`, `pgBackup.restore()` và CLI ngoại tuyến (`scripts/verify-backup-ledger.cjs`) qua các hàm dùng chung `isLegacySqliteV1Backup`, `normalizeLegacyBackupBranchId`, `getSqliteNormalizedBranchIds`, `validateSqliteBackupBranches` và `validatePostgresBackupBranches`: tự động phát hiện mọi cột khóa ngoại `branches(id)` qua `pragma_foreign_key_list` trên toàn bộ 56 bảng sao lưu (`branch_suppliers`, `registers`, `branch_inventory`, `stock_transfers.source_branch_id`/`destination_branch_id`, `b2b_purchase_terms`, `purchase_asns`, `supplier_invoices`, `three_way_matches`, `debit_notes`), toàn bộ `BRANCH_TABLES` (`stock_movements`, `product_batches`, `orders`, `returns`, `purchases`, `cashier_shifts`, …), `b2b_outbox_events`/`b2b_inbox_events`, cùng `users`/`supervisor_overrides`/`audit_logs` trên PostgreSQL (đủ 28/28 cột chi nhánh PostgreSQL — không bao giờ bỏ qua kiểm tra mồ côi khi `branches: []` trên PostgreSQL, từ chối mọi tham chiếu chi nhánh khác rỗng ngay trước giao dịch/`LOCK`/`CREATE`/`TRUNCATE` bằng HTTP `400` `INVALID_BACKUP_INVARIANT` và CLI `INVALID` mã thoát `1` trong khi vẫn cho phép `branches: []` khi toàn bộ 28 cột rỗng hoặc chỉ có `audit_logs.branch_id = null`), bắt buộc mã chi nhánh chuỗi hợp lệ thuộc danh mục đã chuẩn hóa trước khi vào `withBulkRestore()` hay giao dịch PostgreSQL (trả HTTP `400` `INVALID_BACKUP_INVARIANT` với 0 thay đổi đích / CLI `INVALID` mã thoát `1` trên cả `v1` và `v2+`), đồng bộ chuẩn hóa `branches`/`branch_suppliers` `'CN001' → 'CN01'` theo `normalizeBranchCatalog()` trên SQLite (từ chối `'CN001'` ngoài hai bảng này và trùng mã chi nhánh, giữ nguyên hành vi tự bảo đảm `'CN01'` khi `branches: []` trên SQLite), kiểm định chặt `digest` SHA-256 (PostgreSQL), `counts`, khóa trùng lặp, trường bắt buộc, tham chiếu mồ côi và số dư `CN01` trên `products.stock_qty`, giữ tương thích `retailflow-sqlite-v1` cho cột có `DEFAULT` (cấm `null`/rỗng/mồ côi) và trạng thái `INDETERMINATE` (mã thoát `0`/`2`).
- (#55, `RF22-AUD-03`) Thanh tiến độ trên ERP (`b2bLifecycleSteps`) và Cổng Nhà cung cấp (`orderStepper`) dùng danh sách ngữ nghĩa `<ol>`/`<li>`, nhãn trạng thái tiếng Việt `.sr-only` (`Đã hoàn thành`, `Đang thực hiện`, `Đã từ chối / Có lỗi`, `Chưa thực hiện`), đảm bảo tối đa một `aria-current="step"` trên mỗi thanh tiến độ (kể cả đơn `DangNhanHang` có `GRN` và `Hóa đơn` cùng đang thực hiện: chỉ bước chính `GRN` mang `aria-current="step"` trong khi cả hai vẫn giữ lớp `.active` và nhãn `.sr-only` `— Đang thực hiện`), đồng thời giữ biểu tượng trang trí ở `aria-hidden="true"`.
- (#62, `RF22-AUD-04`, `RF22-AUD-04-R4`) Xuất/phục hồi bản sao SQLite và PostgreSQL bảo toàn số nguyên 64-bit có dấu (`setReadBigInts(true)`, chuyển số trong phạm vi an toàn sang `Number`, ngoài phạm vi an toàn sang chuỗi thập phân chính xác, ràng buộc `BigInt` khi ghi), đồng thời đồng bộ 100% giữa `POST /api/system/restore` và CLI `scripts/verify-backup-ledger.cjs` qua nguồn kiểm định dùng chung `validateSqliteBackupColumns` + `normalizeSqliteRestoreIntValue` + `validateSqliteBackupConstraints` (kiểm thử giao dịch SQLite bộ nhớ `BEGIN … ROLLBACK` trên toàn bộ 56 bảng sao lưu) — thực thi đầy đủ 100% ràng buộc `INTEGER`, `NOT NULL`, `UNIQUE`, `PRIMARY KEY` và `CHECK` (bao gồm các số nguyên âm hoặc sai miền trên `orders`, `order_items`, `order_payments`, `returns`, `return_items`, `purchase_items`, `purchase_receipt_items`, `cashier_shifts`, `vouchers`, `promotions`, `supplier_payables`, `stock_transfer_items`, `batch_writeoff_items`, `products`, `suppliers`, …), từ chối trước khi ghi đích bằng HTTP `400` `INVALID_BACKUP_INVARIANT` (0 thay đổi đích) / CLI `INVALID` (mã thoát `1`), đảm bảo vòng khép kín `export -> restore -> export -> restore`.

### Security

- (#57) Gia cố bộ lọc SSRF webhook B2B chặn thêm các dải `64:ff9b::/96`, `64:ff9b:1::/48` (IPv6 NAT64), `2001:db8::/32` (tài liệu) và `198.18.0.0/15` (đo kiểm RFC 2544) trong khi vẫn giữ nguyên ngoại lệ `allowedOrigins` do quản trị viên cấu hình.

### Changed

- (#56) Workflow CD tạo hoặc đồng bộ GitHub Release kèm digest `@sha256:` bất biến của cả ảnh ERP và `retail_store_system-gateway` trước bước `retain-releases`, pin toàn bộ GitHub Actions theo commit SHA 40 ký tự, tách riêng `GITHUB_TOKEN` và `GHCR_RETENTION_TOKEN`/`GHCR_RETENTION_USERNAME` kèm chẩn đoán lỗi `AUTH_ERROR` an toàn (fail-closed, không rò rỉ bí mật).
- (#55) Hoàn thiện đánh bóng giao diện ERP và Cổng Nhà cung cấp (không CDN ngoài, giữ nguyên chống XSS và WCAG 2.2 AA trên `1440px`/`1024px`/`768px`, thẻ gợi ý nhập hàng đồng đều chiều cao, sắp xếp POS nội tuyến và trình bày tổng PO/ASN rõ ràng hơn trên cổng nhà cung cấp).

## [2.1.0] - 2026-12-14

### Bảo mật giao diện và phát hành

- Hiển thị nhãn bộ lọc (`filterSelect`), thông báo Notyf (`notify`) và trạng thái B2B chưa biết (`b2bStatus`) dưới dạng văn bản. Mã khuyến mãi, voucher và phiếu trả hàng trong tiêu đề xác nhận (`confirmation`) được mã hóa HTML trước khi hiển thị.
- Ảnh Supplier Gateway dùng cùng nhãn phiên bản OCI `org.opencontainers.image.version` với ảnh ERP.

### Wave 3 · Giao diện POS, Trung tâm B2B và chuẩn WCAG 2.2 AA

- Đồng bộ hệ thống design token cho ERP và Cổng nhà cung cấp đạt tương phản WCAG 2.2 AA, chuẩn hóa `:focus-visible`, `tabular-nums`, vùng thông báo `aria-live`, empty/loading skeleton và sửa tràn khung ở `1440px` / `1024px` / `768px`.
- Tăng tốc thu ngân POS với gợi ý phím tắt (`F2`, `Enter`, `F4`, `F8`, `Ctrl+K`), giữ focus quét mã, nhãn truy cập trên bộ đếm số lượng, khóa chống gửi lặp `Pending` và thông báo tiếng Việt rõ ràng khi gặp `503` / `409` / xung đột tồn kho mà vẫn giữ nguyên giỏ.
- Hợp nhất **Trung tâm B2B** gồm KPI hàng đợi, trạng thái mạch Circuit Breaker và xoay khóa ẩn bí mật, vòng đời đơn mua 6 bước, trạng thái `IN_PROGRESS`, gửi lại DLQ có ghi nhận lý do, cùng các luồng phân trang `>200` dòng, tạo PO nháp từ gợi ý nhập hàng, lịch sử thanh toán công nợ và xuất nhật ký CSV/JSON.
- Đại tu thẩm mỹ toàn bộ 8 bề mặt ERP và Cổng nhà cung cấp theo hệ thống **Modern Retail Precision** (`Deep Retail Teal`, `src/shared/icons.js` SVG logomark/line-icon/empty-state không phụ thuộc CDN, bỏ emoji thô): Sidebar Rail nhóm 4 khu vực kèm mobile drawer/scrim, Sticky 56px Command Bar, Dashboard bổ sung sparkline & thanh tổng quan SVG nội tuyến, POS Split-Screen khóa khung hình với chân giỏ cố định và chip tiền mặt VND nhanh, thẻ đối tác B2B + Stepper 6 bước ngang + đối chiếu 3 bên, thanh phân tích tuổi nợ AP Aging + timeline lịch sử chi, micro-bar tồn kho và Cổng nhà cung cấp đồng bộ 1:1.

### Wave 2B · Nhật ký, nhập hàng và bảo trì

- Tra cứu và xuất nhật ký theo chi nhánh trên cả hai hệ quản trị. Có thể lập phiếu nhập nháp từ gợi ý thiếu hàng hoặc lô cận hạn.
- Quản trị viên xem trước và dọn theo lô các phê duyệt tạm và token đã hết hạn. PostgreSQL kiểm tra SHA-256 của từng migration.
- CD kiểm tra ảnh đóng gói trước khi phát hành ERP và Gateway thành hai gói GHCR. Chính sách giữ phiên bản áp dụng riêng cho từng gói.

### Wave 2A · Nhà cung cấp và phục hồi PostgreSQL

- Khôi phục bản sao ERP v2.0.0 vào v2.1.0, giữ khóa kết nối tại đích và đặt lại số chứng từ trong cùng giao dịch.
- Tách hàng đợi theo đối tác, cho phép xoay khóa có thời hạn chuyển tiếp và ghi người gửi lại cùng lý do.
- PostgreSQL hỗ trợ thanh toán công nợ từng phần, xem lịch sử và chuyển chi nhánh nhân viên sau khi chốt ca.

### Bảo vệ API và xử lý khi hệ thống bận

- Giới hạn JSON ở 64 tầng, loại bỏ khóa nguyên mẫu và trả HTTP 413 khi vượt giới hạn, kể cả phục hồi dữ liệu.
- Kiểm tra giao thức và toàn bộ địa chỉ DNS trước khi gửi webhook B2B. Dùng đúng địa chỉ đã kiểm tra và chỉ cho phép ngoại lệ nội bộ theo cấu hình máy chủ.
- Phân trang danh sách bán hàng, kho và công nợ trên SQLite và PostgreSQL. Tham số không hợp lệ trả HTTP 400. Tính tổng phiếu mua, kiểm kho và hủy hàng trực tiếp trong SQL.
- Giới hạn thời gian chờ kết nối PostgreSQL và trả HTTP 503 `DB_BUSY_RETRYABLE` khi hết thời gian chờ. Xem [hợp đồng API](docs/api.md#giới-hạn-yêu-cầu-và-phân-trang).

### Changed

- Sau khi phát hành thành công, CD giữ ba bản ổn định mới nhất ngoài các mốc `vX.0.0` bất biến (X ≥ 1), giữ `latest` và hai bản dựng SHA gần nhất. Không xóa Git tag. Xem [quy trình quay lui](docs/pg-cutover-runbook.md#giữ-bản-phát-hành-và-quay-lui-image).

## [2.0.0] - 2026-12-13

### Fixed

- Image `standalone` và `supplier-gateway` phiên bản 2.0.0 chứa thư viện chạy và migration PostgreSQL. CI khởi động cả hai trên SQLite và PostgreSQL trước khi phát hành.
- Nhân viên kho có thể xuất và quản lý chi nhánh đích có thể nhận hàng theo đúng quyền tại từng nơi. Gửi lại cùng khóa ở quầy khác hoặc đổi nội dung trả 409. Lỗi trùng khóa PostgreSQL ngoài dự kiến trả 409 và ẩn chi tiết nội bộ.
- Các danh sách PostgreSQL lọc ngay trong SQL theo ngày Việt Nam, trạng thái, đối tượng và chuỗi tìm kiếm theo nghĩa đen. Tổng hợp giữ phạm vi chi nhánh hoặc ca. Migration 006 bổ sung chỉ mục hóa đơn theo chi nhánh và thời gian.
- Gateway giải phóng pool khi đóng trực tiếp. Kiểm tra AST chặn truy vấn trong nhánh bắt lỗi giao dịch thiếu savepoint. Runbook bổ sung bước đối soát ca đang mở trước migration 004.

### Added

- ERP PostgreSQL hỗ trợ đăng nhập, thu hồi phiên, đổi mật khẩu và các truy vấn cho POS, trả hàng, chuyển kho và GRN. Playwright kiểm tra giao diện và đối chiếu sổ trên hai kích thước màn hình.
- ERP và Gateway có `/healthz`, `/readyz`, nhật ký JSON và quy trình dừng có chờ. ADMIN theo dõi pool và outbox qua `/api/system/runtime-metrics`. Migration ERP 006 yêu cầu DBA chuẩn bị `pg_trgm` trên cụm cũ.
- Khi gặp `503 DB_BUSY_RETRYABLE`, POS giữ giỏ và khóa thanh toán để thử lại, tránh tạo thêm phiếu ngoại tuyến.

- Sprint 5 hoàn tất phạm vi chuyển dữ liệu của #9. CLI `migrate:sqlite-to-pg` kiểm tra cặp SQLite, chuyển 64 bảng ERP và 7 bảng Gateway, đối chiếu SHA-256 và tổng sổ sau ghi. [Quy trình vận hành](docs/pg-cutover-runbook.md) nêu điều kiện chuyển API, phát lại sự kiện và quay về SQLite.
- Bộ kiểm tra PostgreSQL bổ sung tải đồng thời với hai worker, phản hồi RF-09 khi hết lượt chờ khóa, phục hồi lệch mốc hai chiều và diễn tập chuyển đổi bằng dữ liệu tạm. SQLite vẫn là mặc định.

- Wave 4B của #9 cho phép quản trị viên sao lưu và phục hồi 64 bảng ERP PostgreSQL. API kiểm tra SHA-256, giữ thông tin đăng nhập tại đích và khôi phục bộ đếm hóa đơn, ca, trả hàng, điều chuyển, nhập kho và công nợ trong cùng giao dịch.

- Wave 4A của #9 hỗ trợ gửi PO và nhận phản hồi, ASN, hóa đơn và credit qua Supplier Gateway trên PostgreSQL. ERP và Gateway dùng hai database riêng. Worker thu hồi lượt gửi hết hạn, chống ghi trùng và giữ thứ tự sự kiện theo PO.

- Wave 3B của #9 hỗ trợ lập và duyệt trả hàng, điều chuyển giữa chi nhánh và nhận hàng theo PO trên PostgreSQL. Hoàn tiền mặt gắn với ca chi, hoàn tồn theo lô gốc, và duyệt GRN ghi tồn cùng công nợ trong một giao dịch.
- Wave 3A của #9 bổ sung ca thu ngân, thu chi két, duyệt bằng PIN, thanh toán POS và đối chiếu phiếu offline trên PostgreSQL. Mỗi giao dịch ghi đồng thời hóa đơn, thanh toán, tồn lô và điểm. Phiếu tiền mặt bán trong ca đã chốt cần quản lý khác duyệt để ghi một bút toán bổ sung.

- Sprint 2 của #9 bổ sung migration PostgreSQL, phân quyền theo chi nhánh và các GET danh mục, lô, thẻ kho dùng JWT. Tìm kiếm trên các GET này coi `%`, `_` và dấu gạch chéo ngược trong từ khóa là ký tự thường.

- Thêm adapter SQLite/PostgreSQL bất đồng bộ và kiểm thử PostgreSQL trên volume tạm với hai tài khoản riêng cho ERP và Gateway. Ứng dụng bán lẻ tiếp tục chạy SQLite.

- Bổ sung luồng B2B hai chiều theo chi nhánh để gửi PO đã ký, xử lý nhiều ASN, QC, GRN, đối chiếu hóa đơn và đồng bộ debit/credit note qua Supplier Gateway có SQLite riêng.
- Bổ sung sổ inbox/outbox, gửi lại có backoff, hàng lỗi cần xử lý và màn hình theo dõi. Backup/restore ERP bảo toàn chứng từ và kiểm tra liên kết chi nhánh B2B.
- Bổ sung Docker Compose cho ERP và Gateway với hai volume, kiểm tra SQLite và worker, shutdown có checkpoint WAL. Image mặc định vẫn phục vụ ERP ở cổng 3000.

- Repository guidance for planning, implementing and independently reviewing multi-store changes with Codex Business and Antigravity Pro. The [handoff procedure](docs/dual-agent-workflow.md) records the writer, verification evidence and outstanding findings.

### Changed

- Khi khởi động SQLite, hệ thống gộp tạo lược đồ, nâng cấp và chuẩn hóa chi nhánh vào một giao dịch để giảm số lần đồng bộ WAL trên ổ đĩa chậm.

- Tách stack Docker mặc định thành Nginx, API Node.js và dịch vụ kiểm tra, sao lưu SQLite. Supplier Gateway dùng profile `b2b`. CD phát hành target `standalone` ở cổng 3000.

### Fixed

- Trả lỗi tạm thời `503 DB_BUSY_RETRYABLE` và `Retry-After` khi SQLite bận để POS có thể gửi lại cùng khóa giao dịch.
- Kiểm tra `page` và `limit` của nhật ký audit trước khi truy vấn SQLite. Đầu vào không hợp lệ trả `400`.
- Scoped expiry sweeps to one branch and made lot, stock and ledger updates atomic.
- Reconciled expiring lots in every branch before exporting a backup.
- Kept offline orders reserved against the cached catalog until a server refresh includes them.
- Excluded other registers' card sales from live and closed cashier shifts.
- Added manager-approved offline cash reconciliation with supplemental entries on the original closed shift and automatic continuation of the outbox.
- Used one dispatch-time carrying cost for both ends of new inter-branch transfers.
- Deducted previously recovered loyalty value when settling a partial return.
- Valued sellable returns using the original sale cost and kept expired returns out of sellable return COGS.
- Recorded the expiry sweep before posting a returned lot on the stock card.
- Assigned device-specific offline receipt numbers so independent registers can restart sequence 000001.
- Reported offline sales on the recorded Vietnamese sale day while preserving their server posting time.

### Security

- Chạy Nginx frontend dưới UID riêng với root filesystem chỉ đọc, cổng nội bộ không đặc quyền và không giữ Linux capability.
- Bỏ toàn bộ capability của backend Compose và giới hạn capability của dịch vụ SQLite cho bước chuẩn bị volume và hạ UID/GID.
- Chạy kiểm tra Compose ba tầng trong CI và trước khi CD phát hành, pin GitHub Actions theo commit SHA và giới hạn checkout giữ thông tin xác thực cho job đồng bộ tạo PR.
- Production dùng CLI để cấp quản trị viên đầu tiên, bỏ seed tài khoản và giao dịch demo, đồng thời từ chối placeholder JWT và khóa lặp đơn giản.
- Luồng đồng bộ nguồn chạy thủ công với `upstream_sha` gồm đúng 40 ký tự hex viết thường. Workflow mở PR từ nhánh đồng bộ riêng và dừng khi nhánh đích thiếu bảo vệ.
- Màn hình đăng nhập chỉ hiển thị thông tin đăng nhập mẫu khi cấu hình API đặt `demoMode: true`.
- Added project-scoped Codex sandbox, approval and shell environment defaults for trusted workspaces. See the [runtime configuration](.codex/config.toml).
