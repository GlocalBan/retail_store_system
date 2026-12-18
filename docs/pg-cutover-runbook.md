# Chuyển ERP và Gateway từ SQLite sang PostgreSQL

Chỉ người phụ trách phát hành được chuyển tuyến sau khi quản lý cửa hàng và người phụ trách dữ liệu ký xác nhận. Ghi lại thời điểm đóng ghi theo giờ Việt Nam, phiên bản ứng dụng, mã cặp sao lưu, kết quả đối chiếu và quyết định mở lại.

**Phạm vi.** Profile `cutover` chạy API ERP ở `backend:3000` và Gateway ở `supplier-gateway:4174` trong mạng riêng. Mỗi dịch vụ đăng nhập trực tiếp trên PostgreSQL. ERP chỉ phục vụ API trong profile này. Cần kiểm tra tuyến giao diện và các nghiệp vụ còn phụ thuộc SQLite trước khi mở bán. Không cho hai hệ thống cùng ghi.

**Trước migration ERP 006.** Cụm mới cài sẵn `pg_trgm` trong bước khởi tạo. Trên cụm hiện hữu, DBA hoặc superuser kết nối `retailflow_erp`, chạy `SET search_path = retailflow_erp_app;` rồi `CREATE EXTENSION IF NOT EXISTS pg_trgm;`. Dùng kết nối mới của ứng dụng để chạy câu lệnh sau. Dừng nếu kết quả khác một dòng. DBA cần kiểm tra schema của extension và quyền tra cứu. Giữ nguyên quyền tối thiểu của ứng dụng.

```sql
SELECT opcname FROM pg_opclass
WHERE opcname = 'gin_trgm_ops' AND pg_opclass_is_visible(oid);
```

### Kiểm tra trước migration ERP 004 trên cụm hiện hữu

Sau khi khóa ghi và sao lưu, trước khi khởi động bản mới, người phụ trách dữ liệu chạy truy vấn chỉ đọc dưới đây trong schema ERP đã áp dụng 003. Chỉ mục `cashier_shifts_one_open_per_cashier` của 004 áp dụng cho **mỗi thu ngân trên mọi chi nhánh và quầy**. Kiểm tra từng chi nhánh riêng lẻ có thể bỏ sót ca trùng.

```sql
BEGIN READ ONLY;
SET LOCAL search_path = retailflow_erp_app;
SELECT set_config('app.scope_mode', 'global', true);
SELECT cashier_id, count(*) AS open_count,
       array_agg(id ORDER BY opened_at, id) AS shifts,
       array_agg(branch_id ORDER BY opened_at, id) AS branches,
       array_agg(register_id ORDER BY opened_at, id) AS registers
FROM cashier_shifts
WHERE status = 'DangMo'
GROUP BY cashier_id
HAVING count(*) > 1;
ROLLBACK;
```

Nếu truy vấn lỗi hoặc trả về bất kỳ thu ngân nào, dừng nâng cấp. Giữ khóa ghi đối với giao dịch bán hàng. Đối chiếu từng ca với nhật ký mở quầy, hóa đơn, thanh toán, hoàn tiền và tiền mặt thực đếm. Quản lý xác nhận bằng biên bản ca nào còn hoạt động. Dùng quy trình chốt ca của phiên bản hiện hành dưới quyền được phê duyệt để chốt từng ca dư, lưu chênh lệch và bằng chứng đối soát. Không xóa ca, tự chọn ca mới nhất hoặc sửa thẳng trạng thái. Nếu chưa thể đối soát, giữ nguyên bản hiện hành. Khóa lại toàn bộ thao tác ghi, chạy lại truy vấn và chỉ áp dụng 004 khi kết quả có 0 dòng và sổ ca khớp.

## 1. Chuẩn bị và đóng ghi

