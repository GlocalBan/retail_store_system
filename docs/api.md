# Retail HTTP API

The [router](../src/server/routes/api.js) and [browser client](../src/core/api.js) define the live contract. The table covers representative workflows. Read the corresponding route for its complete field set and permission checks.

## Request scope and responses

Public endpoints include `GET /api/health` and `GET /api/store-config`. Protected requests use bearer authentication. [Middleware](../src/server/middleware/rbac.js) resolves the caller and permissions. `X-Branch-Id` and `X-Register-Id` request a scope that [BranchService](../src/server/bll/branchService.js) validates. `GET /api/branch-context` returns the active selection and available choices.

| Operation | Method and path | Contract detail |
|---|---|---|
| Catalog | `GET /api/products`, `GET /api/products/{id}` | Sellable balances reflect branch context. Actor permissions and blind-count state affect visible fields. |
| Discount preview | `POST /api/promotions/validate`, `POST /api/vouchers/validate` | Promotion validation accepts cart items. Voucher validation takes a subtotal and optional customer. Checkout resolves the authoritative basket. |
| Sale and receipt | `POST /api/pos/checkout`, `GET /api/orders/{id}` | Submit `items` with product and quantity, and a single tender or a `payments` array. Send the original `Idempotency-Key` on retry. Offline replay can supply the original UTC capture time as `offlineSoldAt`. Responses expose the business timestamp in `soldAt` and the server posting timestamp in `createdAt`. A new order returns 201 with `item`. An accepted replay returns 200 with `item` and `idempotentReplay`. |
| Shifts | `POST /api/shifts/open`, `GET /api/shifts/current`, `POST /api/shifts/{id}/close` | Opening supplies `openingCash`. Closing supplies `actualCash` and a note when a discrepancy requires one. Open cash figures are masked for the cashier. |
| Offline cash reconciliation | `POST /api/pos/offline-reconcile`, `GET /api/shifts` | Submit `checkout` with the original receipt, sale time and quote, the original `Idempotency-Key` header, and `approval` with `supervisorUsername`, `pin` and `reason`. The closed shift exposes the resulting `offlineAdjustments`. |
| Customer return | `POST /api/returns`, `POST /api/returns/{id}/approve` | Create against an original order and product quantities. Approval settles inventory, points and the refund transactionally. |
| Purchasing | `POST /api/purchases`, `POST /api/purchases/{id}/confirm`, `POST /api/grns`, `POST /api/grns/{id}/confirm` | Direct confirmation and receiving against an agreed PO are distinct paths. Verify outstanding quantities before posting. |
| Supplier settlement | `GET /api/payables`, `POST /api/payables/{id}/pay` | A valid new payment reduces the balance. A reused nonempty payment reference on an otherwise payable balance yields 409. |
| Transfers | `POST /api/stock-transfers`, `POST /api/stock-transfers/{id}/dispatch`, `POST /api/stock-transfers/{id}/receive` | Create with `destinationBranchId` and item quantities. Dispatch from source. A different actor records actual counts in the destination branch. New dispatch details include the source valuation in `carrying_unit_cost`. |
| Counts and disposals | `POST /api/stock-audits`, `POST /api/stock-audits/{id}/approve`, `POST /api/writeoffs/{id}/approve` | Approval posts the inventory change. Count/recount and disposal creation have their own routes. |
| Reporting | `GET /api/reports/sales`, `GET /api/reports/inventory` | Sales accepts `fromDate`, `toDate`, `categoryCode` and `groupBy`. Inventory valuation depends on permissions. |

Expected error statuses include 400 for invalid quantities or insufficient POS stock, 401 for an invalid session, 403 for a denied action, 404 for missing records and 409 for conflicting state. A new cash sale without a current shift returns 409 with code `OPEN_SHIFT_REQUIRED`. Use the returned `error.code` and `error.message` for UI handling. [Business errors](../src/server/bll/errors.js) · [Checkout and returns](../src/server/bll/salesService.js)

