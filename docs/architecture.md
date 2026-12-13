# RetailFlow architecture

RetailFlow ERP phục vụ POS, kho, mua hàng, cổng NCC nội bộ và báo cáo từ một tiến trình Node.js. Thành phần Supplier Gateway chạy riêng khi triển khai B2B. Mỗi dịch vụ có SQLite riêng. Trong ERP, chi nhánh xác định phạm vi nghiệp vụ và quầy xác định két thu ngân.

## Phạm vi dữ liệu và phát hành

[API nhật ký](../src/server/routes/auditApi.js) và [dịch vụ bảo trì](../src/server/bll/housekeeping.js) dùng chung hợp đồng SQLite và PostgreSQL. PostgreSQL đọc danh sách và tổng số trong một snapshot của chi nhánh. Dòng nhật ký cũ thiếu chi nhánh chỉ phục vụ đối chiếu quản trị hoặc phát lại giao dịch đã xác minh đúng phạm vi. [Dịch vụ kho](../src/server/bll/warehouseService.js) đưa gợi ý qua quy trình tạo phiếu nháp hiện có. Tồn kho, công nợ và outbox giữ nguyên khi tạo nháp.

CD chạy [kiểm tra ảnh đóng gói](../scripts/verify-release-images.cjs) trên cả hai hệ quản trị, không gắn mã nguồn từ máy chủ. Hai target `standalone` và `supplier-gateway` có cùng tag phiên bản và SHA, mỗi ảnh có digest riêng.

## Trao đổi B2B

```mermaid
sequenceDiagram
    participant E as RetailFlow ERP
    participant G as Supplier Gateway
    E->>E: Phát hành PO và ghi outbox
    E->>G: PO_DISPATCHED qua webhook HMAC
    G->>E: Xác nhận, đề xuất lại hoặc từ chối
    E->>G: PO_REVISION_ACCEPTED
    G->>E: ASN và hóa đơn theo chuyến
    E->>E: QC, duyệt GRN, ghi tồn và công nợ, đối chiếu
    E->>G: GRN_RECEIVED và debit note khi có sai lệch
    G->>E: Chấp nhận credit hoặc tranh chấp
```

ERP lưu sổ tồn, giá vốn và công nợ. Gateway lưu bản sao thương mại của PO và các chứng từ do NCC phát hành hoặc xử lý. Một deployment Gateway xác thực một mã đối tác. Hai bên giữ cùng mã chi nhánh, phiên bản PO và mã liên kết. Bên nhận ghi inbox và nghiệp vụ trong một giao dịch SQLite. Bên gửi ghi outbox cùng giao dịch nghiệp vụ và thực hiện HTTP sau khi commit. Sự kiện lỗi hết lượt thử giữ thứ tự xử lý trong cùng PO cho tới khi được gửi lại. [Giao vận](../src/server/b2b/transport.js) · [Gateway](../services/supplier-gateway/server.js)

Profile Compose `b2b` thêm Gateway lên mạng `retailflow-web` và dùng volume SQLite riêng. ERP và Gateway chạy bằng `node`, kiểm tra SQLite và worker. Khi dừng, hai tiến trình kết thúc HTTP, chờ worker và checkpoint WAL. Kiểm thử profile bằng `node scripts/verify-b2b-compose.cjs`. [Compose](../docker-compose.yml)

## Triển khai Docker

Stack mặc định gồm Nginx `frontend` ở host 8080, Node.js `backend` ở cổng nội bộ 3000 và dịch vụ `db` kiểm tra, sao lưu SQLite. Nginx phục vụ tài nguyên trình duyệt và chuyển `/api/` sang backend. Health của frontend đi qua cùng upstream để Docker đợi API sẵn sàng sau restart. SQLite nhúng trong backend mở volume `retailflow_db_data`, còn `db` sao lưu volume đó vào `retailflow_db_backups`. Mạng nội bộ `retailflow-net` nối backend và dịch vụ sao lưu. [Nginx](../docker/frontend/nginx.conf) · [Quản lý SQLite](../docker/db/entrypoint.sh)

Nginx chạy bằng UID `101`, lắng nghe cổng nội bộ `8080`, dùng root filesystem chỉ đọc và bỏ toàn bộ Linux capability. Tiến trình chỉ ghi PID và tệp tạm vào hai mount `tmpfs` theo cấu hình Compose.

Backend chạy dưới UID `1000` và bỏ toàn bộ Linux capability. Dịch vụ `db` chỉ được cấp `CHOWN` để sửa chủ sở hữu volume và `SETGID`/`SETUID` để chuyển sang UID/GID `1000`. Tiến trình SQLite và kiểm tra health chạy dưới UID/GID đó để đọc các tệp DB có quyền hạn chế.