- Chạy `npm ci --ignore-scripts` từ lockfile trên máy triển khai sạch có Node 24 và Docker Linux. Giữ nguyên mã và thư viện trong suốt ca chuyển. Kiểm tra đủ RAM, dung lượng tạm cho hai bản SQLite, đích trống và cửa sổ bảo trì bằng một lần chạy thử ở quy mô tương đương. `node scripts/verify-pg-compose.cjs` chỉ dùng cụm dùng một lần, tuyệt đối không trỏ vào cụm vận hành.
- Nạp từ kho bí mật vào phiên riêng các biến `POSTGRES_PASSWORD`, `ERP_PASSWORD`, `GATEWAY_PASSWORD`, `JWT_SECRET`, `B2B_PARTNER_ID`, `B2B_WEBHOOK_SECRET`, `SUPPLIER_OPERATOR_PASSWORD`. Hai URL `DATABASE_URL` và `GATEWAY_DATABASE_URL` dùng máy `postgres`, cổng 5432, lần lượt là `retailflow_erp_app` trên `retailflow_erp` và `retailflow_gateway_app` trên `retailflow_gateway`. Mã hóa ký tự đặc biệt trong URL. Giữ đúng mã đối tác, khóa HMAC và khóa JWT hiện hành. Không in môi trường, URL, token, nội dung bản sao hoặc cấu hình đã nội suy.
- Đồng bộ các hàng đợi POS offline, ghi nhận đơn còn treo, chốt ca và chặn yêu cầu mới từ quầy lẫn nhà cung cấp. Chờ worker hoàn tất, không còn lease đang chạy. Lưu bản sao ERP và Gateway cùng mốc, kiểm thử phục hồi trên bản sao riêng. Xác nhận tên dự án SQLite cũ trong `RF_SQLITE_PROJECT` và đường dẫn tuyệt đối của thư mục sao lưu riêng trong `RF_FROZEN_DIR`.
- Các đoạn PowerShell dưới đây chạy nối tiếp trong cùng phiên tại gốc repo. Dùng đúng cấu hình và volume cũ cho SQLite. Mẫu này giả định dự án cũ dùng profile `b2b` và đã nhận đủ biến từ môi trường.

```powershell
$ErrorActionPreference = 'Stop'
$env:COMPOSE_DISABLE_ENV_FILE = '1'
if (!$env:RF_SQLITE_PROJECT -or !$env:RF_FROZEN_DIR -or $env:RF_SQLITE_PROJECT -eq 'rf-pg-live') { throw 'Kiểm tra lại dự án và thư mục' }
$old = @('-p',$env:RF_SQLITE_PROJECT,'-f','docker-compose.yml','--profile','b2b')
$pg = @('-p','rf-pg-live','-f','docker-compose.pg.yml','--profile','migration','--profile','cutover')
function Invoke-RetailCompose {
  docker compose @args
  if ($LASTEXITCODE -ne 0) { throw 'Dừng chuyển đổi' }
}
Invoke-RetailCompose @pg config --quiet
Invoke-RetailCompose @old ps
Invoke-RetailCompose @old stop frontend backend supplier-gateway db
Invoke-RetailCompose @old ps --all
```

Sau khi mọi tiến trình ghi đã dừng, chụp đồng thời hai volume SQLite bằng công cụ sao lưu đã phê duyệt. Giữ nguyên volume cũ. Xuất bản sao vật lý thành `erp.db` và `gateway.db` trong thư mục chỉ chứa cặp này, kèm mọi tệp `-wal`, `-shm` còn tồn tại theo cùng tên mới. Không xóa sidecar, không ép checkpoint. Dừng nếu có `-journal` hoặc bản kê khác với bản đã lưu. Khóa quyền ghi thư mục. Tính SHA-256 trước khi mở bất kỳ bản sao nào.

```powershell
function Get-RetailSeal {
  $items = Get-ChildItem -LiteralPath $env:RF_FROZEN_DIR -File
  foreach ($db in 'erp.db','gateway.db') {
    if ($items.Name -notcontains $db) { throw 'Thiếu nguồn SQLite' }
  }
  if ($items.Name -notmatch '^(erp|gateway)\.db(-wal|-shm)?$') { throw 'Tệp nguồn ngoài danh sách' }
  ($items | Sort-Object Name | ForEach-Object {
    $_.Name + '=' + (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
  }) -join ','
}
$seal = Get-RetailSeal
$seal
Invoke-RetailCompose @pg up -d --wait --wait-timeout 100 postgres
Invoke-RetailCompose @pg ps
```

Lưu bản kê trong kho kiểm soát truy cập. PostgreSQL phải healthy, không có ánh xạ cổng host. Nếu đích đã có dữ liệu, giữ nguyên để điều tra và cấp đích trống khác.

## 2. Chạy thử, chuyển dữ liệu và đối chiếu

