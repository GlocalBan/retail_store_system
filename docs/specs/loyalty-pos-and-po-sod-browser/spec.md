# Đặc tả nghiệp vụ & Kiến trúc: Phân tách quyền Admin, PO SoD Browser Test & Tích điểm / Đổi điểm tại POS

> **Dự án:** RetailFlow (`node:sqlite`, kiến trúc 3 tầng `Presentation / BLL / DAL`, Vanilla JS SPA, Offline-first, UTC+7 `Asia/Ho_Chi_Minh`)  
> **Trạng thái:** Đã phê duyệt (Spec v2 + Căn cứ pháp lý 2025–2026 + Kiểm soát Enterprise + Hardening S1–S7)  
> **Cập nhật:** 2026-12-06

---

## 1. Căn cứ pháp lý & Chuẩn đối chiếu

| Căn cứ | Nội dung áp dụng trong RetailFlow |
|---|---|
| **Luật Thuế GTGT 48/2024/QH15**, **Nghị định 181/2025/NĐ-CP** (Khoản 2 Điều 14) & **Công văn 6342/TCT-CS (30/12/2024)** | • Lúc tích điểm: kê khai đủ 100% giá tính thuế GTGT trên giá bán thực tế.<br>• Lúc đổi điểm giảm trực tiếp trên hóa đơn: bản chất là **chiết khấu thương mại** → trừ **TRƯỚC thuế GTGT** (`TienSauGiam = TamTinh - GiamGiaHoaDon - GiamGiaDiem`) và hiển thị thành dòng riêng trên hóa đơn. |
| **Nghị định 81/2018/NĐ-CP** sửa bởi **Nghị định 128/2024/NĐ-CP** (hiệu lực 01/12/2024) | Chương trình khách hàng thường xuyên (Điều 14) được miễn giới hạn trần khuyến mại 50%; mặc định `TyLeDoiDiemToiDaPct = 50%` và cho phép `ADMIN` cấu hình `0–100%` trong `THAM_SO`. Lưu ý merchant phải thông báo Sở Công Thương nếu tổng ưu đãi/quà tặng ≥ 100 triệu đồng. |
| **Nghị định 123/2020/NĐ-CP** sửa bởi **Nghị định 70/2025/NĐ-CP** (hiệu lực 01/06/2025) | Hóa đơn POS hiển thị rõ chiết khấu thương mại; khi khách trả lại hàng hóa, báo cáo doanh thu/VAT giảm trừ theo giá trị hàng trả (`baseRefund = refund_amount + point_shortfall_deduction`), tách riêng khoản thu hồi điểm thiếu và tiền mặt thực chi khớp két ca thu ngân. |
| **Thông tư 200/2014/TT-BTC** (TK 3387) | Điểm thưởng chưa sử dụng được theo dõi như nghĩa vụ doanh thu chưa thực hiện (`totalOutstandingPoints × GiaTriMotDiem`). |
| **Luật Bảo vệ dữ liệu cá nhân 91/2025/QH15** (hiệu lực 01/01/2026) | Áp dụng phân quyền tối thiểu (**Least Privilege**): tách cứng quản trị kỹ thuật (`ADMIN`) khỏi dữ liệu khách hàng & nghiệp vụ cửa hàng, ghi nhận đầy đủ Audit Log. |

---

## 2. Mục tiêu & Phạm vi

### 2.1. Trong phạm vi (In-scope)
1. **Thu gọn quyền `ADMIN` triệt để (Least-Privilege System Admin):**
   - `ADMIN` chỉ còn **4 quyền hệ thống**: `STAFF_MANAGE`, `THAM_SO_MANAGE`, `AUDIT_LOG_VIEW`, `BACKUP_MANAGE` và **3 màn hình** (`staff`, `settings`, `audit-logs`).
   - Migration tự dọn các quyền thừa cũ của `ADMIN` trong `role_permissions` khi khởi động `openDatabase`.
   - Kiểm kê vượt ngưỡng lớn (`AUDIT_ADMIN_APPROVE`) chuyển sang **`MANAGER` độc lập** (`actor.id` khác `created_by`, `assigned_to`, `recount_by`) sau khi hoàn tất vòng đếm lại.
   - Đồng bộ 7 test suite API cũ sang dùng `quanly` / `quanly2` cho nghiệp vụ và assert `ADMIN` bị `403`.
