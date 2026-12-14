# Changelog

## [Unreleased]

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