```powershell
$job = @('run','--rm','--no-deps','-T','-v',($env:RF_FROZEN_DIR + ':/source:ro'),
         'migrator','--erp-sqlite','/source/erp.db','--gateway-sqlite','/source/gateway.db')
$plan = (Invoke-RetailCompose @pg @job --dry-run) | ConvertFrom-Json
if (!$plan.ok -or !$plan.sourceUnchanged -or $plan.erp.order.Count -ne 64 -or $plan.gateway.order.Count -ne 7) { throw 'Kế hoạch không hợp lệ' }
function Test-RetailReport($report) {
  if (!$report.ok -or !$report.sourceUnchanged -or (Get-RetailSeal) -ne $seal) { throw 'Nguồn thay đổi hoặc đối chiếu lỗi' }
  foreach ($track in 'erp','gateway') {
    $expected = if ($track -eq 'erp') { 64 } else { 7 }
    $pairs = @($report.$track.tables.PSObject.Properties)
    if (!$report.$track.match -or $pairs.Count -ne $expected) { throw 'Thiếu bảng hoặc lệch tổng sổ' }
    foreach ($pair in $pairs) {
      if (!$pair.Value.match -or $pair.Value.source.count -ne $pair.Value.target.count -or $pair.Value.source.sha256 -cne $pair.Value.target.sha256) { throw $pair.Name }
    }
  }
}
$load = (Invoke-RetailCompose @pg @job) | ConvertFrom-Json
Test-RetailReport $load
$check = (Invoke-RetailCompose @pg @job --verify-only) | ConvertFrom-Json
Test-RetailReport $check
```

Đọc báo cáo trước khi bật worker. Đối chiếu cả tồn theo lô, số dư công nợ, ca tiền, tổng đơn và số sự kiện hai chiều. `stockMismatches` phải bằng 0. Kiểm tra `$load.erp.sequences` có 14 identity, 6 chứng từ gồm `payable_doc_seq`, Gateway có 0 identity. Không dùng `--truncate-target` để xử lý lỗi vận hành. Hai database commit riêng rẽ. Nếu một bên thất bại, cô lập cả hai, bảo toàn chứng cứ, lập lại từ cặp nguồn đã niêm phong trên hai đích trống.

Dùng phiên SQL của vai trò ứng dụng ERP mới, chưa đặt phạm vi. Cần 47 bảng ép RLS, cả hai số dòng bằng 0 và hai cờ đặc quyền đều false.

```sql
SELECT count(*) FROM pg_class
WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r'
  AND relrowsecurity AND relforcerowsecurity;
SELECT (SELECT count(*) FROM orders), (SELECT count(*) FROM product_batches);
SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;
```

## 3. Khởi động và kiểm tra trước khi mở ghi

Chạy `node scripts/verify-pg-compose.cjs` trên máy diễn tập trước ngày chuyển. H-P5 dùng tài khoản tạm để đăng nhập qua giao diện trên PostgreSQL và đối chiếu sổ. Không dùng dữ liệu thật hoặc tệp override trình duyệt khi triển khai.

Kiểm tra `/healthz` và `/readyz` của ERP và Gateway. Chỉ chuyển lưu lượng khi cả hai trả 200 cho cả hai đường dẫn. Đăng nhập ERP qua `POST /api/auth/login`, kiểm tra `GET /api/system/runtime-metrics` bằng ADMIN, theo dõi pool và số sự kiện chờ. Đăng xuất và xác nhận phiên cũ nhận 401. Khi dừng bằng SIGTERM, chờ readiness trả 503, các yêu cầu và worker kết thúc, pool đóng rồi mới chuyển hệ thống.

```powershell
Invoke-RetailCompose @pg up -d --wait --wait-timeout 90 backend supplier-gateway
Invoke-RetailCompose @pg ps
foreach ($svc in 'backend','supplier-gateway') {
  Invoke-RetailCompose @pg exec -T $svc node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health',{signal:AbortSignal.timeout(5000)}).then(r=>{console.log(r.status);process.exit(r.status===200?0:1)})"
}
```