2. **Cập nhật Browser E2E (`tests/browser.cjs` & `tests/purchasing-customer.browser.cjs`):**
   - Chuyển luồng kiểm thử nghiệp vụ từ `admin` sang `quanly`.
   - Kiểm chứng **negative PO SoD** (người lập tự duyệt → `403`, giữ `Draft`, tồn kho không đổi) và **positive PO SoD** (`NV004` `kho` lập → `quanly` duyệt → `received`, tồn kho tăng 1 lần).
   - Kiểm chứng `admin` đăng nhập trên trình duyệt chỉ thấy đúng 3 màn hình quản trị (`staff`, `settings`, `audit-logs`), 0 lỗi console/CSP.
3. **Tích điểm thành viên & Đổi điểm tại POS:**
   - **5 tham số `THAM_SO` nhóm `TICH_DIEM` (độc quyền `ADMIN`):**
     - `TichDiemKichHoat` (`BOOLEAN`, mặc định `'true'`)
     - `TienTichMotDiem` (`NUMBER`, mặc định `'20000'` — `20.000 ₫` thực trả = `1 điểm`)
     - `GiaTriMotDiem` (`NUMBER`, mặc định `'1000'` — `1 điểm` = `1.000 ₫` giảm trước VAT)
     - `DiemDoiToiThieu` (`NUMBER`, mặc định `'10'`)
     - `TyLeDoiDiemToiDaPct` (`NUMBER`, mặc định `'50'` — tối đa `50%` tiền sau KM/Voucher trước VAT)
   - **Migration & Seed an toàn:** Thêm `customers.loyalty_points` (mặc định `0`), seed demo `KH001 = 50 điểm` (`PT-SEED-KH001`), `KH002 = 25 điểm` (`PT-SEED-KH002`) chỉ 1 lần khi `customer_point_transactions` rỗng.
   - **Sổ cái biến động điểm bất biến (`customer_point_transactions`):** Append-only với SQLite triggers cấm `UPDATE`/`DELETE`, gồm `SEED_INIT`, `EARN`, `REDEEM`, `RETURN_RESTORE`, `RETURN_CLAWBACK`, `ADJUST`.
   - **POS Checkout:** Đổi điểm đồng thời với KM/Voucher; trừ **TRƯỚC thuế GTGT**; tích điểm trên `total_amount` thực trả cuối cùng; chặn **Point Skimming (`403`)** nếu thu ngân gắn khách trùng SĐT hoặc Email của chính mình; hỗ trợ `Idempotency-Key` chống trùng đơn/trùng điểm.
   - **Trả hàng khách (cân bằng 2 bên không lỗ):** Hoàn điểm đã đổi theo tỷ lệ + thu hồi điểm đã tích theo tỷ lệ + khấu trừ đúng giá trị quy đổi phần điểm thiếu (`point_shortfall_deduction`) vào tiền hoàn trả nếu khách đã tiêu mất điểm (số dư điểm luôn `>= 0`).
   - **Điều chỉnh điểm thủ công & Sổ cái điểm:** `MANAGER` xem & chỉnh điểm (`LOYALTY_VIEW`, `LOYALTY_ADJUST`); `CASHIER` xem & đổi điểm POS (`LOYALTY_VIEW`); `ADMIN`, `WAREHOUSE`, `SUPPLIER` bị `403`.
   - **Báo cáo, Ca thu ngân, Backup/Restore & Hardening S1–S7:** Đồng bộ `reportService.js`, đối soát `cashier_shifts`, kiểm tra bất biến backup/restore, vá bảo mật JWT `alg/typ`, JSON Prototype Pollution reviver, CSP/X-Frame-Options/COOP/CORP, constant-time login, rate-limit `change-password`, chống Mass Assignment và ghi `Audit Log` xâm nhập ngoài transaction rollback.

### 2.2. Ngoài phạm vi (Out-of-scope)
- Hạng thành viên tự động (Đồng/Bạc/Vàng) & hết hạn điểm theo ngày/lô.
- Tích hợp dịch vụ ngoài phụ thuộc merchant (SMS/Zalo ZNS, OTP đổi điểm, CRM ngoài, phát hành hóa đơn điện tử sang cổng thuế).