Khi chốt đơn hoặc đồng bộ POS offline, có thể gửi khóa qua header `Idempotency-Key` hoặc trường `idempotencyKey` của nội dung thanh toán. Với `/api/pos/offline-reconcile`, trường này nằm trong `checkout`. Máy chủ bỏ khoảng trắng đầu cuối và bỏ qua giá trị rỗng. Hai giá trị khác nhau trả `409 IDEMPOTENCY_KEY_MISMATCH` trước khi ghi dữ liệu hoặc kiểm tra PIN đối chiếu. Máy chủ dùng tối đa 128 ký tự của khóa hợp lệ. Dùng lại cùng khóa cho giao dịch cũ để nhận lại đúng hóa đơn. Cùng khóa với nội dung xung đột trả `409 IDEMPOTENCY_KEY_CONFLICT`.

Offline replay uses the checkout route with a provisional receipt identifier and quote. A stored conflict can suspend later queued orders. [Multi-store/offline tests](../tests/stage-c-multistore-offline.test.js) · [Domain rules](domain-rules.md)

Khi tranh chấp khóa SQLite làm yêu cầu thất bại, API trả `503 Service Unavailable` với header `Retry-After: 1`, mã `DB_BUSY_RETRYABLE` và `error.retryable: true`. Đợi ít nhất một giây trước khi thử lại. Với thao tác ghi hỗ trợ idempotency, gửi lại cùng nội dung và `Idempotency-Key` ban đầu.

## Nhật ký, phiếu nháp và bảo trì

Máy chủ xác minh chi nhánh trong `X-Branch-Id` và quầy đang hoạt động. Cả hai hệ quản trị dùng các hợp đồng sau.

- `GET /api/audit-logs` dành cho `ADMIN` hoặc `MANAGER` có `AUDIT_LOG_VIEW`. Lọc theo `search`, `actor` (tên đăng nhập), `action`, `entityType`, `entityId`, `fromDate` và `toDate` (YYYY-MM-DD, gồm hai đầu, UTC+7). Kết quả gồm `items`, `total`, `page`, `limit`, `totalPages` và `actions` của chi nhánh. Nhật ký chưa xác định chi nhánh được giữ riêng.
- `GET /api/audit-logs/export?format=csv|json` dùng cùng quyền và bộ lọc. Mặc định JSON, tối đa 100 dòng mỗi lần, tổng số dòng trong `X-Total-Count`. CSV thêm dấu nháy đơn trước ô có nguy cơ thành công thức. API xuất và danh sách PostgreSQL yêu cầu `limit` từ 1 đến 100, `page` từ 1 hoặc `offset` từ 0, đều là số nguyên và không lặp. Mặc định 15 dòng cho danh sách, 100 dòng cho xuất. Tham số phân trang sai trả `400`.
- `POST /api/purchases/from-restock` cho `ADMIN` hoặc `MANAGER` có `PURCHASE_CREATE`. Ví dụ `{"supplierId":"NCC003","items":[{"productId":"SP006","qty":2,"expiryDate":"2099-11-30"}]}`. Chọn 1–100 dòng cùng nhà cung cấp, số lượng nguyên dương, hạn dùng tương lai nếu mặt hàng quản lý hạn. Máy chủ kiểm tra gợi ý hoặc lô cận hạn và tính đơn giá từ giá vốn. Trả `201` với `item.status=Draft`. Sai dòng trả `400`, sai quyền hoặc chi nhánh trả `403`, thiếu liên kết nhà cung cấp trả `404`. Phiếu vẫn cần duyệt, gửi và kiểm nhận riêng.
- `POST /api/system/housekeeping` chỉ cho `ADMIN`. Gửi `{}` để xem trước hoặc `{"dryRun":false,"batchLimit":50}` để dọn. Giới hạn chung 1–200, mặc định 50. Trả `expired`, `deleted` theo bảng và `counts` của nhật ký, inbox, outbox trong chi nhánh. Chỉ xóa phê duyệt tạm hết hạn của chi nhánh rồi đến token thu hồi hết hạn toàn hệ thống.