- Ba dịch vụ healthy, không công bố cổng. Từ máy khách nội bộ được cấp quyền, kiểm tra `GET /api/shifts/current` và `GET /api/products` với JWT đúng quầy, `X-Branch-Id` đúng chi nhánh. Gateway dùng `POST /api/auth/login` rồi `GET /api/orders`. Quản trị ERP dùng `GET /api/system/backup`, kiểm tra digest và đủ 64 bảng. Mỗi yêu cầu hợp lệ phải trả 200. Bảo vệ dữ liệu sao lưu như dữ liệu thật.
- Trong diễn tập riêng, mở ca, gọi `POST /api/pos/checkout` với khóa chống trùng, đối chiếu hóa đơn và lô FEFO. Gửi một PO, kiểm tra inbox bên nhận và callback. S5-P4 kiểm tra khi chờ khóa quá hạn phải trả `503 DB_BUSY_RETRYABLE` và `Retry-After: 1`, giữ nguyên sổ. Chỉ thử lại cùng nội dung và khóa sau thời gian chờ.
- Trên dữ liệu thật, kiểm tra đọc trước. Sau khi có phê duyệt, chuyển tuyến nội bộ đã kiểm thử, mở ghi từng chi nhánh và đối chiếu giao dịch thật đầu tiên. Ghi lại thời điểm có thay đổi đầu tiên kể cả B2B. Không chạy lại so sánh với nguồn tĩnh sau khi hệ mới đã thay đổi.

## 4. Phục hồi lệch mốc giữa hai database

Đóng ghi và tạm dừng worker hai phía trước khi so sánh. Sao lưu trạng thái sự cố. Dùng `psql` với vai trò bảo trì đã được cấp quyền, đặt biến `corr`, `branch`, `po` bằng mã tương quan, chi nhánh và mã đơn thực tế. Chạy khối dưới riêng trên từng database. Chỉ dùng phạm vi toàn cục trong phiên bảo trì.

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT set_config('app.scope_mode','global',true);
SELECT partner_id, branch_id, correlation_id, event_id, idempotency_key,
       event_type, status, attempts, lease_until,
       encode(sha256(convert_to(raw_body,'UTF8')),'hex') AS digest
FROM b2b_outbox_events
WHERE branch_id=:'branch' AND correlation_id=:'corr'
ORDER BY created_at,event_id;
SELECT partner_id, branch_id, correlation_id, event_id, idempotency_key,
       event_type, body_digest
FROM b2b_inbox_events
WHERE branch_id=:'branch' AND correlation_id=:'corr'
ORDER BY received_at,event_id;
COMMIT;
```

Ghép outbox bên gửi với inbox bên nhận theo đối tác, chi nhánh, sự kiện và khóa chống trùng. So sánh loại sự kiện, mã tương quan và digest. `DELIVERED` thiếu inbox là dấu hiệu lệch mốc. Inbox đã có nhưng bên gửi còn thử lại có thể do mất phản hồi. Nếu cùng khóa khác digest, thiếu chứng từ gốc, vẫn có lease hoặc trả 409, dừng và chuyển người phụ trách dữ liệu xử lý.

**Kiểm tra ERP** theo từng phiếu nhập để tránh nhân đôi số tiền khi ghép bảng.

```sql
BEGIN READ ONLY;
SELECT set_config('app.scope_mode','global',true);
SELECT p.id,p.status,
  (SELECT count(*) FROM purchase_negotiations n
   WHERE n.purchase_id=p.id AND n.action='SUPPLIER_ACCEPT') AS accepts
FROM purchases p WHERE p.branch_id=:'branch' AND p.id=:'po';
SELECT r.id,r.status,r.b2b_asn_id,count(a.id) AS ap,
       coalesce(sum(a.balance_amount),0) AS due
FROM purchase_receipts r LEFT JOIN supplier_payables a ON a.receipt_id=r.id
WHERE r.branch_id=:'branch' AND r.purchase_id=:'po'
GROUP BY r.id,r.status,r.b2b_asn_id ORDER BY r.id;
SELECT product_id,sum(initial_qty),sum(qty_remaining)
FROM product_batches WHERE branch_id=:'branch' AND purchase_id=:'po'
GROUP BY product_id ORDER BY product_id;
COMMIT;
```

**Kiểm tra Gateway** theo cùng đơn và mã tương quan.

```sql
SELECT o.purchase_id,o.status,o.revision,a.asn_no,
       a.receipt_json::jsonb->>'receiptId' AS grn