---

## 3. Ma trận Phân quyền (RBAC) & Tách bạch nhiệm vụ (SoD)

| Chức năng / Tài nguyên | Quyền | `ADMIN` | `MANAGER` | `CASHIER` | `WAREHOUSE` | `SUPPLIER` |
|---|---|:---:|:---:|:---:|:---:|:---:|
| Nhân sự & Vai trò (`/api/staff`, `/api/roles`) | `STAFF_MANAGE` | **200** | 403 | 403 | 403 | 403 |
| Tham số `THAM_SO` (gồm 5 tham số `TICH_DIEM`) | `THAM_SO_MANAGE` | **200** | 403 | 403 | 403 | 403 |
| Audit Log (`/api/audit-logs`) | `AUDIT_LOG_VIEW` | **200** | 403 | 403 | 403 | 403 |
| Sao lưu / Phục hồi | `BACKUP_MANAGE` | **200** | 403 | 403 | 403 | 403 |
| Xem sổ cái điểm (`GET /api/customers/:id/points`) | `LOYALTY_VIEW` | **403** | **200** | **200** | 403 | 403 |
| Điều chỉnh điểm thủ công (`POST /api/customers/:id/points/adjust`) | `LOYALTY_ADJUST` | **403** | **200** | 403 | 403 | 403 |
| Bán hàng POS, tích điểm & đổi điểm | `POS_SELL` (+ `LOYALTY_VIEW`) | **403** | **200** | **200** | 403 | 403 |
| Lập / Duyệt Trả hàng khách | `RETURN_CREATE` / `RETURN_APPROVE` + SoD | **403** | **200** (khác người lập) | Lập: 201 / Duyệt: 403 | 403 | 403 |
| PO, GRN, Trả NCC, Hủy hàng, Kiểm kê (kể cả ngưỡng lớn) | `PURCHASE_*` / `INVENTORY_*` / `AUDIT_ADMIN_APPROVE` + SoD | **403** | **200** (độc lập) | 403 | Lập/Đếm: 200 / Duyệt: 403 | 403 |
| Báo cáo doanh thu & lợi nhuận | `REPORT_VIEW` / `REPORT_PROFIT` | **403** | **200** | 403 | 403 | 403 |
| Cổng nhà cung cấp | `SUPPLIER_PORTAL` | **403** | 403 | 403 | 403 | **200** (cô lập NCC) |

---

## 4. Sơ đồ Kiến trúc & Luồng dữ liệu đã chuẩn hóa

```mermaid
flowchart LR
  SPA["Vanilla JS SPA (No inline script/onerror, e(...) XSS-safe)"]
  SEC["HTTP Security Layer (CSP script-src self, X-Frame-Options DENY, COOP/CORP)"]
  GUARD["API Middleware (JSON Reviver, Rate Limiter login+password, JWT HS256 Guard)"]
  AUD_SEC["Audit Log Xâm nhập (Ngoài TX rollback)"]
  BLL["BLL Services"]
  DAL["DAL + SQLite (BEGIN IMMEDIATE, Triggers append-only)"]
  SPA --> SEC --> GUARD --> BLL --> DAL
  GUARD -->|"401/403/429"| AUD_SEC
  BLL -->|"Chặn ngoài TX"| AUD_SEC
```

```mermaid
sequenceDiagram
  autonumber
  actor Staff as "Thu ngân / Quản lý"
  participant UI as "POS SPA"
  participant API as "API Router & RBAC"
  participant BLL as "SalesService"
  participant DB as "SQLite (BEGIN IMMEDIATE)"
  Staff->>UI: "Chọn khách, nhập điểm đổi & Thanh toán"
  UI->>API: "POST /api/orders (+ Idempotency-Key, redeemPoints)"
  API->>BLL: "checkout(actor, body, idempotencyKey)"
  BLL->>BLL: "Anti-Point Skimming (trùng SĐT/Email -> log ngoài TX & 403)"
  BLL->>DB: "BEGIN IMMEDIATE -> Check Idempotency (gồm redeemPoints) -> sweepExpiredBatches"
  BLL->>DB: "Validate Loyalty -> Trừ pointsDiscount TRƯỚC VAT -> Tính pointsEarned trên totalAmount"
  BLL->>DB: "Check OPEN_SHIFT & DUPLICATE_PAYMENT_REF -> FEFO -> Lưu orders + sổ cái REDEEM/EARN -> COMMIT"
```

