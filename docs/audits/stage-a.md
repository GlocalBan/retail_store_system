# Stage A RetailFlow

| Mã | Kết quả | Bằng chứng |
| --- | --- | --- |
| F-01 | PASS | [Backup và phục hồi](../../src/server/bll/systemService.js) kiểm tồn theo ngày xuất bản sao, giữ tài khoản lịch sử ở trạng thái khóa và quét hạn dùng theo ngày Việt Nam khi phục hồi. Hồi quy F-01 kiểm tra khóa ngoại và lô hết hạn. |
| F-02 | FIXED | [SalesService](../../src/server/bll/salesService.js) giữ phân bổ tiền trên dòng hóa đơn và phân phối phần lẻ trong sức chứa của từng dòng. Hồi quy F-02 bao phủ PRODUCT, CATEGORY, NEAR_EXPIRY, hoàn từng phần và hoàn toàn bộ. |
| F-03 | EDGE-CASE ADDED | Bộ lọc theo ngày trong [DAL](../../src/server/dal/) dùng ngày Việt Nam, gồm cả timestamp UTC qua mốc 17:00 và ngày lịch sử chỉ có YYYY-MM-DD. Hồi quy F-03 đối chiếu hóa đơn, phiếu mua và nhật ký qua nửa đêm. |
| F-04 | FIXED | [Kho](../../src/server/bll/warehouseService.js) và [truy vấn khóa tồn kiểm mù](../../src/server/dal/warehouseRepositories.js) giữ số sổ bị ẩn đến hết đếm lại và trong thời gian chờ duyệt phiếu mù. Hồi quy F-04 bao phủ phiếu trên 50 SKU, chi tiết, danh sách, báo cáo và cách ly lô thừa chưa rõ hạn. |
| F-05 | PASS | [SalesService](../../src/server/bll/salesService.js) và [truy vấn hóa đơn](../../src/server/dal/salesRepositories.js) giới hạn danh sách và tổng tiền của thu ngân theo ca mở của họ. Hồi quy F-05 đối chiếu người bán khác và ca đã chốt. |
| F-06 | FIXED | [StaffService](../../src/server/bll/staffService.js), [hồ sơ cá nhân](../../src/server/bll/authService.js) và [kiểm tra liên hệ](../../src/server/bll/staffContacts.js) tách thông tin quản trị khỏi vận hành, bắt đổi mật khẩu cấp mới/đặt lại và thu hồi JWT cũ. Hồi quy F-06 kiểm tra cả khi khách gửi cờ bỏ qua và khi sửa hồ sơ cá nhân. |
| F-07 | PASS | [Hoàn hàng](../../src/server/bll/salesService.js) dùng ca mở để ghi tiền thực chi. Hồi quy F-07 kiểm tra lỗi 409, số tiền ròng khi đã hoàn toàn bộ và chiết khấu/cấn điểm trong báo cáo danh mục. |
| F-08 | FIXED | [Middleware RBAC](../../src/server/middleware/rbac.js) nhận JWT qua Authorization Bearer, áp dụng TRUST_PROXY và khóa theo tài khoản. Hồi quy F-08 kiểm tra cookie bị từ chối trên đọc và ghi, Bearer hợp lệ và khóa qua nhiều địa chỉ IP. |
| F-09 | FIXED | [Xác thực](../../src/server/bll/security.js) dùng scrypt bất đồng bộ ở đường đăng nhập và đổi mật khẩu, [bộ điều hợp SQLite](../../src/server/dal/dbAdapter.js) đặt busy_timeout 5000 ms, [KPI khuyến mãi](../../src/server/dal/salesRepositories.js) và [KPI voucher](../../src/server/dal/retailOpsRepositories.js) tổng hợp trong SQL. |
| F-10 | FIXED | [Tab Voucher](../../src/features/promotions.js) hiển thị lượt dùng và số tiền đã giảm. Kiểm thử F-02 xác nhận cả hai tăng khi thanh toán và trở về giá trị cũ khi hoàn toàn bộ. |
| F-11 | FIXED | [Danh sách và chi tiết PO](../../src/features/purchases.js) chỉ đưa ra nút chốt ở NCCPhanHoi. [BLL kho](../../src/server/bll/warehouseService.js) kiểm tra trạng thái và lịch sử phản hồi trước khi ghi. |
| F-12 | FIXED | [API client](../../src/core/api.js) và [POS](../../src/features/pos.js) xóa khóa đơn tạm trước khi bỏ danh tính cục bộ. [Browser E2E](../../tests/browser.cjs) kiểm tra đăng xuất và JWT đã thu hồi, gồm cả làm sạch tổng quan khách hàng. |
| F-13 | PASS | [Hai dialog trong HTML](../../index.html), [hộp xác nhận](../../src/shared/ui.js) và [ma trận quyền điều hướng](../../src/domain/config.js) giữ tách biệt hộp xác nhận và modal nghiệp vụ. |
| F-14 | PASS | [HTML](../../index.html) tải phần giao diện đang dùng, [scanner](../../src/shared/scanner.js) tải ZXing khi cần và [HTTP server](../../server.js) phục vụ asset với ETag/Cache-Control. Hồi quy F-14 kiểm tra 304, [SCAN-01/02](../../tests/barcode-scanner.test.js) kiểm tra giải mã ảnh. |

Chạy `npm run test:audit` để xem các ca F-01 đến F-14 và `npm run test:browser` để kiểm tra luồng giao diện. [Bộ kiểm thử hồi quy Stage A](../../tests/audit-f01-f14-regression.test.js).
