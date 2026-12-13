# RetailFlow — Hệ thống quản lý cửa hàng bán lẻ

**Nhóm 3 · Phân tích thiết kế hướng đối tượng (841111) · Trường Đại học Sài Gòn**

RetailFlow quản lý một cửa hàng từ lúc đặt hàng, nhận hàng theo lô và ghi công nợ đến khi bán tại quầy, xử lý trả hàng và đối soát cuối ca. Quản lý tra được chứng từ gốc và biến động kho khi kiểm kê hoặc giải thích số liệu báo cáo.

[Báo cáo đồ án Nhóm 3](public/assets/aistudio/BAO_CAO_PTTKHDT_NHOM3_16b5aaf1.pdf) mô tả khảo sát, yêu cầu và các mô hình UML của hồ sơ nộp. README hướng dẫn chạy, demo và đối chiếu hồ sơ với bản triển khai trong repo.

## Chạy ứng dụng

### Với Node.js

Yêu cầu **Node.js 24 trở lên** và npm. SQLite dùng module tích hợp `node:sqlite`.

```sh
npm ci
npm start
```

Mở [http://localhost:3000](http://localhost:3000). Nếu PowerShell chặn `npm.ps1`, dùng `npm.cmd ci` và `npm.cmd start`. Khi cổng 3000 đã có ứng dụng khác, đặt `PORT=3001` trong môi trường shell trước khi chạy.

### Với Docker Compose

Bật Docker Desktop ở chế độ Linux containers. Từ thư mục repo, tạo cấu hình lần đầu bằng `cp .env.example .env` trên shell POSIX hoặc dùng lệnh PowerShell dưới đây. Thay giá trị mẫu `JWT_SECRET` bằng khóa ngẫu nhiên tối thiểu 32 ký tự trong cấu hình riêng của môi trường. Lệnh PowerShell tạo khóa riêng cho phiên shell hiện tại. Giữ lại cùng khóa khi tạo lại container để phiên đăng nhập hiện có tiếp tục dùng được.

```powershell
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
$env:JWT_SECRET = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
docker compose config --quiet
docker compose up --build -d --wait
docker compose ps
Invoke-RestMethod http://localhost:8080/api/health
```

Mở [RetailFlow](http://localhost:8080) hoặc [API health](http://localhost:8080/api/health). Khi cổng host 8080 bận, đặt `FRONTEND_PORT` trước khi chạy Compose. Docker Desktop hiển thị ba container dưới cùng một project.

```mermaid
flowchart LR
    Browser["Trình duyệt · localhost:8080"] --> F["frontend · Nginx :8080"]
    F -->|"/api/ qua retailflow-web"| B["backend · Node.js :3000"]
    B -->|"SQLite nhúng · /app/data"| V[("retailflow_db_data")]
    D["db · kiểm tra SQLite và backup"] -->|"Cùng volume · /var/lib/retailflow/db"| V
    D --> S[("retailflow_db_backups")]
```

| Service | Vai trò | Cổng và dữ liệu |
| --- | --- | --- |
| `frontend` | Phục vụ SPA, cache ảnh và chuyển tiếp API | Host `127.0.0.1:8080` → `8080`. Health `/healthz` đi qua backend. |
| `backend` | Node.js API và SQLite nhúng, chạy bằng user `node` | `3000` nội bộ. `retailflow_db_data` gắn tại `/app/data`. |
| `db` | Kiểm tra toàn vẹn và WAL khi khởi động, sao lưu định kỳ | Không mở cổng. Dùng chung `retailflow_db_data` và lưu snapshot trong `retailflow_db_backups`. |

`frontend` và `backend` dùng bridge `retailflow-web`. `backend` và `db` dùng bridge nội bộ `retailflow-net`. Compose ghép tên project vào tên volume thực tế.

#### Tạo quản trị viên production

Backend production khởi động với lược đồ và cấu hình hệ thống. Trên DB mới, tài khoản đăng nhập đầu tiên do người vận hành cấp qua CLI. Ví dụ PowerShell sau đọc mật khẩu có che ký tự và truyền trực tiếp qua stdin của container.

```powershell
& {
  $OutputEncoding = [Text.UTF8Encoding]::new($false)
  $bootstrapCredential = [pscredential]::new('bootstrap', (Read-Host 'Mật khẩu quản trị mới' -AsSecureString))
  $bootstrapCredential.GetNetworkCredential().Password |
    docker compose exec -T backend node scripts/bootstrap-admin.cjs --db /app/data/retailflow.db --username owner_admin --display-name 'Quản trị hệ thống'
}
```

Nếu đã đổi `DB_FILENAME`, dùng tên file tương ứng với `DB_PATH` của backend. Khi chạy ngoài Docker, đặt `NODE_ENV=production` và cấp cùng khóa JWT của môi trường, rồi chạy CLI với đường dẫn SQLite đã xác nhận. Mật khẩu dài 12–100 ký tự và khác mật khẩu mẫu hoặc tên đăng nhập. Lệnh báo bỏ qua khi DB đã có quản trị viên hoạt động. Việc kiểm kê hoặc khóa tài khoản mẫu từ dữ liệu lịch sử cần được chủ môi trường duyệt.

#### Log, khởi động lại và phục hồi

```powershell
docker compose logs -f frontend backend db
docker compose restart
docker compose up -d --wait
docker compose exec -T db retailflow-db backup
docker compose exec -T db ls -lh /var/lib/retailflow/backups
```

Dùng `Ctrl+C` để rời màn hình xem log. Để kiểm tra API trực tiếp trong mạng Compose, chạy `docker compose exec -T backend node -e "fetch('http://127.0.0.1:3000/api/health').then(async r => console.log(await r.json()))"`. Khi cần mở API ra host để debug, dùng tệp Compose override cục bộ khai báo cổng `127.0.0.1:${BACKEND_PORT:-3000}:3000` cho `backend`.

Container `db` tạo snapshot mỗi 3.600 giây theo mặc định. Lệnh backup in tên tệp sau khi SQLite xác nhận toàn vẹn. Trước khi phục hồi, tạo thêm một snapshot của trạng thái hiện tại. Dừng Gateway trước nếu đang dùng profile `b2b`. Thay `<tên-snapshot>.sqlite` bên dưới bằng tên tệp đã chọn trong volume backup.

```powershell
docker compose stop frontend backend db
docker compose run --rm --no-deps db restore '<tên-snapshot>.sqlite'
docker compose up -d --wait
```

`docker compose down` dừng và dọn container cùng network, giữ các volume. `docker compose down -v` xóa cả dữ liệu và snapshot của project. Backup trên áp dụng cho ERP. Supplier Gateway có volume riêng.

**Chuyển từ stack cũ.** Tắt ERP cũ và xác định đúng volume chứa `retailflow.db` bằng `docker volume ls`. Khi volume đích còn trống, dùng SQLite `.backup` từ volume nguồn được mount chỉ đọc. Ví dụ PowerShell sau áp dụng cho volume cũ tên `retailflow-data`. Nếu stack cũ dùng Compose, thay tên bằng volume `<project>_retailflow_erp_data` thực tế.

```powershell
$legacyVolume = 'retailflow-data'
docker compose build db
docker compose run --rm --no-deps --volume "${legacyVolume}:/legacy:ro" db import-legacy
docker compose up -d --wait
```

### Demo cổng nhà cung cấp với profile B2B

Giữ khóa JWT đã chuẩn bị ở bước trên. Ví dụ PowerShell dùng project riêng `retailflow-demo` và seed tài khoản mẫu qua override chỉ dành cho backend của project này. ERP dùng cổng host **18080** và Gateway dùng **14174**.

```powershell
$env:B2B_PARTNER_ID = 'SUPPLIER-GATEWAY'
$env:B2B_WEBHOOK_SECRET = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
$env:B2B_GATEWAY_URL = 'http://supplier-gateway:4174'
$env:SUPPLIER_OPERATOR_PASSWORD = node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('hex'))"
$env:FRONTEND_PORT = '18080'
$env:SUPPLIER_HOST_PORT = '14174'
$demoOverride = (New-TemporaryFile).FullName
@'
services:
  backend:
    environment:
      NODE_ENV: test
'@ | Set-Content -LiteralPath $demoOverride -Encoding ascii
$demoCompose = @('-f', 'docker-compose.yml', '-f', $demoOverride, '-p', 'retailflow-demo', '--profile', 'b2b')
docker compose @demoCompose config --quiet
docker compose @demoCompose up -d --build --wait
Invoke-RestMethod http://localhost:18080/api/health
Invoke-RestMethod http://localhost:14174/api/health
```

1. Mở ERP tại [localhost:18080](http://localhost:18080). Trên DB demo mới, đăng nhập quản lý mẫu `quanly`. Mở **Nhà cung cấp → Kết nối B2B** cho `NCC003`, nhập mã `SUPPLIER-GATEWAY` và URL `http://supplier-gateway:4174`. Mã phải khớp `B2B_PARTNER_ID` nếu đã đổi biến này.
2. Lập PO cho `NCC003` và gửi. Mở [cổng nhà cung cấp](http://127.0.0.1:14174) ở tab khác, đăng nhập bằng mật khẩu vận hành đã tạo. Chọn PO đúng chi nhánh, xác nhận hoặc đề xuất lại. Sau khi ERP thống nhất, lập ASN theo lô và nộp hóa đơn. Nút **Làm mới PO** cập nhật trạng thái.
3. Trên ERP, mở PO và lập GRN từ ASN. Nhập số lượng nhận, số lượng từ chối và lý do. Nếu lô còn hạn nhưng dưới ngưỡng đã cấu hình, ghi lý do ngoại lệ để quản lý độc lập kiểm tra trước khi duyệt. Xem kết quả đối chiếu ở PO và công nợ. Cổng nhà cung cấp dùng mục debit note trên PO để gửi credit hoặc phản hồi tranh chấp.
4. Mở **Nhập hàng → Theo dõi đồng bộ B2B** để xem lần gửi, mã liên kết và trạng thái. Khi đối tác đã sẵn sàng trở lại, quản lý có thể gửi lại một mục đã hết lượt tự thử ngay trong màn hình này.

`docker compose @demoCompose logs -f backend supplier-gateway` theo dõi hai bên. Dùng `docker compose @demoCompose down` để dừng project demo và giữ volume riêng của nó. [Luồng và API B2B](docs/api.md) · [Kiến trúc triển khai](docs/architecture.md)

### Cấu hình môi trường

| Biến | Giá trị và cách dùng |
| --- | --- |
| `PORT`, `HOST` | Máy chủ mặc định lắng nghe tại `0.0.0.0:3000`. Đặt `HOST=127.0.0.1` khi muốn chạy Node chỉ trên máy cục bộ. |
| `DB_PATH`, `DB_FILENAME` | Node ngoài Docker mặc định dùng `data/retailflow.db`. Compose đặt `DB_PATH=/app/data/<DB_FILENAME>` và dùng cùng tên cho container `db`. |
| `NODE_ENV`, `JWT_SECRET` | Image đặt `NODE_ENV=production`. Ở chế độ này, khóa JWT phải dài ít nhất 32 ký tự sau trim. Startup từ chối khóa thiếu, placeholder và chuỗi lặp đơn giản. |
| `JWT_EXPIRES_SECONDS` | Thời hạn JWT mặc định `28800` giây, tương đương 8 giờ. |
| `TRUST_PROXY` | Mặc định tắt. Chỉ bật khi reverse proxy đáng tin cậy kiểm soát `X-Forwarded-For` và chặn truy cập trực tiếp từ máy khách tới máy chủ ứng dụng. |
| `TZ`, `BACKUP_INTERVAL_SECONDS`, `BACKUP_RETENTION_DAYS` | Múi giờ mặc định `Asia/Ho_Chi_Minh`. Snapshot mỗi 3.600 giây, giữ tối thiểu 7 ngày. Interval `0` tắt lịch tự động và vẫn cho phép sao lưu thủ công. |
| `B2B_PARTNER_ID`, `B2B_WEBHOOK_SECRET` | Mã đối tác và khóa HMAC của cặp ERP/Gateway. Khóa tối thiểu 32 byte. |
| `B2B_GATEWAY_URL`, `B2B_ERP_URL` | Khi dùng profile B2B, đặt URL Gateway `http://supplier-gateway:4174`. Compose gọi ERP qua `http://backend:3000` theo mặc định. |
| `SUPPLIER_OPERATOR_PASSWORD` | Mật khẩu phiên vận hành của Gateway, tối thiểu 16 byte. Dùng giá trị riêng có độ ngẫu nhiên cao. |
| `FRONTEND_PORT`, `BACKEND_PORT`, `SUPPLIER_HOST_PORT` | Host frontend mặc định `8080`, Gateway `4174` khi bật profile. `BACKEND_PORT` dành cho override debug cục bộ. API trong container luôn ở `3000`. |

Tham khảo [.env.example](.env.example). Nếu lưu cấu hình trong `.env`, có thể nạp bằng `node --env-file=.env server.js`. Dev/test tự tạo tài khoản mẫu trên cơ sở dữ liệu demo. Production dùng khóa riêng của môi trường và [quy trình tạo quản trị viên](#tạo-quản-trị-viên-production).

## Vai trò và kịch bản demo

Các tài khoản bên dưới thuộc seed của ERP trên cơ sở dữ liệu mới ở dev/test. Màn hình đăng nhập chỉ hiện gợi ý tài khoản mẫu khi cấu hình API xác nhận chế độ demo. Production mới tạo quản trị viên qua CLI. Khi chuyển cơ sở dữ liệu đã từng chạy demo sang production, chủ hệ thống cần duyệt kiểm kê và xử lý tài khoản mẫu có sẵn. Supplier Gateway dùng mật khẩu vận hành do người triển khai cấp riêng.

| Tài khoản | Vai trò | Thao tác chính |
| --- | --- | --- |
| `admin` | `ADMIN` | Quản trị nhân sự, tham số `THAM_SO`, nhật ký kiểm toán và sao lưu/phục hồi. Bốn quyền là `STAFF_MANAGE`, `THAM_SO_MANAGE`, `AUDIT_LOG_VIEW` và `BACKUP_MANAGE`. |
| `quanly` | `MANAGER` | Quản lý danh mục, giá, khuyến mãi, duyệt chứng từ, xem công nợ, điều chỉnh điểm thành viên và xem báo cáo. |
| `thungan` | `CASHIER` | Mở/chốt ca, bán tại POS, tra khách và xem hóa đơn thuộc ca đang mở của mình, lập yêu cầu trả hàng. |
| `kho` | `WAREHOUSE` | Lập đơn mua, ghi nhận hàng nhập, quản lý lô, lập phiếu hủy/trả NCC, kiểm đếm và xem thẻ kho. |
| `ncc01` | `SUPPLIER` | Xem và phản hồi đơn mua gửi đến nhà cung cấp `NCC003`. |

1. **Bán và trả hàng.** Đăng nhập `thungan`, mở ca, chọn sản phẩm còn tồn và thanh toán tiền mặt. Ghi lại mã hóa đơn, tổng tiền và tồn trước/sau. Lập phiếu trả theo hóa đơn. Đổi sang `quanly` duyệt phiếu khi có ca mở để chi tiền mặt, rồi đối chiếu số tiền hoàn và thẻ kho.
2. **Nhập hàng theo đợt.** Dùng `kho` lập PO cho `NCC003`, gửi đơn qua luồng đặt hàng, rồi dùng `ncc01` phản hồi để cửa hàng chốt thương lượng. Lập phiếu nhận (GRN) theo đợt với số lượng, mã lô và hạn dùng. Dùng `quanly` độc lập duyệt, sau đó kiểm tra lô tồn và công nợ phải trả.
3. **Kiểm kê và phân quyền.** Nhân viên kho ghi số đếm mà tác vụ kiểm kê che số tồn sổ. Kiểm tra đường đếm lại khi chênh lệch vượt ngưỡng. Người có quyền duyệt độc lập xác nhận trước khi phát sinh điều chỉnh. Đăng nhập `admin` để đối chiếu nhật ký và kiểm tra tài khoản này chỉ vào các màn hình quản trị.
4. **Quét mã.** Thử quét từ ảnh hoặc camera ở POS, Sản phẩm, Kiểm kê kho và Nhập hàng/GRN. Bộ giải mã ZXing được đóng gói cùng ứng dụng và có thể giải mã ảnh bằng tài nguyên cục bộ. Camera cần trình duyệt tương thích và quyền truy cập trên HTTPS hoặc localhost.

Đối với giao dịch VietQR hoặc thẻ, POS ghi nhận mã tham chiếu do người dùng xác nhận. VietQR được tạo trong ứng dụng. Phạm vi vận hành hiện tại là một cửa hàng với các vai trò ở trên. `UC-16` (đề xuất mở chi nhánh) thuộc phần mô hình mở rộng trong báo cáo. Tích hợp cổng thanh toán để đối soát tự động và phát hành hóa đơn điện tử qua cơ quan thuế nằm ngoài phạm vi hiện tại.

## Kiến trúc và dữ liệu

```mermaid
flowchart LR
    UI["Presentation · Trình duyệt"] -->|"HTTP / JSON"| API["REST API · xác thực và RBAC"]
    API --> BLL["Business Logic · dịch vụ nghiệp vụ"]
    BLL --> DAL["Data Access · repository"]
    DAL --> DB[("SQLite")]
```

| Phần | Vị trí | Trách nhiệm |
| --- | --- | --- |
| Presentation | [index.html](index.html), [src/features/](src/features/), [src/events/](src/events/), [src/core/api.js](src/core/api.js) | Giao diện Vanilla JS/CSS, điều hướng theo vai trò, xử lý nhập liệu và gọi API. |
| HTTP và phân quyền | [server.js](server.js), [src/server/routes/api.js](src/server/routes/api.js), [src/server/middleware/rbac.js](src/server/middleware/rbac.js) | Phục vụ giao diện, định tuyến, xác thực JWT và kiểm tra quyền server-side. |
| Business Logic | [src/server/bll/](src/server/bll/) | Tính giá, VAT và điểm, kiểm tra tồn theo lô và trạng thái chứng từ, tách người lập với người duyệt, tổng hợp báo cáo. |
| Data Access | [src/server/dal/](src/server/dal/), [lược đồ SQLite](src/server/dal/database.js) | Repository, khóa ngoại, migration, giao dịch và trigger bảo vệ các sổ ghi nối tiếp. |

Trong Docker, Nginx phục vụ giao diện và chuyển API cho Node.js. API, BLL và DAL cùng chạy trong tiến trình backend. SQLite dùng volume chung với container kiểm tra và sao lưu. [Compose](docker-compose.yml) · [Bài giảng về triển khai](public/assets/aistudio/Ch__ng_6_-_S_____th_nh_ph_n__tri_n_khai__c_ng_t_c__ho_t___ng_c6123088.pdf#page=6)

**Các điểm kiểm soát nghiệp vụ**

- POS giữ giá trên dòng hóa đơn, ưu tiên xuất lô còn bán được theo hạn dùng gần nhất (FEFO) và cập nhật hóa đơn, kho, sổ điểm trong cùng giao dịch. `Idempotency-Key` giúp gửi lại cùng yêu cầu thanh toán mà không lập trùng đơn.
- Nhập nhiều đợt, trả hàng, hủy hàng và kiểm kê ghi biến động theo chứng từ đã duyệt. Hàng trả được phân loại trước khi cộng lại tồn khả dụng. Ca tiền mặt lưu khoản thu và khoản hoàn để đối soát.
- Khuyến mãi hoặc voucher áp dụng theo điều kiện chương trình. Điểm đổi được trừ trước VAT, còn điểm tích dựa trên số tiền thực trả cuối cùng. Sổ điểm ghi biến động tích, đổi, hoàn và điều chỉnh. Xem [đặc tả điểm thành viên và tách quyền](docs/specs/loyalty-pos-and-po-sod-browser/spec.md).
- Báo cáo theo ngày Việt Nam (UTC+7) tách doanh thu trước VAT, thuế, giá vốn và hao hụt. Quản lý có thể tải CSV để đối chiếu.

## Truy vết yêu cầu và nghiệm thu

Mã FR, UC, AD và SD trong bảng dưới đây giữ theo [báo cáo Nhóm 3, mục 2.2 và 3.3–3.5](public/assets/aistudio/BAO_CAO_PTTKHDT_NHOM3_16b5aaf1.pdf#page=18). Đây là các luồng đại diện để đi từ yêu cầu đến triển khai và kiểm thử.

| Yêu cầu | Use case và mô hình | Hiện thực | Bằng chứng kiểm thử |
| --- | --- | --- | --- |
| `FR-41`, `FR-42` | `UC-17` Đăng nhập và đăng xuất · `AD-17`, `SD-17` | `POST /api/auth/login`, `POST /api/auth/logout` | [M1 xác thực và RBAC](tests/m1-rbac-api.test.js) |
| `FR-03`–`FR-05` | `UC-02` Quản lý sản phẩm · `AD-02`, `SD-02` | `/api/products`, [CatalogService](src/server/bll/catalogService.js) | [M2 danh mục và hàng hóa](tests/m2-catalog-api.test.js) |
| `FR-52`–`FR-54` | `UC-20` Chốt thanh toán và lập hóa đơn · `AD-20`, `SD-20` | `POST /api/pos/checkout`, [SalesService](src/server/bll/salesService.js) | [M4 bán hàng](tests/m4-sales-api.test.js), [Browser E2E](tests/browser.cjs) |
| `FR-B03`, `FR-B04` | `UC-33` Phản hồi PO, `UC-34` Nhận hàng theo đợt · `AD/SD-33–34` | `/api/purchases/:id/respond`, `/api/grns`, [WarehouseService](src/server/bll/warehouseService.js) | [PO, GRN và công nợ](tests/phase2-retail-ops.test.js) |
| `FR-69`–`FR-72`, `FR-B11` | `UC-26` Kiểm đếm, `UC-41` Duyệt kiểm kê · `AD/SD-26`, `AD/SD-41` | `/api/stock-audits` và các thao tác đếm, đếm lại, duyệt | [M3 kho](tests/m3-warehouse-api.test.js), [hồi quy kiểm kê mù](tests/audit-f01-f14-regression.test.js) |
| `FR-76`–`FR-77`, `FR-12`, `FR-78`–`FR-80` | `UC-29` Lập phiếu trả, `UC-30` Duyệt và hoàn tiền · `AD/SD-29–30` | `/api/returns` và `/api/returns/:id/approve` | [M4 trả hàng](tests/m4-sales-api.test.js), [hồi quy hoàn tiền và khuyến mãi](tests/audit-f01-f14-regression.test.js) |
| `FR-73`–`FR-75` | `UC-27` Xem doanh thu/lợi nhuận, `UC-28` Xuất báo cáo · `AD/SD-27–28` | `GET /api/reports/sales`, xuất CSV ở màn hình Báo cáo | [M5 báo cáo và phân quyền](tests/m5-reports-rbac.test.js) |
| `FR-B10` | `UC-40` Xuất bản sao · `AD-40`, `SD-40` | `GET /api/system/backup`. Phục hồi qua `POST /api/system/restore`. | [Hồi quy sao lưu/phục hồi](tests/audit-f01-f14-regression.test.js), [bảo toàn sổ điểm](tests/loyalty-and-admin-rbac.test.js) |

**Ví dụ đặc tả ngắn cho `UC-20`**

| Mục | Diễn giải |
| --- | --- |
| Mục tiêu và tác nhân | Chốt giao dịch và lấy hóa đơn. Tác nhân chính là thu ngân, quản lý có quyền `POS_SELL` cũng có thể thao tác. |
| Tiền điều kiện | Phiên hợp lệ, giỏ có sản phẩm. Thu tiền mặt cần ca đang mở. VietQR/thẻ cần mã tham chiếu hợp lệ. |
| Luồng chính | Chọn phương thức, kiểm tra lại giá và tồn, tính ưu đãi/VAT, xác nhận đủ tiền, ghi hóa đơn và xuất lô FEFO, mở chi tiết hóa đơn. |
| Ngoại lệ | Thiếu tồn bán được, thiếu tiền hoặc thiếu ca tiền mặt thì giao dịch bị từ chối. Yêu cầu lặp với cùng khóa và cùng nội dung trả về đơn đã lưu. |
| Hậu điều kiện và cách nghiệm thu | Khi thành công, chỉ có một hóa đơn và tồn giảm đúng lượng đã bán. Khi bị từ chối, hóa đơn mới và các biến động của giao dịch đó không được ghi. Đối chiếu bằng chi tiết hóa đơn, thẻ kho và [kiểm thử M4](tests/m4-sales-api.test.js). |

### Điểm cần đối chiếu giữa báo cáo và bản chạy

- `UC-30` và `UC-41` trong báo cáo có chỗ ghi `ADMIN` tham gia duyệt. Bản chạy giới hạn `ADMIN` ở bốn quyền hệ thống. Duyệt trả hàng và duyệt kiểm kê vượt ngưỡng thuộc `MANAGER` đủ quyền và độc lập với các vai trò đã xử lý chứng từ. Đối chiếu [ma trận quyền trong mã](src/server/dal/database.js) và [hồi quy phân quyền](tests/loyalty-and-admin-rbac.test.js).
- `NFR-01`–`NFR-04` có kiểm thử về giao dịch, phân quyền, nhật ký và nâng cấp dữ liệu. Chỉ tiêu `NFR-05` trong báo cáo là **p95 ≤ 500 ms cho tra cứu/POS ở quy mô 1–3 quầy**. Ca `PROD-07` (`npm run test:prod`) kiểm tra 12 yêu cầu checkout cạnh tranh 5 đơn vị hàng, rồi đo p95 trên 40 yêu cầu API chạy tuần tự với SQLite trong bộ nhớ. Khi nghiệm thu triển khai, cần đo lại với dữ liệu và tải của môi trường đích. Xem [báo cáo, mục 2.4](public/assets/aistudio/BAO_CAO_PTTKHDT_NHOM3_16b5aaf1.pdf#page=30) và [kiểm thử PROD-07](tests/nfr05-production-ready.test.js).

## Quy trình hoàn thiện và rà soát đồ án

### Luồng nâng cao có thể nghiệm thu

- **Bán lẻ thực tế.** Cấu hình thuế GTGT và quy cách trong Sản phẩm, bán theo lốc/thùng tại POS, đối chiếu các nhóm VAT trên hóa đơn. Phương thức **Kết hợp phương thức** cho phép thu đủ một lần bằng nhiều cách. Két chỉ ghi phần tiền mặt. Quản lý thiết lập PIN tại POS, thu ngân dùng PIN cho giảm giá vượt hạn mức hoặc giao dịch chi két. Mã hóa đơn `PENDING_ISSUE` chờ nhà cung cấp dịch vụ phát hành. [Kiểm thử Stage B](tests/stage-b-retail-ops.test.js)
- **Chi nhánh và POS offline.** Quản trị trụ sở tạo chi nhánh, quầy và phân công nhân viên ở màn hình Nhân viên. Kho dùng tab **Điều chuyển kho** để xuất và xác nhận nhận bằng hai tài khoản. POS đã tải danh mục có thể bán khi mất mạng, in phiếu tạm và đồng bộ khi có kết nối. Hàng chờ lưu tại trình duyệt theo nhân viên, chi nhánh và quầy. Khi phiếu tiền mặt bị vướng vì ca gốc đã chốt, quản lý dùng **Quản lý đối chiếu** và nhập PIN cùng lý do. Phần tiền mặt được ghi bổ sung vào ca gốc, số liệu chốt ca giữ nguyên và hàng chờ tiếp tục đồng bộ. [Kiểm thử Stage C](tests/stage-c-multistore-offline.test.js)
- **Dữ liệu và vận hành.** SQLite vẫn là mặc định. Sprint 5 của #9 bổ sung công cụ chuyển đồng thời cặp nguồn ERP và Gateway sang hai database PostgreSQL. Đọc [quy trình chuyển đổi và quay về SQLite](docs/pg-cutover-runbook.md) trước khi dùng profile `migration` hoặc `cutover`. [ADR 001](docs/adr/001-multistore-postgres-readiness.md) ghi lại quyết định thiết kế.

### Diễn tập PostgreSQL

Với Node 24, các gói trong lockfile và Docker Linux, chạy `node scripts/check-pg-concurrency.cjs` rồi `node scripts/verify-pg-compose.cjs`. Bộ kiểm tra tự tạo và dọn cụm riêng, không mở cổng host. Sprint 5 kiểm tra 64 bảng ERP và 7 bảng Gateway, ghi đồng thời, phục hồi lệch thời điểm và quay về bản SQLite đã niêm phong.

Lệnh `npm run migrate:sqlite-to-pg -- --erp-sqlite <erp> --gateway-sqlite <gateway> --dry-run` cần hai URL kết nối và hai bản sao đã dừng ghi. Chỉ chạy ở nơi phân giải được tên máy PostgreSQL. Với Compose, dùng dịch vụ `migrator` trong mạng riêng theo runbook. Profile `cutover` phục vụ API ERP và Gateway. Đăng nhập ERP trực tiếp trên PostgreSQL đã hỗ trợ thu hồi phiên. SQLite vẫn là mặc định. Trước migration 006 trên cụm cũ, DBA cần cài `pg_trgm` theo [runbook](docs/pg-cutover-runbook.md).

### Kiểm tra trước khi chuyển hệ thống

- Chạy `node scripts/verify-pg-compose.cjs` sau khi cài các phụ thuộc đã khóa. Docker Linux cần tải được ảnh Playwright và các gói Python trong lúc build. Trình duyệt chạy trong mạng riêng, không mở cổng host. H-P5 đăng nhập qua giao diện, kiểm tra FEFO, trả hàng, điều chuyển, GRN, chốt ca và thu hồi phiên ở 1440 và 768 px. Dùng `npm run test:browser` cho SQLite.
- Theo dõi `/healthz` và `/readyz` trên cả hai dịch vụ. Quản trị viên ERP xem `/api/system/runtime-metrics`. Khi nhận tín hiệu dừng, máy chủ trả 503 cho kiểm tra sẵn sàng trước khi đóng kết nối. Xem [hợp đồng API](docs/api.md).

### Các bước thực hiện

| Bước | Đầu ra và cách kiểm tra trên RetailFlow |
| --- | --- |
| **1. Khảo sát và khoanh phạm vi** | Ghi ai làm gì tại quầy và trong kho, sự kiện khởi động, chứng từ vào/ra và điểm bàn giao. Dùng ảnh màn hình, dữ liệu mẫu hoặc bằng chứng khảo sát có thật, ghi nguồn và thời điểm quan sát. |
| **2. Đặc tả yêu cầu** | Mỗi FR mô tả một chức năng có thể kiểm tra, với mã duy nhất, động từ và đối tượng, tác nhân, tiền điều kiện, ngoại lệ/quy tắc và ưu tiên Must/Should/Could. Viết NFR riêng, kèm cách đo hoặc bằng chứng dự kiến. |
| **3. Mô hình hóa use case và hành vi** | Vẽ ranh giới RetailFlow và tác nhân ngoài hệ thống. Dùng `«include»` cho hành vi dùng chung bắt buộc, `«extend»` cho mở rộng có điều kiện. Dùng cùng mã UC cho đặc tả, Activity và Sequence. Activity chỉ rõ nhánh và người chịu trách nhiệm, Sequence thể hiện thông điệp theo thứ tự và nhánh lỗi bằng `alt`. |
| **4. Phân tích đối tượng** | Từ chứng từ và bước xử lý, xác định lớp, thuộc tính, trách nhiệm, quan hệ và bản số. Kiểm tra vòng đời PO, GRN và phiếu trả bằng trạng thái có sự kiện chuyển rõ ràng. Giải thích lý do chọn hợp thành hoặc kết hợp ở các quan hệ quan trọng. |
| **5. Thiết kế dữ liệu, kiến trúc và giao diện** | Đối chiếu lớp cần lưu với bảng và khóa ngoại, dùng bảng nối cho quan hệ nhiều–nhiều như `role_permissions`. Dùng Component cho giao diện giữa module, Deployment cho node/cổng/volume, Collaboration cho liên kết và thông điệp được đánh số. Activity mức thiết kế chia làn Presentation/BLL/DAL. Kiểm tra giao diện theo vai trò, phản hồi nhập liệu, lỗi, và thao tác bằng chuột/bàn phím. |
| **6. Kiểm thử và chốt hồ sơ** | Theo từng FR/UC, kiểm tra luồng chính, ngoại lệ, quyền và việc giữ dữ liệu nhất quán khi lỗi. Ghi lại kết quả test và bằng chứng demo. Sau mỗi mốc, cập nhật quyết định thiết kế, lý do, phần việc từng thành viên và các điểm cần đối chiếu lại giữa báo cáo với bản chạy. |

Hồ sơ môn học gồm mô tả bài toán và FR/NFR, sơ đồ cùng đặc tả use case, các Activity/Sequence, sơ đồ lớp và trạng thái khi áp dụng, thiết kế dữ liệu/giao diện/kiến trúc/triển khai, nhật ký và phân công cá nhân. Khi dùng AI, ghi công cụ và phần việc đã hỗ trợ. Nhóm tự thực hiện khảo sát, quyết định mô hình và thiết kế để có thể giải thích trong vấn đáp. Bản cập nhật README này dùng Codex để tổng hợp tài liệu tham chiếu, đối chiếu repo và kiểm tra hướng dẫn. Xem [yêu cầu hồ sơ học phần](public/assets/aistudio/T_I_LI_U_____N_M_N_H_C_280910ea.pdf).

Đối với một thay đổi trong repo, có thể giao từng hạng mục theo mục tiêu, phạm vi, tiêu chí nghiệm thu và lệnh kiểm tra. Rà `git diff` cùng kết quả test trước khi tích hợp, rồi cập nhật tài liệu bị ảnh hưởng. Cách làm này tham khảo *Hướng dẫn làm việc với AI Coding Agent v4.1*, mục chia nhỏ công việc, review diff và checkpoint.

## Kiểm thử và phát hành

```sh
npm run lint
npm test
npm run test:browser
npm audit --audit-level=high
```

- `npm run lint` kiểm tra cú pháp JavaScript. `npm run build` gọi cùng bộ kiểm tra cú pháp.
- Baseline Wave 1 đạt 208/208 qua `npm test`, gồm 202 ca đã xác minh và 6 ca bootstrap, JWT và workflow đồng bộ. `npm run test:wave1` chạy riêng 6 ca này.
- `npm run test:browser` cần Chrome, Chromium hoặc Edge có sẵn. Có thể chỉ đường dẫn trình duyệt bằng `CHROME_PATH`, `CHROMIUM_PATH` hoặc `EDGE_PATH`. E2E dùng cơ sở dữ liệu thử tạm và ghi ảnh vào `preview/`.
- `node scripts/verify-3tier-compose.cjs --browser` kiểm tra stack thật trên cổng host `8080`, gồm Nginx, SQLite, backup/restore và restart. `RETAILFLOW_VERIFY_PORT` đổi cổng thử. `node scripts/verify-b2b-compose.cjs` kiểm tra profile B2B, tình huống Gateway gián đoạn và image CD độc lập trên cổng nội bộ `3000`. Hai script dùng project và volume thử riêng rồi tự dọn.
- [CI](.github/workflows/ci.yml) chạy lint, test, audit, E2E trên Chrome headless và production smoke. [CD](.github/workflows/cd.yml) build, smoke-test và phát hành target `standalone` của [Dockerfile backend](docker/backend/Dockerfile) vào GHCR khi CI trên `main` thành công. Target này phục vụ cả giao diện lẫn API ở cổng `3000`. CD gọi webhook triển khai khi có cấu hình `DEPLOY_WEBHOOK_URL`.

Chạy thủ công workflow [đồng bộ repo nguồn](.github/workflows/sync.yml) trên `main`. Nhập commit đã duyệt của `GlocalBan/cuahangbanle` vào `upstream_sha` dưới dạng đúng 40 ký tự hex viết thường. Workflow đưa thay đổi vào PR. Trước khi sử dụng, chủ repo cần bảo vệ `main`, yêu cầu review và CI, rồi xác nhận quyền tạo PR bằng Actions. Người có quyền ghi phê duyệt lượt chạy CI đang chờ trên PR do workflow tạo.

## Tài liệu tham chiếu

| Chủ đề | Nguồn |
| --- | --- |
| Hồ sơ học phần và ví dụ trình bày | [Tài liệu đồ án môn học](public/assets/aistudio/T_I_LI_U_____N_M_N_H_C_280910ea.pdf), [mẫu khảo sát và đặc tả đề tài khách sạn](public/assets/aistudio/PHAN_TICH_THIET_KE_HUONG_DOI_TUONGtuan3_944e6825.pdf) |
| Khảo sát và viết yêu cầu | [Phân tích yêu cầu](public/assets/aistudio/Ph_n_t_ch_y_u_c_u_61269161.pdf), [Mẫu và hướng dẫn viết yêu cầu chức năng](public/assets/aistudio/M_U_V__H__NG_D_N_VI_T_Y_U_C_U_CH_C_N_NG_ce649ceb.pdf) |
| Use case, hoạt động và trình tự | [Chương 4 – Use case](public/assets/aistudio/Ch__ng_4_usecase_32f0f2e4.pdf), [Vẽ Activity Diagram](public/assets/aistudio/V__Activity_Diagram_3cc508a1.pdf), [Sequence Diagram](public/assets/aistudio/Sequence_Diagram_2246b310.pdf) |
| Lớp, trạng thái và dữ liệu | [Chương 5 – Phân tích](public/assets/aistudio/Ch5.PhanTich.1_f749c6c1.pdf), [Chương 6 – Thiết kế dữ liệu lưu trữ](public/assets/aistudio/Ch__ng_6_-_1_74384776.pdf) |
| Kiến trúc và giao diện | [Chương 6 – Thành phần, triển khai, cộng tác, hoạt động](public/assets/aistudio/Ch__ng_6_-_S_____th_nh_ph_n__tri_n_khai__c_ng_t_c__ho_t___ng_c6123088.pdf), [Thiết kế giao diện](public/assets/aistudio/Thi_t_k__giao_di_n_a7ba1cab.pdf) |