---

## 5. Tiêu chí nghiệm thu (AC-01 → AC-15)

- **AC-01:** `ADMIN` chỉ giữ đúng 4 quyền (`STAFF_MANAGE`, `THAM_SO_MANAGE`, `AUDIT_LOG_VIEW`, `BACKUP_MANAGE`), tự dọn quyền thừa khi migrate DB cũ, và bị `403` trên toàn bộ API nghiệp vụ.
- **AC-02:** Kiểm kê vượt ngưỡng lớn (`>= NguongDuyetKiemKeAdmin`) không cần `ADMIN`; `ADMIN` bị `403`, người lập/đếm tự duyệt bị `403` (SoD), một `MANAGER` độc lập khác duyệt đạt `200 DaDuyet`.
- **AC-03:** `tests/browser.cjs` & `tests/purchasing-customer.browser.cjs` chạy với `quanly`, kiểm chứng cả negative PO SoD (`403`, giữ `Draft`) và positive PO SoD (`NV004` lập → `quanly` duyệt), `admin` login chỉ thấy 3 màn hình quản trị, 0 lỗi browser/CSP.
- **AC-04:** Migration thêm cột `loyalty_points`, bảng `customer_point_transactions`, triggers `append-only`, 5 tham số `TICH_DIEM` (`true`, `20000`, `1000`, `10`, `50`), seed `KH001=50`, `KH002=25`.
- **AC-05:** Tích điểm POS theo `floor(totalAmount / TienTichMotDiem)` cho khách `HoatDong`.
- **AC-06:** Khách lẻ & `TamNgung`: `redeemPoints = 0` → `pointsEarned = 0`; `redeemPoints > 0` → `400`.
- **AC-07:** Đổi điểm trừ **TRƯỚC thuế GTGT** (Luật 48/2024 + NĐ 181/2025) đồng thời với KM/Voucher; tích điểm trên `total_amount` thực trả; ghi đúng `REDEEM` & `EARN`.
- **AC-08:** Chặn lỗi biên đổi điểm (`400` khi dưới tối thiểu, vượt trần %, chương trình tắt; `409` khi vượt số dư).
- **AC-09:** `Idempotency-Key` ở `checkout` (so khớp cả `redeemPoints`) & `adjustCustomerPoints` chống trùng lặp; rollback nguyên tử khi lỗi giữa chừng.
- **AC-10:** Trả hàng 1 phần & toàn phần khi đủ điểm: hoàn điểm đổi + thu hồi điểm tích khớp 100%, `pointShortfallDeduction = 0`.
- **AC-11:** Trả hàng khi khách đã tiêu mất điểm (2 bên không lỗ): khấu trừ `shortfallPts * point_value_snapshot` (tối đa `baseRefund`) vào tiền hoàn, số dư điểm giữ `0`, khớp tiền két ca thu ngân.
- **AC-12:** RBAC 5 vai trò cho Loyalty (`MANAGER` xem & chỉnh, `CASHIER` xem & đổi POS, `ADMIN`/`WAREHOUSE`/`SUPPLIER` `403` nghiệp vụ; riêng `ADMIN` cấu hình `THAM_SO`).
- **AC-13:** Báo cáo tài chính: `grossRevenuePreTax = subtotal - invoice_discount - points_discount`, `grossRevenuePreTax + grossTax === grossCollected`, hàng trả giảm theo `baseRefund` (NĐ 70/2025), `CASHIER` & `ADMIN` bị `403` báo cáo lợi nhuận.
- **AC-14:** Backup/Restore bao gồm `customerPointTransactions`, tái tạo triggers `append-only`, chặn `INVALID_BACKUP_INVARIANT` nếu lệch tổng điểm.
- **AC-15:** Hardening S1–S7 (JWT `alg/typ`, JSON reviver, CSP/Headers + no inline `onerror`, constant-time login, rate-limit `change-password`, Anti-Point Skimming SĐT/Email, chống Mass Assignment, Audit Log xâm nhập ngoài TX) + 100% `npm test`, `npm run lint`, `npm run test:browser` pass.