FROM gateway_orders o LEFT JOIN gateway_asns a USING(branch_id,purchase_id)
WHERE o.branch_id=:'branch' AND o.purchase_id=:'po' AND o.correlation_id=:'corr'
ORDER BY a.asn_no;
```

| Hướng lệch | Cách đối soát và điều kiện kết thúc |
| --- | --- |
| ERP cũ, Gateway mới | Giữ nguyên PO. Cho worker gửi lại sự kiện gốc đang chờ. Gateway phải nhận ra bản trùng. Nếu ERP mất phản hồi chấp thuận, đối tác gửi lại đúng nội dung gốc có chữ ký mới theo quy trình được duyệt. Với một lần chấp thuận như S5-P5, chỉ có một PO, một `SUPPLIER_ACCEPT`, trạng thái `DaThongNhat` và `AGREED`. |
| Gateway cũ, ERP mới | So khớp ASN, hóa đơn và GRN trước. Nếu Gateway thiếu xác nhận, phát lại `GRN_RECEIVED` từ ERP. Mã GRN bên Gateway phải khớp ERP. So sánh trước và sau từng phiếu, số dư AP và lô phải giữ nguyên. Không tạo lại GRN hoặc duyệt nhập lần hai. |

Mở lại có kiểm soát từng luồng theo thứ tự chứng từ. Với `PENDING` hoặc `RETRYING`, chờ worker. Chỉ với `DEAD_LETTER`, gọi `POST /api/b2b/outbox/{eventId}/replay` trên bên gửi bằng phiên hợp lệ. ERP yêu cầu `PURCHASE_APPROVE` và `X-Branch-Id` đúng phạm vi, Gateway yêu cầu phiên nhà cung cấp. Đợi `DELIVERED` rồi chạy lại các truy vấn. Giữ nguyên `event_id`, khóa và nội dung. API không hỗ trợ phát lại tùy ý bản đã `DELIVERED`. S5-P5 dùng bộ gửi nội bộ trong môi trường thử. Nếu không thể lấy lại phản hồi đã ký an toàn, khôi phục cặp cùng mốc và đối soát phần phát sinh trước khi mở ghi. Không sửa tay trạng thái hoặc xóa inbox.

## 5. Quay về SQLite

Dừng ngay nếu lệch dù một bảng, một tổng sổ, một SHA-256 nguồn, sai quyền RLS, trùng chứng từ, âm tồn, lỗi khởi động sau 90 giây hoặc bất kỳ kiểm tra bắt buộc nào thất bại. Chặn lưu lượng và worker. Giữ lại PostgreSQL để điều tra. Không xóa volume.

```powershell
Invoke-RetailCompose @pg stop backend supplier-gateway
Invoke-RetailCompose @pg ps --all
if ((Get-RetailSeal) -ne $seal) { throw 'Cặp sao lưu thay đổi' }
```

**Điểm dừng bắt buộc.** Chỉ quay lại tức thời nếu chưa phát sinh giao dịch thật hoặc sự kiện mới cần giữ. Nếu đã phát sinh, sao lưu cả hai database PostgreSQL, lập danh sách chênh lệch từ lúc đóng ghi, đối soát từng đơn, ca, lô, AP, điểm và sự kiện với quản lý. Chỉ chuyển tuyến khi đã phục hồi, kiểm tra và ký duyệt toàn bộ phần chênh. CLI chỉ hỗ trợ chiều SQLite sang PostgreSQL.

Trước khi chạy lại, xác minh volume cũ còn nguyên và đúng bản kê đã lưu. Kiểm tra `PRAGMA integrity_check` trả `ok` và `PRAGMA foreign_key_check` không có dòng trên bản sao làm việc của mỗi nguồn. Không mở tệp đã niêm phong để thử ghi. Dùng `start` cho đúng các container SQLite đã dừng ở bước 1.

```powershell
Invoke-RetailCompose @pg stop postgres
Invoke-RetailCompose @old start --wait --wait-timeout 90 db backend supplier-gateway frontend
Invoke-RetailCompose @old ps
foreach ($svc in 'backend','supplier-gateway') {
  Invoke-RetailCompose @old exec -T $svc node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health',{signal:AbortSignal.timeout(5000)}).then(r=>{console.log(r.status);process.exit(r.status===200?0:1)})"
}
if ((Get-RetailSeal) -ne $seal) { throw 'Sai bản kê sau phục hồi' }
```

Đăng nhập lại ERP và Gateway, so sánh ca, hóa đơn cuối, tồn lô, công nợ và đơn nhà cung cấp với biên bản đóng ghi đã điều chỉnh. Chỉ mở lại tuyến SQLite sau khi xác nhận không còn worker PostgreSQL và không có giao dịch bị mất hoặc ghi hai lần.

## Giữ bản phát hành và quay lui image

CD chạy theo thứ tự `verify-release` → `publish` (ERP và Gateway) → `record-release` → `retain-releases` cho tag ổn định `vMAJOR.MINOR.PATCH` đã xác minh trên `main`. `record-release` tạo GitHub Release nếu chưa có; nếu đã công bố, giữ nguyên ghi chú và bổ sung khối digest được quản lý. Cả hai tham chiếu `ghcr.io/glocalban/retail_store_system@sha256:…` và `ghcr.io/glocalban/retail_store_system-gateway@sha256:…` phải gắn với cùng commit đã kiểm thử. Chạy lại với cùng digest không thay đổi Release; digest hoặc commit khác, Release nháp/thử nghiệm hay tag thay đổi đều dừng trước retention. Các bản build main thông thường và tag không ổn định không tạo Release tự động, không chạy retention.

**Cấu hình GHCR (environment `ghcr-release`).** Giữ riêng quyền phát hành và quyền lưu giữ:

| Đích | Cấu hình | Quyền tối thiểu |
| --- | --- | --- |
| GitHub Release | `GITHUB_TOKEN` tích hợp, `contents: write` chỉ ở hai job ghi Release và retention | Ghi Release của repo; không dùng token package để ghi Release |
| Xuất bản ERP và Gateway | Variable `GHCR_PUBLISH_USERNAME`, secret `GHCR_PUBLISH_TOKEN` hiện có | `write:packages`, tài khoản có quyền ghi cả hai gói |
| REST packages và đọc OCI manifest | Variable `GHCR_RETENTION_USERNAME`, secret `GHCR_RETENTION_TOKEN` dành riêng cho retention | PAT classic với `read:packages` + `delete:packages`; tài khoản sở hữu PAT có quyền admin trên cả hai gói |

Trong **Settings → Environments → ghcr-release**, chỉ cho phép branch `main` theo [RF-04](specs/security-upgrade-remediation-spec.md). Trên cả hai gói của GlocalBan, `retail_store_system` và `retail_store_system-gateway`, kiểm tra liên kết với repo nguồn và tắt kế thừa quyền. Trong **Manage Actions access**, bỏ Write/Admin của repo, chỉ giữ Read nếu cần pull. Quyền admin để dọn phiên bản thuộc về tài khoản sở hữu PAT retention. Không cấp quyền này cho repo. Lưu riêng hai PAT trong environment và không in giá trị hoặc header xác thực.

Kiểm tra visibility của từng gói. Nếu một trong hai gói là private, dùng PAT của chủ gói `GlocalBan` và đặt `GHCR_RETENTION_USERNAME` tương ứng. Script xác nhận tài khoản bằng `GET /user` trước khi dùng `/user/packages/container/<gói>/versions`. Với tài khoản khác, đường dẫn `/users/GlocalBan/packages/container/<gói>/versions` chỉ dành cho việc đọc các gói public. Không đổi visibility để khắc phục 403/404. Tham khảo [API Packages](https://docs.github.com/en/rest/packages/packages) và [quyền GitHub Packages](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages).

**Kiểm tra chỉ đọc trước khi cho phép retention.** Lượt đầu do bot chuyển tiếp từ tag mới vẫn là lượt duy nhất được phép áp dụng; lượt phát hành tag thủ công hoặc chạy lại chỉ mô phỏng retention, nhưng các bước phát hành trước đó vẫn chạy. Để kiểm tra độc lập mà không phát hành hay xóa, nạp `GITHUB_TOKEN` chỉ đọc Release của repo, `GHCR_RETENTION_USERNAME` và `GHCR_RETENTION_TOKEN` (PAT classic chỉ `read:packages` cho diễn tập) từ kho bí mật vào phiên riêng tại gốc repo rồi chạy:

```sh
node scripts/release-retention.cjs --dry-run
```

Dry-run phải có hai dòng `INVENTORIED` với đúng tên và số phiên bản của từng gói (phân trang đầy đủ), kết quả `pruned: 0` và không gặp 401/403, kể cả khi chưa vượt ngưỡng. Lỗi quyền hoặc manifest buộc dừng. Không nhầm đọc thành công với xác nhận quyền xóa: kiểm tra phạm vi PAT và vai trò admin qua cấu hình, không thử xóa để kiểm chứng. Không dùng `--allow-unpublished-gateway` để nghiệm thu khi cả hai gói đã tồn tại. Nếu đọc thiếu, kiểm tra tài khoản, scope và visibility rồi chạy lại dry-run. Nếu lỗi xảy ra trong lúc dọn, kiểm tra log từng thao tác vì các yêu cầu xóa riêng lẻ có thể đã hoàn tất.

- Trước lần nâng cấp đầu, xác minh nguồn migration với bản phát hành tin cậy. Lần khởi động đầu điền checksum còn thiếu. Khi có lỗi checksum, dừng chuyển đổi và đối chiếu đúng tệp của bản phát hành, kể cả ký tự xuống dòng. Giữ nguyên lịch sử migration.
- Triển khai `ghcr.io/glocalban/retail_store_system` và `ghcr.io/glocalban/retail_store_system-gateway` theo cùng SHA. Đối chiếu riêng từng digest trong GitHub Release và CD, kiểm tra quyền ghi cả hai gói của tài khoản phát hành và kiểm tra `/readyz` của cả hai trước khi mở ghi.
- Định kỳ dùng `POST /api/system/housekeeping` với `{}` để ghi nhận số lượng. Nếu cần dọn, gửi `dryRun=false` theo từng lô. Đối chiếu số đã xóa, giữ nguyên nhật ký và bản ghi B2B.
- N−2 áp dụng riêng cho hai gói. Khi Gateway chưa phát hành, chỉ chế độ mô phỏng có thể dùng thêm `--allow-unpublished-gateway` để ghi nhận `UNPUBLISHED_404`. Lỗi quyền, lỗi registry hoặc loại manifest lạ phải được xử lý trước khi dọn.
- N−2 giữ tối thiểu ba phiên bản ổn định mới nhất theo SemVer ngoài các mốc. Mọi mốc đầu phiên bản lớn như `v1.0.0` và `v2.0.0` được giữ thêm vĩnh viễn. Bản nháp và bản thử nghiệm nằm ngoài cửa sổ. Nếu có tối đa ba bản ổn định ngoài mốc, không xóa gì. Không bao giờ xóa Git tag.
- GHCR giữ `latest`, các bí danh phiên bản, SHA và digest của bản giữ lại (kể cả tham chiếu `@sha256` trong ghi chú cũ như `v2.1.0`), hai image SHA mới nhất của main, manifest con và các bản tải lên trong 24 giờ qua. Chỉ xét image cũ dư và GitHub Release dư. Đọc log `KEPT`, `WOULD_PRUNE`, `PRUNED` để phân biệt dự kiến và kết quả.
- Nếu chưa có GitHub Release ổn định cho tag vừa xuất, hoặc record SHA/digest không khớp cả hai gói, giữ nguyên dữ liệu. Khi vượt cửa sổ, token phải đọc được manifest và có quyền quản trị package để xóa phiên bản. Nếu gặp 403, kiểm tra quyền và nhật ký trước khi xử lý tiếp. Các lệnh xóa qua API không phải một giao dịch chung.

**Quay lui ứng dụng.** Đối chiếu digest đã phát hành, cấu hình và tính tương thích schema trước khi đổi image. Với Compose ba tầng của repo, giữ nguyên frontend, dịch vụ dữ liệu, mạng và volume. Thay `2.0.0` bằng phiên bản cần khôi phục trong mẫu `ghcr.io/glocalban/retail_store_system:<version>`. Lệnh PowerShell sau chạy image standalone ở chế độ chỉ API cho backend.

```powershell
'{"services":{"backend":{"image":"ghcr.io/glocalban/retail_store_system:2.0.0","environment":{"RETAILFLOW_API_ONLY":"1"}}}}' | docker compose -f docker-compose.yml -f - up -d --no-deps --no-build --pull always --wait backend
```

Lệnh này không hoàn tác cơ sở dữ liệu. Giữ cấu hình override cùng hồ sơ triển khai nếu tiếp tục dùng phiên bản cũ. Kiểm tra `/readyz`, ca và tồn kho trước khi mở lại.
