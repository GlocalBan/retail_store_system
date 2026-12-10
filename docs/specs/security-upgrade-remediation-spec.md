# Đặc tả khắc phục an ninh và xác minh nâng cấp RetailFlow

## 1. Metadata và baseline

- Repository `GlocalBan/retail_store_system`. HEAD được audit là `2f85e79`. Các kết quả dưới đây áp dụng cho working tree tại thời điểm audit, gồm phần kiểm thử bổ sung trong Steps 2–3.
- Mức sẵn sàng **BLOCKED cho production**. Ba điều kiện chặn trực tiếp là RF-01, RF-02 và RF-03. Trạng thái trong ma trận phản ánh từng phát hiện qua Steps 1–4.
- Epic theo dõi [#29](https://github.com/GlocalBan/retail_store_system/issues/29). Các wave là [#26](https://github.com/GlocalBan/retail_store_system/issues/26), [#27](https://github.com/GlocalBan/retail_store_system/issues/27), [#25](https://github.com/GlocalBan/retail_store_system/issues/25) và [#28](https://github.com/GlocalBan/retail_store_system/issues/28), theo thứ tự thực hiện.

| Phạm vi | Bằng chứng đã ghi nhận |
|---|---|
| Lint và hồi quy | `npm run lint` đạt trên 126 file. Baseline trước Step 2 là 189/189. Sau Step 2 đạt 197/197. Sau Step 3 đạt 202/202, 0 fail, 0 skip. |
| Browser | `npm run test:browser` trên Edge Chromium ở Step 4, exit 0, 93 dòng `PASS`, không có lỗi browser chưa xử lý. |
| Docker, proxy và SQLite | `node scripts/verify-3tier-compose.cjs --browser --security` trên stack cô lập. Cả 3 service healthy, health qua Nginx trả `200`, các đường dẫn nội bộ đã kiểm trả `404`, backup/restore vượt qua kiểm tra toàn vẹn và project dùng thử đã dọn sạch. Phép kiểm filesystem của ba image không ghi nhận file cấu hình môi trường, DB cục bộ hoặc giá trị secret được cấu hình sẵn. |
| Lockfile | 9/9 tarball npm khớp SHA-512, tên và phiên bản. Root và 9 tarball đã kiểm không khai báo hook `preinstall`, `install` hoặc `postinstall`. |
| Chỉ dẫn AI | Quét 10 file trong working tree, gồm các file bị Git ignore. Có 0 ký tự ẩn và 0 mẫu shell hoặc truy cập secret bị gắn cờ. |

`Open` là hành vi hoặc khoảng trống đã xác nhận cần khắc phục. `Unverified` là mục cần bằng chứng từ môi trường cô lập hoặc kiểm tra vận hành được chủ hệ thống cho phép. Phạm vi tệp ở mục 3 là đề xuất cho các đợt triển khai sau.

## 2. Ma trận truy vết

| ID | Mức độ | Trạng thái bắt đầu | GitHub Issue | Nguồn bằng chứng | Wave |
|---|---|---|---|---|---|
| RF-01 | Critical | Đã có bootstrap và guard production trên main | [#26](https://github.com/GlocalBan/retail_store_system/issues/26) | `src/server/dal/database.js:1320`, `src/server/dal/database.js:1337`, `scripts/bootstrap-admin.cjs` | 1 |
| RF-02 | High | Đã có kiểm tra khóa JWT trên main | [#26](https://github.com/GlocalBan/retail_store_system/issues/26) | `src/server/bll/security.js:14`, `.env.example`, `tests/wave1-security-blockers.test.js` | 1 |
| RF-03 | High | Open · chờ SHA nguồn được duyệt và bằng chứng CI của PR đồng bộ | [#26](https://github.com/GlocalBan/retail_store_system/issues/26) | `.github/workflows/sync.yml:3`, `tests/wave1-security-blockers.test.js` | 1 |
| RF-04 | High | Đã kiểm bản vá trên baseline Wave 1. Chờ cấu hình `ghcr-release` và quyền package trước merge | [#27](https://github.com/GlocalBan/retail_store_system/issues/27) | `.github/workflows/cd.yml`, `tests/wave2-release-pos-security.test.js` | 2 |
| RF-05 | High | Đã vá và kiểm cục bộ | [#27](https://github.com/GlocalBan/retail_store_system/issues/27) | `src/server/routes/api.js`, `src/server/bll/salesService.js`, `tests/wave2-release-pos-security.test.js` | 2 |
| RF-06 | Medium | `L1_RUNTIME` · Compose cô lập | [#25](https://github.com/GlocalBan/retail_store_system/issues/25) | `docker-compose.yml`, `docker/frontend/Dockerfile` | 3 |
| RF-07 | Medium | `L2_TEST_PROOF` · Hồi quy cấu hình gate | [#25](https://github.com/GlocalBan/retail_store_system/issues/25) | `.github/workflows/ci.yml`, `.github/workflows/cd.yml`, `scripts/verify-3tier-compose.cjs` | 3 |
| RF-08 | Medium | `L3_STATIC_SOURCE` · SHA đối chiếu tag nguồn | [#25](https://github.com/GlocalBan/retail_store_system/issues/25) | `.github/workflows/ci.yml`, `.github/workflows/cd.yml`, `.github/workflows/sync.yml` | 3 |
| RF-09 | Medium | `L2_TEST_PROOF` · Lỗi khóa và retry | [#25](https://github.com/GlocalBan/retail_store_system/issues/25) | `src/server/dal/dbAdapter.js`, `src/server/middleware/rbac.js`, `tests/step2-retail-invariants.test.js` | 3 |
| RF-10 | Medium | `L2_TEST_PROOF` · Diễn tập hai chiều | [#28](https://github.com/GlocalBan/retail_store_system/issues/28) | `tests/b2b-dual-service.test.js` | 4 |
| RF-11 | Medium | Proxy cô lập đã kiểm, ingress triển khai `NOT_VERIFIED` | [#28](https://github.com/GlocalBan/retail_store_system/issues/28) | `docker/frontend/nginx.conf`, `scripts/verify-3tier-compose.cjs` | 4 |
| RF-12 | Low | `L2_TEST_PROOF` · Kiểm tra số nguyên | [#25](https://github.com/GlocalBan/retail_store_system/issues/25) | `src/server/bll/systemService.js`, `tests/step3-web-storage-controls.test.js` | 3 |

`tests/step2-retail-invariants.test.js` và `tests/step3-web-storage-controls.test.js` cung cấp bằng chứng hồi quy cho các hợp đồng API và dữ liệu.

## 3. Đặc tả triển khai theo wave

### Wave 1 — Điều kiện chặn phát hành

#### RF-01 — Bootstrap quản trị production

- **Nguyên nhân.** `openDatabase()` gọi `seedCoreData()` khi khởi động. Khi bảng người dùng trống, nhánh seed tạo tài khoản `ADMIN` trạng thái `ACTIVE` với thông tin mẫu và không buộc đổi mật khẩu. Nhánh này chưa tách theo môi trường.
- **Hợp đồng đích.** Production mới chỉ cấp tài khoản đầu tiên qua quy trình bootstrap được chủ hệ thống phê duyệt. Bootstrap có thể chạy lại an toàn và không nhân đôi tài khoản. Nâng cấp giữ nguyên người dùng hợp lệ. Tài khoản seed đã tồn tại cần được kiểm kê và xử lý có phê duyệt.
- **Phạm vi tối thiểu.** `src/server/dal/database.js`, entry point bootstrap nếu cần, test startup và các fixture demo đang phụ thuộc seed. Cập nhật phần khởi tạo trong tài liệu vận hành khi hợp đồng được chốt.
- **Hồi quy và nghiệm thu.** Chạy `npm run test:prod`, `npm run lint` và `npm test`. Trên DB trống, kiểm cả thiếu bootstrap, bootstrap hợp lệ rồi chạy lại, và demo fixture được bật tường minh. Trên bản sao lịch sử, người dùng hợp lệ vẫn đăng nhập được. Hoàn tất khi production không kích hoạt tài khoản mẫu và bằng chứng bootstrap không chứa thông tin xác thực.

#### RF-02 — JWT secret theo môi trường

- **Nguyên nhân.** Kiểm tra production dựa vào ngưỡng độ dài. Phép thử cho thấy placeholder công khai trong cấu hình mẫu vượt ngưỡng và được chấp nhận.
- **Hợp đồng đích.** Startup production từ chối khóa thiếu, khóa ngắn và giá trị mẫu đã biết. Khóa do môi trường cấp riêng được chấp nhận. Giữ nguyên hợp đồng JWT, thời hạn phiên và quy trình xoay khóa đã phê duyệt.
- **Phạm vi tối thiểu.** `src/server/bll/security.js`, `.env.example` nếu cần đổi placeholder, kiểm thử startup production và hướng dẫn cấp cấu hình.
- **Hồi quy và nghiệm thu.** `npm run test:m1`, `npm run test:prod`, `npm run lint` và `npm test`. Kiểm startup bằng biến môi trường fixture với mỗi nhóm giá trị. Hoàn tất khi test quan sát kết quả chấp nhận hoặc từ chối mà output không chứa giá trị khóa.

#### RF-03 — Đồng bộ repo theo SHA được duyệt

- **Nguyên nhân.** Workflow thủ công có quyền ghi, lấy HEAD động của nguồn và đẩy trực tiếp kết quả hợp nhất. Quyền bypass thực tế chưa được xác minh.
- **Hợp đồng đích.** Phiên đồng bộ nhận một commit nguồn bất biến đã duyệt. Nhánh đích đi qua PR và required checks. Hồ sơ xác nhận repo nguồn, SHA, người duyệt, đích và quyền ghi dùng trong quy trình.
- **Phạm vi tối thiểu.** `.github/workflows/sync.yml` và hướng dẫn đồng bộ. Thay đổi ruleset hoặc quyền GitHub là thao tác vận hành cần chủ repo phê duyệt riêng.
- **Hồi quy và nghiệm thu.** So YAML và lịch sử theo `git diff --check`. Trong môi trường thử được phê duyệt, đối chiếu PR với SHA đầu vào, kiểm trường hợp SHA vắng hoặc sai nguồn và xác nhận required checks thực sự chạy trước merge. Hoàn tất khi có phê duyệt của chủ repo và bằng chứng về quyền ghi tối thiểu.

#### Bằng chứng Wave 1 trong working tree

| Hạng mục | Kết quả |
|---|---|
| RF-01 | Smoke production trên SQLite tạm đạt health `200`, có `0` người dùng và `0` tài khoản ADMIN. Đăng nhập demo trả `401`. Sau bootstrap có đúng `1` ADMIN hoạt động và đăng nhập trả `200`. Mật khẩu yếu bị từ chối, chạy lặp không tạo thêm tài khoản, DB lịch sử giữ được người dùng hiện có và khóa ngoại sạch. Probe trong image backend production xác nhận CLI được đóng gói và tạo được quản trị viên đầu tiên. |
| RF-02 | Placeholder hiện tại bị từ chối trước khi tạo SQLite. Kiểm thử cũng từ chối placeholder cũ, khóa thiếu, khóa ngắn, mẫu trong denylist và chuỗi lặp. Khóa ngẫu nhiên fixture được chấp nhận. Các smoke CI/CD dùng khóa tạo riêng cho mỗi lượt chạy. |
| RF-03 | YAML đã qua kiểm thử cấu trúc và kiểm cú pháp phần shell. Job chạy thủ công với `upstream_sha` gồm đúng 40 ký tự hex viết thường qua biến môi trường, kiểm bảo vệ `main`, chỉ push nhánh đồng bộ và tạo PR. Đã xác minh `main` được bảo vệ cho cả admin, bắt buộc PR và ba job CI của GitHub Actions. Quyền cho Actions tạo PR đã bật, quyền token mặc định vẫn là `read`. **[UNVERIFIED / OWNER ACTION]** Workflow PR-only đã có trên `main`. Chủ repo cần duyệt một SHA nguồn chưa tích hợp và xác nhận đích, người duyệt, quyền ghi và bypass. Cần lưu bằng chứng PR đồng bộ và ba required checks trên chính PR đó. |
| Hồi quy | `npm run test:wave1` đạt 6/6. `npm test` đạt 208/208 với 0 fail và 0 skip, giữ đủ 202 ca baseline. `npm run lint` đạt 128 file JS. `npm run test:browser` đạt 93 dòng `PASS`, không có lỗi browser chưa xử lý. Verifier Compose ba tầng và B2B đều đạt và đã dọn project thử. |

Màn hình đăng nhập chỉ hiển thị thông tin mẫu với `demoMode: true` do ERP xác nhận. Năm tài khoản seed ở bảng vai trò trong README thuộc ERP dev/test, kể cả `ncc01`. Gateway độc lập dùng thông tin vận hành được cấp riêng. Kiểm kê repo đã hoàn tất. Kiểm kê tài khoản mẫu trên DB đã triển khai cần chủ hệ thống duyệt phạm vi và cách xử lý.

Production vẫn **BLOCKED**. Issue [#26](https://github.com/GlocalBan/retail_store_system/issues/26) và Epic [#29](https://github.com/GlocalBan/retail_store_system/issues/29) tiếp tục theo dõi bằng chứng vận hành.

### Wave 2 — Toàn vẹn phát hành và giao dịch POS

#### RF-04 — Nguồn tin cậy của image phát hành

- **Nguyên nhân.** `packages: write` được cấp ở cấp workflow. Job publish dùng `head_sha` sau CI thành công. Điều kiện hiện tại lọc `main` và chưa ràng buộc tường minh repository nguồn cùng loại sự kiện gốc. Phát hành trái phép chưa được xác minh.
- **Hợp đồng đích.** Chỉ job publish nhận quyền ghi packages. Mỗi kênh kích hoạt được phép có điều kiện repository, ref, event, SHA và bằng chứng CI cụ thể. Digest phát hành truy vết được về commit đã kiểm.
- **Phạm vi tối thiểu.** `.github/workflows/cd.yml` và giao diện trạng thái từ `.github/workflows/ci.yml` nếu cần. Giữ hợp đồng image `standalone`.
- **Hồi quy và nghiệm thu.** Rà ma trận sự kiện gồm push hợp lệ, CI thất bại, PR, tag và workflow thủ công. Xác minh publish trên môi trường được phép và đối chiếu quyền theo job. Hoàn tất khi mọi đường publish hợp lệ có đúng SHA và digest, còn các trường hợp ngoài chính sách dừng trước bước ghi hoặc deploy.

#### RF-05 — Khóa idempotency POS

- **Nguyên nhân.** Route ưu tiên header `Idempotency-Key`, còn `SalesService.checkout()` ưu tiên giá trị ở body. Tác động khi hai nguồn bất đồng chưa được đo.
- **Hợp đồng đích.** Mỗi checkout có một khóa hiệu lực. Giữ khả năng nhận khóa từ từng nguồn hợp lệ và replay phiếu offline cũ. Hai giá trị hợp lệ bất đồng trả lỗi xung đột trước khi ghi hóa đơn, khoản thanh toán, tồn hoặc điểm. Retry hợp lệ trả về đúng hóa đơn cũ.
- **Phạm vi tối thiểu.** `src/server/routes/api.js`, `src/server/bll/salesService.js`, kiểm thử checkout, offline và tài liệu API.
- **Hồi quy và nghiệm thu.** `npm run test:m4`, `npm run test:step2`, `npm test` và `npm run test:browser`. So các ca chỉ header, chỉ body, hai nguồn khớp hoặc bất đồng, cùng nội dung và nội dung thay đổi sau mất phản hồi. Kiểm cả quầy hoặc chi nhánh sai phạm vi. Hoàn tất khi dữ liệu đối soát chỉ có đúng một hóa đơn, tender bằng tổng đơn, tồn/lô khớp và sổ điểm ghi một lần.

#### Bằng chứng Wave 2 trong working tree

| Hạng mục | Kết quả |
|---|---|
| RF-04 | CD tự động chỉ nhận CI thành công từ push lên `main` của chính repo. Push tag `v*` chỉ chuyển tag và SHA sang workflow `workflow_dispatch` trên `main`. Job xác minh tải đủ lịch sử, đối chiếu tag với SHA nhận được và kiểm tra commit thuộc `origin/main`. Job publish đối chiếu lại `HEAD`, dùng credential của environment `ghcr-release` và ghi SHA cùng digest GHCR. Probe Bash với Git tạm qua các ca tag nhẹ, tag có chú thích, thiếu SHA, lệch SHA và tag ngoài `main`. **[UNVERIFIED]** Quyền package, giới hạn environment và digest phát hành cần xác minh trên GitHub. |
| RF-05 | Header và trường body được trim, bỏ qua giá trị rỗng rồi so sánh trước giới hạn 128 ký tự. Route và service cùng dùng một quy tắc. `409 IDEMPOTENCY_KEY_MISMATCH` được trả trước các bước có thể ghi audit hoặc kiểm tra PIN đối chiếu offline. Kiểm thử SQLite trong bộ nhớ ghi nhận `total_changes()` không tăng khi hai khóa lệch. Replay hợp lệ giữ đúng một hóa đơn 80.000 ₫, hai tender tổng 80.000 ₫, một biến động kho và một phân bổ lô giảm hai đơn vị, cùng một bút toán cộng bốn điểm. Replay với giỏ hàng xung đột trả `409 IDEMPOTENCY_KEY_CONFLICT`. |
| Hồi quy | Trên bản rebase, `npm run lint` kiểm 129 file JS, `npm run test:wave2` đạt 7/7 và `npm test` đạt 215/215 với 0 fail, 0 skip. Lượt Wave 2 trước rebase đã ghi 93 dòng `PASS` từ browser và 23 dòng `PASS` từ Compose ba tầng. |
| Review và theo dõi | Review độc lập đang chờ. [#27](https://github.com/GlocalBan/retail_store_system/issues/27) và [#29](https://github.com/GlocalBan/retail_store_system/issues/29) giữ mở đến khi merge vào `main` và đối chiếu digest GHCR với SHA đã kiểm. |

#### Cấu hình RF-04 trước khi squash-merge

1. Trong **Settings → Environments**, tạo `ghcr-release`. Chọn **Selected branches and tags** và chỉ thêm rule kiểu branch `main`.
2. Trong `ghcr-release`, đặt biến `GHCR_PUBLISH_USERNAME` bằng tài khoản publish. Đặt secret `GHCR_PUBLISH_TOKEN` bằng PAT classic của tài khoản đó với scope `write:packages` và quyền ghi package. Khi dùng webhook, đặt `DEPLOY_WEBHOOK_URL` ở cùng environment và thu hồi bản sao ở cấp repo hoặc tổ chức.
3. Trong **Package settings** của `ghcr.io/glocalban/retail_store_system`, tắt quyền kế thừa từ repo nguồn và bỏ quyền Write/Admin của repo trong **Manage Actions access**. Giữ quyền Read nếu repo cần pull image. Credential publish chỉ tồn tại trong `ghcr-release`.
4. Sau merge, lưu kết quả CI/CD và đối chiếu digest GHCR với SHA trong workflow summary. Đối chiếu lại đường chạy tự động, chạy thủ công và chạy qua tag trong môi trường được duyệt.

### Wave 3 — Runtime, CI, tranh khóa và validate đầu vào

#### RF-06 — Quyền container

- **Nguyên nhân.** Nginx master chạy UID 0, worker chạy UID 101 và root filesystem frontend ghi được. Ba service có `no-new-privileges` và giữ capability mặc định.
- **Hợp đồng đích.** Mỗi service chạy với UID, capability và vùng ghi cần thiết. Phần ghi của frontend được giới hạn cho các đường dẫn runtime cần thiết. Backend, DB và cron backup giữ được quyền trên volume được cấp. Mạng và cổng publish giữ ranh giới đã được phê duyệt.
- **Phạm vi tối thiểu.** `docker-compose.yml`, `docker/frontend/Dockerfile`, `docker/frontend/nginx.conf`, các tệp Docker trực tiếp chịu ảnh hưởng và `scripts/verify-3tier-compose.cjs`.
- **Hồi quy và nghiệm thu.** `docker compose config --quiet` và `node scripts/verify-3tier-compose.cjs --browser --security` với cấu hình dùng một lần. Ghi UID master/worker, capability, quyền ghi, health, network, probe proxy và kết quả backup/restore. Hoàn tất khi ba service healthy và quyền thực tế khớp hợp đồng đã duyệt.
- **Bằng chứng Round 2 · `L1_RUNTIME`.** `node scripts/verify-3tier-compose.cjs --security` thoát 0 trên project cô lập. Cả ba service healthy. Backend và tiến trình phục vụ SQLite chạy UID `1000`. Compose bỏ capability mặc định và chỉ cấp `CHOWN`, `SETGID`, `SETUID` cho dịch vụ `db`. Khi bỏ cả ba quyền, bước khởi tạo dừng tại `chown`. Nginx trả `404` cho `/src/server/dal/database.js`, `/data/` và `/.env`. Checkout, sao lưu, restart và restore đạt.

#### RF-07 — Release gate của Compose ba tầng

- **Nguyên nhân.** CI chạy browser trên Node và CD smoke-test target `standalone`. Hai luồng chưa yêu cầu bằng chứng từ verifier ba tầng cho Nginx, backend và volume SQLite.
- **Hợp đồng đích.** Thay đổi Docker, proxy hoặc runtime liên quan phải có kết quả Compose trên cùng SHA trước publish. Gate kiểm startup, đường dẫn nội bộ bị chặn, giao dịch qua proxy và backup/restore bằng volume riêng.
- **Phạm vi tối thiểu.** `.github/workflows/ci.yml`, `.github/workflows/cd.yml` và `scripts/verify-3tier-compose.cjs`. Giữ smoke test hiện hành cho image `standalone`.
- **Hồi quy và nghiệm thu.** Chạy verifier ba tầng và kiểm đường publish khi gate đạt hoặc lỗi. Hoàn tất khi lỗi verifier chặn phát hành, log gắn đúng SHA và project/volume thử được dọn dù kết quả đạt hay lỗi.
- **Cấu hình đã áp dụng.** Job CI `production-smoke` và CD `verify-release` chạy verifier Compose có kiểm tra bảo mật. CD so `HEAD` với SHA đã qua kiểm tra provenance trước khi chạy verifier. Verifier tự tạo JWT ngẫu nhiên và dùng volume thử. Bước `always()` dọn project và kiểm đếm tài nguyên còn lại. Job `publish` vẫn phụ thuộc kết quả thành công của `verify-release`.

#### RF-08 — Actions và credential checkout

- **Nguyên nhân.** Baseline có 16/16 tham chiếu dùng tag và 6 checkout dùng mặc định lưu credential.
- **Hợp đồng đích.** Mỗi action bên ngoài tham chiếu commit SHA đã duyệt, có thể đối chiếu với phiên bản nguồn. Checkout chỉ giữ credential khi một thao tác Git xác thực đã được phê duyệt thực sự cần tới nó.
- **Phạm vi tối thiểu.** `.github/workflows/ci.yml`, `.github/workflows/cd.yml`, `.github/workflows/sync.yml`. Phối hợp với hợp đồng quyền của RF-03 và RF-04.
- **Hồi quy và nghiệm thu.** Quét tất cả `uses:` và checkout trong workflow. Kiểm CI, publish thử và sync PR được duyệt với quyền theo job. Hoàn tất khi danh sách SHA có bằng chứng nguồn và mỗi trường hợp giữ credential có lý do được duyệt.
- **Cấu hình đã áp dụng.** 17 tham chiếu dùng SHA đủ 40 ký tự trong `ci.yml`, `cd.yml` và `sync.yml`, với tag phiên bản đối chiếu từ repo action. Chỉ checkout của job sync giữ thông tin xác thực để push nhánh `sync/upstream-<sha>` và mở PR. Job CI dùng `contents: read`, xác minh và publish CD dùng `contents: read`, dispatch tag dùng `actions: write`.

#### RF-09 — Hợp đồng retry khi SQLite bận

- **Nguyên nhân.** Hồi quy với hai kết nối SQLite xác nhận `SQLITE_BUSY` mã 5 chuyển thành HTTP `500 INTERNAL_ERROR`. Thao tác bị chặn giữ nguyên tồn và sổ kho. Đây là lỗi tranh khóa ở tầng lưu trữ.
- **Hợp đồng đã áp dụng trong working tree.** Tranh chấp khóa SQLite trả `503 DB_BUSY_RETRYABLE`, `Retry-After: 1` và `error.retryable: true`. Gửi lại thao tác ghi với cùng nội dung và khóa idempotency nếu route hỗ trợ. Lỗi ngoài tranh khóa giữ cách xử lý hiện hành.
- **Phạm vi tối thiểu.** `src/server/dal/dbAdapter.js`, `src/server/middleware/rbac.js`, `tests/step2-retail-invariants.test.js` và `docs/api.md`.
- **Hồi quy và nghiệm thu.** `npm run test:step2` và `npm test`. Giữ mọi assertion tồn/lô/sổ kho của ca khóa, cập nhật kỳ vọng HTTP theo hợp đồng mới và đối chiếu kết quả sau khi nhả khóa. Hoàn tất khi lần ghi bị chặn không để lại dữ liệu dở dang và retry hợp lệ hoàn thành một lần.

#### RF-12 — Số nguyên trong phân trang audit log

- **Nguyên nhân.** DAL giới hạn miền giá trị nhưng vẫn bind số thập phân vào `LIMIT` hoặc `OFFSET`. Baseline ghi nhận `500` với limit thập phân và `200` với page thập phân ở một trường hợp.
- **Hợp đồng đã áp dụng trong working tree.** Từ chối số thập phân, định dạng sai và giá trị khiến vị trí trang vượt phạm vi số nguyên an toàn với `400 INVALID_AUDIT_PAGINATION`. Giữ mặc định, giới hạn và thứ tự hiện hành cho số nguyên hợp lệ.
- **Phạm vi tối thiểu.** `src/server/routes/api.js`, `src/server/bll/systemService.js` hoặc `src/server/dal/repositories.js` tại tầng sở hữu validate, cùng `tests/step3-web-storage-controls.test.js` và `docs/api.md`.
- **Hồi quy và nghiệm thu.** `npm run test:step3` và `npm test`. So giá trị vắng, số nguyên biên, số thập phân, không hữu hạn và lớn ngoài miền. Duy trì quyền truy cập và thứ tự kết quả. Hoàn tất khi ca đầu vào sai không trả `500` vì lỗi kiểu SQLite.

### Wave 4 — Diễn tập và bằng chứng vận hành

#### RF-10 — Khôi phục ERP/Gateway lệch thời điểm

- **Hiện trạng · `L2_TEST_PROOF`.** Diễn tập dùng SQLite riêng xác nhận hai chiều lệch mốc trước khi bật worker. ERP cũ/Gateway mới có 0/2 GRN, 0 khoản AP và 0 đơn vị nhập kho tại ERP. ERP mới/Gateway cũ có 2/0 GRN, 2 khoản AP (2.000 và 3.000 VND), 5 đơn vị nhập kho. Mỗi phía có đúng một PO cùng định danh. Cả hai chiều lệch event ledger và đều đạt `integrity_check` và `foreign_key_check`. Hai snapshot mới khớp cả chứng từ và event ledger. Việc tự phục hồi hoặc phát lại trên cặp lệch mốc cần nghiệm thu riêng.
- **Hợp đồng đích.** Có bảng đối soát theo partner, branch, correlation ID và event ID. Mỗi PO, ASN, GRN, công nợ và debit note có một kết quả nghiệp vụ hợp lệ. Cần phân loại rõ các sự kiện tự khôi phục được và các sự kiện cần can thiệp trước khi mở worker.
- **Phạm vi tối thiểu.** Runbook phục hồi trong tài liệu, fixture B2B và `scripts/verify-b2b-compose.cjs` nếu cần mở rộng công cụ kiểm. Chỉ đề xuất sửa transport/schema sau khi diễn tập xác định sai lệch.
- **Hồi quy và nghiệm thu.** Bắt đầu bằng `node scripts/verify-b2b-compose.cjs` trên project cô lập. Thực hiện diễn tập snapshot lệch mốc với dữ liệu tổng hợp, giữ worker tạm dừng đến khi đối soát. Ghi kết quả trước và sau cho lượng tồn, số chứng từ, số tiền và event. Hoàn tất khi reviewer xác nhận đối soát và tiêu chí bật lại worker được đáp ứng.

#### RF-11 — Hợp đồng ingress và header lỗi proxy

- **Hợp đồng proxy cục bộ.** `/api` chuyển hướng tương đối bằng `308`, health bình thường trả `200`, các đường dẫn nội bộ đã kiểm trả `404`. Nginx giữ header ứng dụng trên phản hồi từ backend. Nếu Nginx tự sinh `502` hoặc `504` tại `/api/` hoặc `/healthz`, phản hồi JSON dùng mã ổn định, `Cache-Control: no-store` và các header bảo vệ của frontend.
- **Phạm vi xác minh.** Verifier dừng backend để kiểm trạng thái lỗi gateway và header tại hai đường dẫn. Nginx giới hạn thời gian kết nối tới backend ở 3 giây. Ingress triển khai và request ngoài hợp đồng vẫn `NOT_VERIFIED`.
- **Hợp đồng đích.** Tài liệu mô tả phương thức, đường dẫn, phạm vi tài nguyên, header tin cậy và chính sách header cho phản hồi thành công hoặc lỗi proxy. Phạm vi HTTP/2 và TLS dựa trên cấu hình ingress thực tế đã được xác nhận.
- **Phạm vi tối thiểu.** `docker/frontend/nginx.conf`, `scripts/verify-3tier-compose.cjs` và tài liệu kiến trúc/vận hành ingress. Phạm vi sửa cấu hình dựa trên kết quả xác minh.
- **Hồi quy và nghiệm thu.** Chạy `node scripts/verify-3tier-compose.cjs --browser --security` tại môi trường cô lập. Xác nhận health, redirect, tài nguyên công khai, nhóm đường dẫn bị chặn và header của phản hồi proxy khi upstream tạm dừng có chủ đích. Hoàn tất khi hợp đồng ingress và kết quả kiểm được người chịu trách nhiệm vận hành duyệt.

## 4. Checklist mở lại phát hành

1. [ ] **Đóng RF-01 đến RF-03.** Xác minh bootstrap trên DB production mới và DB nâng cấp, từ chối JWT placeholder, rồi lưu phê duyệt của chủ repo cho nguồn đồng bộ, nhánh đích và quyền ghi.
2. [ ] **Nghiệm thu RF-04 và RF-05.** Chạy `npm run lint`, `npm test`, `npm run test:browser` và `node scripts/verify-3tier-compose.cjs --browser --security` trên mã đã sửa. Đối chiếu SHA kiểm thử với digest image phát hành.
3. [ ] **Hoàn tất các gate vận hành.** Ghi bằng chứng cho các mục dưới đây, cập nhật issue và lấy xác nhận phát hành của chủ hệ thống.

| Gate `[UNVERIFIED / ASSUMPTION]` | Bằng chứng cần lưu |
|---|---|
| GitHub branch protection, dispatch, bypass và environment approvals | Đối chiếu cấu hình và quyền hiệu lực với nhánh phát hành và luồng đồng bộ đã duyệt. |
| Tài khoản seed trên hệ thống đã triển khai | Kiểm kê đã lược bỏ định danh, có quyết định của chủ môi trường và bằng chứng xử lý tài khoản mẫu theo kế hoạch được duyệt. |
| HTTP/2 và TLS tại ingress đích | Ghi cấu hình và phạm vi đã xác nhận. Kết quả Nginx HTTP cục bộ áp dụng cho stack thử nghiệm. |
| Hành vi proxy ngoài hợp đồng | Ghi phạm vi xác minh hợp lệ, trạng thái và header quan sát được. Báo cáo hiện có đánh dấu request HTTP dị dạng là `NOT_VERIFIED`. |
| Restore ERP/Gateway lệch mốc | Ghi snapshot đã chọn, kết quả đối soát và xác nhận đủ điều kiện khởi động lại worker. |

## 5. Thứ tự thực hiện và bàn giao

1. **Wave 1 · RF-01–03.** Backend chuẩn bị bootstrap và hợp đồng khóa. Chủ repo cùng reviewer duyệt quyền và quy trình đồng bộ. [#26](https://github.com/GlocalBan/retail_store_system/issues/26)
2. **Wave 2 · RF-04–05.** Chủ luồng phát hành duyệt phạm vi job và nguồn SHA. Backend nghiệm thu idempotency, browser reviewer xác minh hành vi POS và offline. [#27](https://github.com/GlocalBan/retail_store_system/issues/27)
3. **Wave 3 · RF-06–09, RF-12.** Chốt quyền runtime và gate Compose. Backend thực hiện hợp đồng lỗi SQLite và phân trang. [#25](https://github.com/GlocalBan/retail_store_system/issues/25)
4. **Wave 4 · RF-10–11 và bằng chứng vận hành.** Vận hành chịu trách nhiệm hồi phục B2B và ingress, với reviewer độc lập xác nhận bằng chứng. [#28](https://github.com/GlocalBan/retail_store_system/issues/28)

Mỗi bàn giao ghi phiên bản, issue, fixture, lệnh và kết quả đạt/lỗi/bỏ qua. Một finding chuyển trạng thái khi có bằng chứng theo tiêu chí hoàn tất. Việc duyệt phát hành được ghi tại Epic. [#29](https://github.com/GlocalBan/retail_store_system/issues/29)