CD phát hành target `standalone` cho các triển khai dùng một image, giữ cả giao diện và API trên cổng 3000. Compose dùng target `backend` dành cho API. [Dockerfile backend](../docker/backend/Dockerfile)

Startup production xác thực JWT secret trước khi mở DB và tạo lược đồ cùng cấu hình hệ thống. Tài khoản quản trị đầu tiên được tạo qua CLI trong một transaction SQLite. Seed tài khoản và giao dịch demo chỉ chạy ở dev/test. Hai verifier Compose chọn chế độ test chỉ cho backend thuộc project cô lập. [Bootstrap](../README.md#tạo-quản-trị-viên-production) · [Database startup](../src/server/dal/database.js)

## Follow a sale

1. [index.html](../index.html) loads the scripts and [app.js](../app.js) starts the browser session. The [shell](../src/layout/shell.js) selects the view from the route and the user's permissions.
2. The [POS view](../src/features/pos.js) maintains the cart. [Form handlers](../src/events/forms.js) submit checkout through the [API client](../src/core/api.js). The UI and server share integer discount and VAT allocation in [retailPricing.js](../src/domain/retailPricing.js).
3. [server.js](../server.js) dispatches API traffic to the [router](../src/server/routes/api.js). The server authenticates the actor, resolves the branch/register, applies the route permission and invokes the service.
4. [SalesService](../src/server/bll/salesService.js) resolves products, eligible lots, pricing and tender from the requested cart. The [DAL](../src/server/dal/) persists the sale, lot allocations, payments, movements and applicable loyalty entries within the checkout transaction.
5. The results drive the receipt and shift views. [ReportService](../src/server/bll/reportService.js) reads posted activity with date and category filters. [Domain rules](domain-rules.md) identify known accounting differences.

## Offline path

The [service worker](../sw.js) caches the browser shell and static assets. API requests go to the network. [Offline POS storage](../src/core/offline-pos.js) keeps a catalog snapshot, a device identifier and sequence for each register, and a durable outbox in IndexedDB. Newly installed profiles get distinct receipt prefixes. Catalog snapshots expire after 24 hours. Queues are scoped by user, branch and register.

[Offline checkout](../src/features/offline-checkout.js) prints a provisional receipt and replays orders with their original keys. A successful replay links the provisional receipt to the server order. A catalog snapshot records which settled orders it already includes. Offline availability still accounts for later orders if synchronization is interrupted. A business conflict stays in the queue for reconciliation. See the [domain rules](domain-rules.md) for business-day attribution.

## Module boundaries

| Change | Starting point | Adjacent contract |
|---|---|---|
| Browser navigation, Vietnamese UI or keyboard workflow | [Layout](../src/layout), [features](../src/features) and [events](../src/events) | [Design system](design-system.md) |
| HTTP payload, permission or status | [Routes](../src/server/routes/api.js) and [middleware](../src/server/middleware/rbac.js) | [API](api.md) |
| Retail decision or accounting rule | [Business services](../src/server/bll) | [Domain rules](domain-rules.md) |
| Storage ownership, schema or upgrade order | [Repositories and database initialization](../src/server/dal) | [Database](database.md) |

## Local run and checks

Use Node.js 24 or later and npm. The CI dependency installation is `npm ci`. Start locally with `npm start` or `npm run dev`. Both launch the same HTTP server, on port 3000 by default. For isolated local work, point `DB_PATH` at a disposable SQLite database before startup. The default location is `data/retailflow.db`. [Package scripts](../package.json) · [CI jobs](../.github/workflows/ci.yml)

| Command | Evidence |
|---|---|
| `npm run lint` or `npm run build` | JavaScript/CJS syntax via the same [check script](../scripts/check-syntax.js). |
| `npm test` | Node test runner across the explicit domain/API suites, including [mixed VAT and split tenders](../tests/stage-b-retail-ops.test.js) and [multi-store/offline cases](../tests/stage-c-multistore-offline.test.js). |
| `npm run test:audit` | Targeted [Stage A regression suite](../tests/audit-f01-f14-regression.test.js). |
| `npm run test:browser` | Real installed Chromium, Chrome or Edge via DevTools against a disposable application instance. The [runner](../tests/browser.cjs) writes screenshots into `preview/`. |

There is no typecheck script in the manifest. [ROADMAP / ASSUMPTION] A dedicated type check would require a separate decision about typed sources or JavaScript annotations. Operational instructions for contributors live in [AGENTS.md](../AGENTS.md).

## Danh mục và POS trên PostgreSQL

Với `DB_CLIENT=postgres` và `DATABASE_URL`, máy chủ cấp và kiểm tra JWT, khởi tạo migration ERP và phục vụ các GET danh mục, ca thu ngân, POS và các lệnh ghi Wave 3B. Mỗi lần thử ghi kiểm tra lại tài khoản, quyền, chi nhánh và quầy trên kết nối của giao dịch. Hai engine dùng cùng logic hoàn tiền, tính điểm, WAC và khấu trừ hoặc hoàn tồn theo lô. Đăng nhập, cập nhật hồ sơ, đổi mật khẩu và thu hồi phiên đi qua `pgAuthApi`. Các màn hình POS, trả hàng, tồn kho và nhận hàng đọc dữ liệu bằng `pgRetailReads` trong giao dịch REPEATABLE READ chỉ đọc, dùng lại lớp nghiệp vụ để định dạng kết quả. [Router ghi Wave 3B](../src/server/routes/pgOperationsApi.js)

Với PostgreSQL, [SystemService](../src/server/bll/systemService.js) kiểm tra quyền quản trị và điều phối sao lưu, phục hồi. [Định dạng bản sao](../src/server/bll/pgBackupFormat.js) quy định cách chuẩn hóa và kiểm tra dữ liệu. [DAL PostgreSQL](../src/server/dal/pgBackup.js) đọc lược đồ, sắp xếp khóa ngoại và đặt lại các sequence. Phạm vi chỉ gồm ERP. Gateway cần bản sao riêng cùng mốc vận hành.

### Sẵn sàng và dừng dịch vụ

ERP và Gateway dùng chung `src/server/b2b/httpRuntime.js`. `/healthz` kiểm tra tiến trình. `/readyz` kiểm tra kết nối, phiên bản migration PostgreSQL, worker và Gateway khi ERP được cấu hình. Nhật ký JSON chỉ ghi trường cho phép, có mã yêu cầu. Khi dừng, máy chủ ngừng nhận việc, đợi yêu cầu và worker hoàn tất rồi đóng pool. Thời hạn mặc định để đóng kết nối HTTP còn lại là 8 giây.

`docker-compose.pg.browser.yml` chỉ được nạp khi kiểm thử. Trình duyệt dùng mạng của backend để truy cập giao diện qua loopback. Bộ kiểm thử tạo tài khoản tạm và đọc sổ PostgreSQL độc lập với phiên HTTP. Không dùng cấu hình này cho triển khai.

## B2B trên PostgreSQL

Khi chọn PostgreSQL, ERP dùng `retailflow_erp`. Gateway yêu cầu `GATEWAY_DATABASE_URL` cho `retailflow_gateway_app` trên `retailflow_gateway` và xác minh database, vai trò, schema trước khi chạy migration. Hàm `createSupplierGateway` trả Promise khi dùng PostgreSQL. SQLite vẫn là mặc định.

Worker nhận việc trong giao dịch ngắn với phạm vi toàn hệ thống, commit rồi gửi HTTP đã ký. Giao dịch hoàn tất chỉ chấp nhận đúng lượt xử lý còn hiệu lực. Hết hạn thì worker khác có thể nhận lại. ERP kiểm tra chữ ký trước khi ghi inbox và xử lý chứng từ theo chi nhánh của sự kiện. [Giao vận PostgreSQL](../src/server/b2b/pgTransport.js)

Chạy `node scripts/check-pg-concurrency.cjs` với Node 24 để kiểm tra AST của mã máy chủ và Gateway. Script tự bật `--expose-internals` trong tiến trình kiểm tra để dùng Acorn tích hợp. Quy tắc khóa bỏ qua dòng đang bận chỉ áp dụng cho truy vấn nhận việc của hàng đợi.

## Chuyển đổi ERP và Gateway

[CLI](../scripts/migrate-sqlite-to-pg.cjs) nhận hai đường dẫn SQLite và hai URL ứng dụng. [DAL chuyển đổi](../src/server/dal/pgSqliteMigrator.js) kiểm tra dấu vân tay của cả cặp, làm việc trên bản sao tạm và dùng lại mã chuẩn hóa, sắp xếp khóa ngoại và đặt số của chức năng phục hồi. Hai database có hai thời điểm commit riêng. Chỉ mở ghi khi cả hai đã qua đối chiếu sau commit.

Trong [Compose PostgreSQL](../docker-compose.pg.yml), profile `migration` chạy CLI một lần, profile `cutover` khởi động API ERP và Gateway với `DB_CLIENT=postgres`. Chúng dùng mạng nội bộ và không công bố cổng. Profile `verification` dành cho dữ liệu hủy được. [Diễn tập Sprint 5](../tests/pg-sprint5-soak-cutover-runtime.test.js) giữ bản sao đọc nhất quán trong khi bán hàng, trả hàng, điều chuyển, nhận kho và giao sự kiện. Xem [hướng dẫn vận hành](pg-cutover-runbook.md) để xử lý lệch mốc phục hồi.