Riêng danh sách SQLite, `GET /api/audit-logs` nhận `page` và `limit` là số nguyên thập phân. Giá trị vắng, rỗng hoặc bằng `0` dùng mặc định tương ứng là `1` và `15`. Số nguyên âm được đưa về `1`, còn `limit` tối đa là `100`. Giá trị sai định dạng hoặc vị trí trang vượt phạm vi số nguyên an toàn trả `400 INVALID_AUDIT_PAGINATION`.

## Giới hạn yêu cầu và phân trang

- Các danh sách `orders`, `returns`, `customers`, `promotions`, `vouchers`, `stock-transfers`, `grns`, `purchases`, `supplier-returns`, `payables`, `stock-audits` và `writeoffs` nhận `limit` từ 1 đến 200 (mặc định 200). Ca bán hàng mặc định 30, tối đa 200. Thẻ kho mặc định 15, tối đa 100. Để đọc tiếp, tăng `offset` theo số dòng mỗi trang hoặc dùng `page` bắt đầu từ 1.
- Chỉ nhận số nguyên thập phân an toàn, `offset` không âm. Tham số trùng, vượt giới hạn hoặc dùng cả `page` và `offset` trả `400 INVALID_PAGINATION`. Ví dụ `GET /api/orders?limit=50&offset=50`. Tổng hóa đơn theo phạm vi được phép không phụ thuộc trang. Tổng số dư tín dụng nhà cung cấp được tính độc lập với trang.
- Trình đọc JSON của ERP giới hạn 2 MiB, phục hồi 10 MiB và webhook B2B 512 KiB. Vượt dung lượng trả 413. Độ sâu trên 64 tầng trả 400. Các khóa `__proto__`, `prototype`, `constructor` bị loại khỏi đối tượng.
- Pool PostgreSQL do ứng dụng tạo dùng `PG_ACQUIRE_TIMEOUT_MS` từ 1 đến 60000 ms, mặc định 5000 ms. Hết thời gian chờ trả `503 DB_BUSY_RETRYABLE`. Khi thử lại giao dịch, giữ nguyên khóa idempotency và nội dung.

## Tích hợp nhà cung cấp B2B

Webhook gửi ra ngoài dùng HTTPS. Máy chủ kiểm tra tất cả địa chỉ DNS, kết nối đến địa chỉ đã kiểm tra và giữ nguyên tên máy chủ khi xác minh TLS. Không theo chuyển hướng. Ngoại lệ nội bộ do người vận hành đặt bằng `B2B_ALLOWED_INTERNAL_ORIGINS` (danh sách origin chính xác, cách nhau bằng dấu phẩy). Compose đặt riêng `http://supplier-gateway:4174` cho ERP và `http://backend:3000` cho Gateway. Chỉ dùng ngoại lệ trên mạng tin cậy.

| Dịch vụ | API | Dữ liệu và quyền |
| --- | --- | --- |
| Cả hai | `POST /api/b2b/webhooks` | Envelope 1.0 gồm `eventId`, `eventType`, `correlationId`, `occurredAt`, `producer`, `partnerId` và `payload.branchId`. Header gồm `X-B2B-Event-Id`, `X-Idempotency-Key`, `X-Correlation-Id`, `X-B2B-Timestamp`, `X-B2B-Partner-Id` và `X-B2B-Signature`. Khóa idempotency bằng event ID. |
| ERP | `GET/PUT /api/b2b/suppliers/{id}/terms` | Quyền quản lý NCC, sửa do quản lý trụ sở. Gửi mã đối tác, URL đã cấu hình, hạn dùng, thời gian giao, dung sai và tùy chọn `catalog` gồm `productId`, `minOrderQty`, `unitCost`. Giữ kỳ hạn công nợ qua API NCC hiện có. |
| ERP | `GET /api/purchases/{id}`, `POST /api/grns` | PO trả thêm ASN và trạng thái đối chiếu. GRN B2B nhận `asnNo` cùng `items` gồm `asnLineNo`, `receivedQty`, `rejectedQty`, `qcNote` và `qcOverride`. Số lượng nhận cộng từ chối phải bằng lượng gửi ở mỗi dòng. |
| ERP | `POST /api/payables/{id}/pay` | Quyền công nợ. Công nợ B2B đang giữ hoặc tranh chấp trả `409 MATCH_VARIANCE_HOLD`. |
| Gateway | `POST /api/auth/login`, `POST /api/auth/logout` | Đăng nhập bằng `password`. API thao tác dùng bearer token của Gateway. |
| Gateway | `GET /api/orders`, `GET /api/orders/{branchId}/{purchaseId}` | Danh sách và chi tiết PO gồm lịch sử ASN, hóa đơn, GRN, debit note. |
| Gateway | `POST /api/orders/{branchId}/{purchaseId}/{respond,asns,invoices,claims}` | Phản hồi PO theo phiên bản, khai ASN, nộp hóa đơn gắn ASN, xử lý debit note. Trả `202` kèm `eventId` sau khi ghi vào outbox. |
| Cả hai | `GET /api/b2b/outbox`, `POST /api/b2b/outbox/{eventId}/replay` | ERP giới hạn theo chi nhánh và quyền mua/duyệt. Gateway giới hạn theo phiên vận hành của đối tác. Gửi lại mục `DEAD_LETTER` giữ nguyên event ID. |

### Hồ sơ kết nối và gửi lại

Trên ERP, `ADMIN` trụ sở hoặc `MANAGER` trụ sở có `SUPPLIER_MANAGE` dùng `PUT /api/b2b/connections/{supplierCode}`. Mã này khớp `partnerId` trong điều khoản NCC. Gateway dùng phiên vận hành và chỉ nhận mã đối tác của chính nó. Gửi đầy đủ `endpointUrl`, `enabled`, `activeKeyId`, `activeSecret` (32–512 byte). Khi đổi khóa, cấu hình bên nhận trước với cả `graceKeyId`, `graceSecret`, `graceExpiresAt` (ISO có múi giờ). Sau khi chuyển bên gửi, bỏ bộ ba này hoặc chờ hết hạn. Không trả hai khóa bí mật. Chỉ dùng biến môi trường khi đối tác chưa có hồ sơ. Hồ sơ bị tắt chặn gửi và nhận.

`GET /api/b2b/connections` và `GET /api/b2b/status` trên ERP trả `items` gồm cấu hình công khai và số lượng `queue`, `deadLetter`, `delivered` của chi nhánh. Mặc định `timeoutMs=4000`, `maxConcurrency=1`, `failureThreshold=3`, `cooldownMs=30000`. Mỗi worker duy trì mạch riêng cho mỗi hồ sơ. Khi `OPEN`, worker chờ hết thời gian nghỉ trước khi thử một sự kiện ở `HALF_OPEN`. Thành công đưa mạch về `CLOSED`. Thời gian thử lại bằng 80–100% thời gian lùi theo cấp số nhân. Gửi lại nhận `reason` tối đa 300 ký tự, mặc định “Gửi lại thủ công”. Thiếu quyền trả `403`, sai trạng thái trả `409`.

Mỗi lần gửi có `X-B2B-Delivery-Id` mới. Với hồ sơ có `X-B2B-Key-Id`, ký `timestamp.keyId.deliveryId.` nối với byte thân gốc. Khóa không biết hoặc hết hạn trả `401`. Khi thiếu mã khóa, chỉ thử khóa chính với giao thức cũ. Chữ ký có dạng `sha256=<hex>` của HMAC SHA-256 trên chuỗi timestamp, dấu chấm và byte thân yêu cầu gốc. Cửa sổ thời gian ±300 giây. Nội dung trùng được xác nhận `200` kèm `duplicate: true`. Cùng khóa với nội dung khác trả `409`. Chữ ký sai hoặc timestamp quá hạn trả `401`. [Giao thức](../src/server/b2b/protocol.js)

## Phiên và vận hành trên PostgreSQL

Đăng nhập ERP qua `POST /api/auth/login`. Trình duyệt nhận token và phạm vi chi nhánh từ máy chủ. `GET /api/auth/me` đọc phiên, `PATCH /api/auth/me` cập nhật hồ sơ. `POST /api/auth/change-password` vô hiệu hóa phiên cũ. `POST /api/auth/logout` thu hồi token hiện tại, dùng lại token sẽ nhận 401. Đăng nhập sai liên tiếp có thể nhận 429.

| GET | Hợp đồng |
|---|---|
| `/healthz` | ERP và Gateway trả 200 khi tiến trình còn phục vụ |
| `/readyz` | 200 khi các phụ thuộc sẵn sàng, 503 khi có lỗi hoặc đang dừng |
| `/api/health` | Giữ hợp đồng cũ cho Compose |
| `/api/system/runtime-metrics` | ADMIN của ERP xem pool, bộ nhớ, thời gian chạy và outbox theo chi nhánh. Thu ngân nhận 403 |

Dùng `X-Request-Id` để tra nhật ký JSON. Các GET mới trong `/api/` gồm `customers`, `promotions`, `vouchers`, `orders`, `returns`, `stock-transfers`, `stock-audits`, `writeoffs`, `purchases`, `restock-suggestions`, `grns`, `payables`, `supplier-returns` và `product-images`. Thu ngân xem hóa đơn của ca đang mở tại quầy hiện tại. POS dùng `activeOnly=true` khi lấy ưu đãi.

## GET trên PostgreSQL trong Sprint 2

Các đường dẫn được hỗ trợ gồm `/api/products`, `/api/products/:id`, `/api/categories`, `/api/units`, `/api/suppliers`, `/api/suppliers/:id/history`, `/api/batches`, `/api/batches/near-expiry` và `/api/stock-movements`. Máy chủ kiểm tra Bearer JWT, hiệu lực tài khoản, quyền đọc, chi nhánh và quầy. Từ khóa tìm theo nghĩa đen, kể cả ký tự phần trăm và gạch dưới. Ngày lọc thẻ kho tính theo giờ Việt Nam. Giá vốn PostgreSQL có phần lẻ được trả dạng chuỗi thập phân để bảo toàn độ chính xác. [Kiểm thử HTTP hai engine](../tests/pg-sprint2-runtime.test.js)

## Ghi POS trên PostgreSQL trong Wave 3A

Với JWT đã cấp, thu ngân có thể mở ca, đọc ca hiện tại, liệt kê hoặc chốt ca và ghi thu chi két qua `/api/shifts`. Hai route `/api/promotions/validate` và `/api/vouchers/validate` dùng cùng bộ tính với SQLite. `POST /api/pos/checkout` và `POST /api/orders` trả 201 khi tạo hóa đơn. Cùng thu ngân, chi nhánh, quầy, khóa và nội dung nhận lại phản hồi đã lưu với HTTP 200. Khóa trong header khác khóa trong body sau khi bỏ khoảng trắng trả 409 trước khi xác minh PIN. Khi hết lượt thử vì tranh chấp khóa, API trả 503 `DB_BUSY_RETRYABLE` và `Retry-After: 1`.

Khi chưa mở ca mới, phiếu ngoại tuyến hợp lệ có thu tiền mặt thuộc ca đã chốt của đúng chi nhánh, quầy và thu ngân nhận `409 OFFLINE_SHIFT_CONFLICT` khi đồng bộ. Thời điểm bán phải nằm trong ca gốc. Phản hồi này chưa ghi đơn. Thu ngân có thể yêu cầu quản lý đối chiếu ngay.

`POST /api/pos/offline-reconcile` nhận `checkout` và `approval`. Quản lý khác thu ngân xác nhận phiếu bằng PIN. Với thanh toán kết hợp, chỉ phần tiền mặt được ghi bổ sung vào `offlineAdjustments`. Ca giữ nguyên số tiền thực đếm và chênh lệch đã chốt. [Bộ định tuyến](../src/server/routes/pgPosApi.js)

## Ghi nghiệp vụ kho và trả hàng trên PostgreSQL trong Wave 3B

Các lệnh POST gồm `/api/returns`, `/api/returns/:id/approve`, `/api/returns/:id/reject`, `/api/stock-transfers`, `/api/stock-transfers/:id/dispatch`, `/api/stock-transfers/:id/receive`, `/api/grns` và `/api/grns/:id/confirm`. Lệnh lập trả 201, lệnh xử lý trả 200. Khi có `Idempotency-Key`, yêu cầu lặp lại trong cùng tài khoản, chi nhánh và quầy trả 200 cùng kết quả đã lưu. Dùng lại khóa với nội dung khác trả 409.

Phê duyệt trả hàng và GRN do người khác thực hiện. Điều chuyển yêu cầu quyền ở cả hai chi nhánh và đổi chi nhánh đang thao tác giữa bước xuất và nhận. [Bộ định tuyến](../src/server/routes/pgOperationsApi.js)

## B2B trên PostgreSQL trong Wave 4A

ERP hỗ trợ các route webhook, điều khoản, outbox và phát lại ở bảng B2B, cùng `POST /api/purchases`, `GET /api/purchases/{id}` và `POST /api/purchases/{id}/{send,counter,agree,cancel}`. GRN cho PO liên kết đối tác cần cấu hình B2B và ASN hợp lệ. Công nợ được đối chiếu khi duyệt GRN hoặc khi nhận hóa đơn hay credit đến sau. API chi tiền NCC vẫn dùng SQLite. [Router ERP](../src/server/routes/pgB2bApi.js)

Gateway hỗ trợ các route trong bảng B2B trên cả hai engine. Header `X-B2B-Nonce` mang mã sự kiện đã ký trong thân yêu cầu, giữ nguyên khi thử lại. Bên nhận vẫn chấp nhận phiên bản 1.0 với các header bắt buộc cũ. [Kiểm thử hai dịch vụ](../tests/pg-sprint4-b2b-runtime.test.js)

## Thanh toán và phân công nhân viên

- `GET /api/payables/{id}` trả `item.payments`. Danh sách trả `summary.overdueCount` theo ngày Việt Nam. `POST /api/payables/{id}/pay` nhận `amount` nguyên dương theo đồng, tùy chọn `paymentMethod`, `paymentRef`, `note`. Quá dư nợ trả `400`. Trùng tham chiếu đã bỏ khoảng trắng đầu cuối, không phân biệt hoa thường, trả `409`.
- `PATCH /api/staff/{id}/branch` yêu cầu quản trị trụ sở có `STAFF_MANAGE`. Gửi `branchId` và `isHq` (mặc định `false`). Thành công trả `200` và vô hiệu phiên cũ. Tự đổi phạm vi hoặc cấp quyền trụ sở sai vai trò trả `403`, ca đang mở trả `409`, chi nhánh không hoạt động hoặc nhân viên không tồn tại trả `404`.

## Sao lưu ERP PostgreSQL

Cả hai endpoint yêu cầu JWT hợp lệ, vai trò `ADMIN` và quyền `BACKUP_MANAGE`. Thiếu quyền trả `403`. Tệp của từng engine có phiên bản riêng.

| Yêu cầu | Kết quả |
|---|---|
| `GET /api/system/backup` | `200` với `formatVersion=2`, `schemaVersion=v2.1.0`, `exportedAt`, `exportedBy`, `storeConfig`, `userStubs`, `counts`, `data` và `digest` SHA-256 trên JSON sắp khóa đệ quy, bỏ trường digest ngoài cùng |
| `POST /api/system/restore` | Gửi nguyên bản JSON, tối đa 10 MiB. `200` trả `counts`, `totalRows`, `storeConfig`, `restoredAt`. Sai phiên bản, digest hoặc khóa ngoại trả `400`. Bảng đang bị khóa hoặc worker còn lượt gửi hiệu lực trả `409` |

SHA-256 giúp phát hiện thay đổi tệp. Chỉ phục hồi bản sao từ nguồn tin cậy vì người sửa tệp có thể tính lại digest. Tệp chứa dữ liệu cá nhân và sổ giao dịch. Lưu trữ có kiểm soát truy cập và mã hóa. Mật khẩu và PIN không được xuất. [Kiểm thử hợp đồng](../tests/pg-sprint4-backup-runtime.test.js)
