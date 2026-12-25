# Lộ trình Nâng cấp RetailFlow lên Chuẩn Thế giới (v3.0 – v4.0)

> Tài liệu chưng cất từ **10 hệ thống quản lý cửa hàng bán lẻ được đánh giá tốt nhất thế giới** và **10 dự án tương tự** (6 dự án mã nguồn mở tiêu biểu trên GitHub + 4 nền tảng thực chiến hàng đầu tại Việt Nam), đối chiếu trực tiếp với mã nguồn **RetailFlow `v2.1.0`** và liên kết tới toàn bộ **19 GitHub Issues** đã mở trên `GlocalBan/retail_store_system`.

- **Master Epic**: [#87 — Lộ trình nâng cấp RetailFlow lên chuẩn Thế giới (v3.0 – v4.0)](https://github.com/GlocalBan/retail_store_system/issues/87)
- **Milestones**: `v3.0` (Wave 1), `v3.1` (Wave 2), `v3.2` (Wave 3), `v4.0` (Wave 4)

---

## 1. [CURRENT IN CODE] Nền tảng Hiện trạng RetailFlow `v2.1.0`

Những năng lực dưới đây **đã hiện hữu trong mã nguồn** và được giữ nguyên làm nền móng bất biến (không tạo issue làm lại):

- **Kiến trúc Dual-Engine**: SQLite (`node:sqlite`, WAL, giao dịch đồng bộ) và PostgreSQL (`FORCE ROW LEVEL SECURITY` trên 47/65 bảng ERP + 8 bảng Supplier Gateway, migrator kiểm tra SHA-256, backup/restore & cutover). Xem [architecture.md](../architecture.md), [database.md](../database.md).
- **Lõi kho & kế toán lô**: Đa chi nhánh (`CN01` + `branch_inventory`), trừ kho **FEFO** theo lô/hạn dùng, giá vốn bình quân gia quyền (**WAC**), thẻ kho `stock_movements`, kiểm kê mù nhiều vòng (`stock_audits`), tiêu hủy hàng hết hạn (`batch_writeoffs`), điều chuyển liên chi nhánh 3 bước (`Draft → InTransit → Received/Discrepancy`), gợi ý nhập hàng → PO nháp.
- **Lõi bán hàng & quầy POS**: Đa đơn vị quy đổi (`product_units`), giá & thuế GTGT hỗn hợp tính tại server (`src/domain/retailPricing.js`), tách phương thức thanh toán (`order_payments`), mã **VietQR EMV tĩnh** (`src/features/payments.js`), khuyến mãi/voucher/điểm thành viên, quản lý ca & thu chi két, **POS Offline** (IndexedDB outbox + idempotency + đối soát ca đã chốt có duyệt PIN quản lý), quét mã vạch `@zxing/library`.
- **Tích hợp B2B Nhà cung cấp**: `services/supplier-gateway/` độc lập, luồng PO → Thương lượng → ASN → QC hạn dùng → GRN → Đối chiếu 3 bên (`three_way_matches`) → Debit/Credit Note → Công nợ phải trả (AP Aging), outbox/inbox HMAC + Circuit Breaker + xoay khóa.
- **Bảo mật & Vận hành**: RBAC 5 vai trò (`ADMIN`, `MANAGER`, `CASHIER`, `WAREHOUSE`, `SUPPLIER`), phê duyệt 2 người độc lập (dual-actor), Docker hardened (non-root, drop capabilities), CI/CD GHCR, bộ test đơn vị + API + trình duyệt.

### Issue đang mở trước đó (được liên kết chéo, KHÔNG tạo trùng)
- [#6](https://github.com/GlocalBan/retail_store_system/issues/6) — Tích hợp nhà cung cấp phát hành hóa đơn điện tử tại quầy *(đã cập nhật comment tham chiếu **Nghị định 70/2025/NĐ-CP** và phối hợp với `#70`, `#72`)*.
- [#58](https://github.com/GlocalBan/retail_store_system/issues/58) — `[EPIC] RetailFlow v2.2.0` (`#55` UI/UX Pro Max · `#56` CD Release & GHCR retention · `#57` Gia cố SSRF IPv6 NAT64 — được kế thừa ở `#85`).
- [#62](https://github.com/GlocalBan/retail_store_system/issues/62) — Chặn phục hồi bản sao ERP có dòng thẻ kho lệch số dư trên SQLite và PostgreSQL.

---

## 2. Chưng cất 10 Hệ thống Quản lý Bán lẻ Hàng đầu Thế giới

| # | Hệ thống | Định vị & Thế mạnh Đỉnh cao | Tinh hoa chưng cất cho RetailFlow |
|---|---|---|---|
| 1 | **Shopify POS (Pro/Plus)** | Chuẩn mực toàn cầu về Unified Commerce / Omnichannel | Tồn kho khả dụng đa kênh (ATP), BOPIS/BORIS, Park Cart, Clienteling 360°, Gift Card & Store Credit, ghi nhận nhân viên tư vấn |
| 2 | **Lightspeed Retail (X/L-Series)** | Quản trị danh mục & kho phức tạp | Ma trận biến thể (Size × Màu × Quy cách), Combo/Kit (BOM), Serial/IMEI, Price Books đa tầng, KPI bán lẻ sâu (GMROI, Sell-Through) |
| 3 | **Square for Retail** | Tốc độ quầy POS & phần cứng liền mạch | Treo giỏ & đặt cọc (Layaway), in nhiệt ESC/POS + mở két tiền tự động + in tem mã vạch, chấm công ca & chi phí nhân sự |
| 4 | **Clover** | Hệ sinh thái thiết bị & biên nhận số | Khả năng mở rộng dạng plugin/webhook, biên nhận điện tử (QR/Email/ZNS), tương tác khách hàng sau mua ngay tại quầy |
| 5 | **Oracle NetSuite Retail** | ERP tài chính & quản trị chuỗi phân cấp | Sổ cái kế toán kép tự động (GL/Sub-ledger), Landed Cost phân bổ vào WAC, phân cấp Vùng/Miền → Chi nhánh → Quầy, khóa kỳ |
| 6 | **SAP Customer Checkout / Retail** | POS khối lượng lớn, khuyến mãi phức hợp & thuế | Động cơ khuyến mãi tổ hợp (BXGY, Mix & Match, Happy Hour, giảm bậc thang), tuân thủ hóa đơn thuế/máy tính tiền |
| 7 | **Odoo POS & Inventory** | POS đa giỏ, màn hình phụ & vị trí kho | Multi-cart offline-first, màn hình phụ cho khách (Customer Display), cân điện tử, vị trí kệ/ngăn kho (Bin/Putaway), Cycle Count, eWallet |
| 8 | **NCR Voyix (Counterpoint)** | Siêu thị tốc độ cao & chống thất thoát | Giải mã mã vạch cân ký EAN-13 (tiền tố `20–29`), Loss Prevention / phát hiện gian lận thu ngân, chốt ngày EOD |
| 9 | **Erply** | Lõi bán lẻ API-First & chuỗi/bán sỉ | Công nợ khách hàng (AR + hạn mức tín dụng), bảng giá sỉ/nhượng quyền, OpenAPI 3.1 + Webhooks cho bên thứ ba, WMS |
| 10 | **Toast & Modern AI Retail** | Dự báo cầu thông minh & tự động hóa | Dự báo nhu cầu EWMA/mùa vụ (stockout-adjusted) & lead time thực tế, cân bằng tồn kho liên chi nhánh (Auto-Rebalancing) |

---

## 3. Chưng cất 10 Dự án Tương tự (6 Open-Source GitHub + 4 Nền tảng Việt Nam)

| # | Dự án / Nền tảng | Loại hình & Stack | Tinh hoa thực chiến chưng cất cho RetailFlow |
|---|---|---|---|
| 1 | **ERPNext + POS Awesome** (`frappe/erpnext`) | Open-Source ERP/POS (Python/Vue) | Tự động định khoản kép từ mọi chứng từ, Serial + Batch song song, Pricing Rules, POS Closing Voucher |
| 2 | **Odoo Community** (`odoo/odoo`) | Open-Source ERP/POS (Python/PG/JS) | POS offline-first đa tab, màn hình phụ trình duyệt, Barcode Nomenclature, Putaway & Bin |
| 3 | **Medusa** (`medusajs/medusa`) | Open-Source Commerce (Node.js/TS/PG) | Stack gần nhất: Event Bus + Webhook, Stock Reservation đa kênh, type-safety & hợp đồng API chặt chẽ |
| 4 | **Saleor / Vendure** (`saleor/saleor`, `vendurehq/vendure`) | Headless Commerce (Python/TS) | Mô hình `Product → Variant → Attribute`, đa kênh giá/tồn, Fulfillment (BOPIS/Delivery) & plugin hooks |
| 5 | **InvenTree** (`inventree/InvenTree`) | Open-Source WMS (Python) | Cây vị trí kho (`Zone → Aisle → Shelf → Bin`), sinh & in tem mã vạch/QR theo mẫu, BOM/Combo |
| 6 | **OSPOS & NexoPOS** (`opensourcepos`, `Blair2004/NexoPOS`) | Open-Source Standalone POS (PHP/Vue) | Treo hóa đơn/Đặt cọc (Suspended Sales), Công nợ khách hàng (AR), Sổ quỹ chi phí (Cashbook), Gift Card, bill nhiệt 58/80mm |
| 7 | **KiotViet** | Thực chiến #1 Bán lẻ VN | Bán hàng đa tab siêu nhanh, VietQR báo có tự động tại quầy, cân điện tử, biến thể + Serial/IMEI, sổ quỹ & AR, HĐĐT NĐ 70/2025 |
| 8 | **Sapo (POS / Omnichannel)** | Thực chiến #1 Đa kênh VN | Đồng bộ tồn & đơn đa kênh (Web/Shopee/Lazada/TikTok), giữ chỗ tồn kho (ATP Reservation), luồng giao vận tích hợp |
| 9 | **Haravan (HaraRetail)** | Thực chiến #1 D2C & Loyalty VN | Hạng thành viên tự động, phân khúc RFM, Clienteling tại quầy, khuyến mãi bậc thang/combo phức hợp, ZNS/SMS/Email |
| 10 | **Nhanh.vn** | Thực chiến #1 Kho chuỗi & COD VN | Tích hợp vận chuyển (GHN/GHTK/ViettelPost), đối soát COD tự động, cảnh báo bom hàng, bảo hành Serial/IMEI, tự điều phối hàng |

---

## 4. Ma trận Khoảng trống (Gap Analysis) & Sơ đồ Lộ trình

| Trụ cột | Hiện trạng `v2.1.0` | Khoảng trống cần lấp (`v3.0–v4.0`) | Issues giải quyết |
|---|---|---|---|
| **POS & Thanh toán VN** | 1 giỏ/quầy, VietQR tĩnh, in HTML, ZXing | Multi-cart/Layaway, VietQR động + webhook tự chốt, ESC/POS + két + cân EAN-13 + in tem, Customer Display & biên nhận số | `#69`, `#70`, `#71`, `#72`, `#6` |
| **Danh mục & Kho WMS** | Sản phẩm đơn + đa đơn vị, FEFO/WAC, kiểm kê mù | Matrix Variants, Combo/BOM, Serial/IMEI + bảo hành, vị trí kho Bin, kiểm kê luân phiên ABC, mobile PDA offline | `#73`, `#78` |
| **Giá & Dự báo Cầu** | Giá niêm yết, KM cơ bản, ngưỡng min tĩnh | Price Books, BXGY / Mix & Match / Happy Hour, dự báo EWMA/stockout-adjusted & Auto-Rebalancing | `#74`, `#79` |
| **Tài chính & Kiểm soát** | Két ca POS, AP NCC, đối chiếu 3 bên | Sổ quỹ ngoài ca (Cashbook), AR khách hàng + hạn mức, Sổ cái GL kép (TT200/133) + Landed Cost + Khóa kỳ, Loss Prevention | `#75`, `#76`, `#77` |
| **CRM & Quản trị Chuỗi** | Sổ điểm, tra cứu SĐT, phân quyền chi nhánh/HQ | CRM 360°, RFM, hạng thành viên tự động, Clienteling, Gift Card/Store Credit, `REGIONAL_MANAGER` RLS, GMROI/hoa hồng | `#80`, `#81`, `#82` |
| **Omnichannel & Platform** | API REST nội bộ, B2B Outbox/Inbox HMAC | ATP/Reservation, BOPIS/BORIS, TMĐT & COD adapter, OpenAPI 3.1 + API Keys + Webhooks, typecheck/Prometheus/OTel/i18n | `#83`, `#84`, `#85`, `#86` |

```mermaid
flowchart TD
    EPIC["Master Epic #87 (v3.0–v4.0)"]
    EXISTING["Liên kết sẵn: #6 (HĐĐT) · #58 (v2.2.0) · #62 (Restore Audit)"]
    EPIC -.-> EXISTING

    subgraph W1["Wave 1 · v3.0: POS Tốc độ, Phần cứng & Thanh toán VN"]
        I69["#69 Multi-Cart & Layaway"]
        I70["#70 VietQR Webhook Auto-Reconcile"]
        I71["#71 ESC/POS, Két, Cân EAN-13 & Tem"]
        I72["#72 Customer Display & Biên nhận số"]
        I73["#73 Variants, Combo/BOM & Serial/IMEI"]
    end

    subgraph W2["Wave 2 · v3.1: Tài chính Kép, Giá & Chống Thất thoát"]
        I74["#74 Price Books & BXGY/Mix&Match"]
        I75["#75 Cashbook & Công nợ Khách hàng (AR)"]
        I76["#76 Sổ cái GL Kép, Landed Cost & Khóa kỳ"]
        I77["#77 Loss Prevention & Anomaly Engine"]
    end

    subgraph W3["Wave 3 · v3.2: WMS Thông minh, Dự báo Cầu & CRM 360°"]
        I78["#78 Bin Locations, ABC Cycle Count & Mobile"]
        I79["#79 Dự báo EWMA & Auto-Rebalancing"]
        I80["#80 CRM 360°, RFM, Tiers & Clienteling"]
        I81["#81 Gift Cards & Store Credit"]
        I82["#82 Regional RLS, GMROI & Hoa hồng"]
    end

    subgraph W4["Wave 4 · v4.0: Omnichannel, COD & Nền tảng Mở"]
        I83["#83 ATP Reservation, BOPIS & Ship-from-Store"]
        I84["#84 TMĐT & Giao vận / Đối soát COD"]
        I85["#85 OpenAPI 3.1, API Keys & Webhooks"]
        I86["#86 Typecheck, Prometheus/OTel & i18n"]
    end

    EPIC --> W1 --> W2 --> W3 --> W4
    I73 --> I74
    I73 --> I78
    I70 --> I72
    I75 --> I76
    I78 --> I83
    I83 --> I84
    I85 --> I84
```

---

## 5. [PROPOSED ROADMAP v3.0–v4.0] Danh sách Đầy đủ GitHub Issues

| Wave | Issue | Tiêu đề | Milestone | Ưu tiên | Nhãn lĩnh vực |
|---|---|---|---|---|---|
| Epic | [#87](https://github.com/GlocalBan/retail_store_system/issues/87) | [EPIC] Lộ trình nâng cấp RetailFlow lên chuẩn Thế giới (v3.0 – v4.0) | — | — | `epic`, `roadmap/v3`, `roadmap/v4` |
| Wave 1 | [#69](https://github.com/GlocalBan/retail_store_system/issues/69) | [v3.0] POS Multi-Cart (Treo nhiều hóa đơn), Đặt cọc/Giữ hàng (Layaway) & Khôi phục Giỏ theo Quầy | `v3.0` | P0 | `area/pos` |
| Wave 1 | [#70](https://github.com/GlocalBan/retail_store_system/issues/70) | [v3.0] Đối soát VietQR NAPAS 247 Tự động qua Webhook & Trạng thái Thanh toán Thời gian thực | `v3.0` | P0 | `area/pos`, `area/finance`, `external-dependency` |
| Wave 1 | [#71](https://github.com/GlocalBan/retail_store_system/issues/71) | [v3.0] Cầu nối Phần cứng POS: In bill nhiệt ESC/POS (58/80mm), Mở két tiền, Cân điện tử EAN-13 & In tem mã vạch | `v3.0` | P1 | `area/pos`, `area/inventory` |
| Wave 1 | [#72](https://github.com/GlocalBan/retail_store_system/issues/72) | [v3.0] Màn hình phụ Hiển thị Khách hàng (Dual-Screen Customer Display) & Biên nhận Số | `v3.0` | P1 | `area/pos` |
| Wave 1 | [#73](https://github.com/GlocalBan/retail_store_system/issues/73) | [v3.0] Hàng hóa Biến thể (Matrix Variants), Combo/Đóng gói (BOM) & Theo dõi Serial/IMEI — Bảo hành | `v3.0` | P0 | `area/inventory`, `area/pos` |
| Wave 2 | [#74](https://github.com/GlocalBan/retail_store_system/issues/74) | [v3.1] Bảng giá Linh hoạt (Price Books) & Động cơ Khuyến mãi Tổ hợp (Mua X tặng Y / Mix & Match / Happy Hour) | `v3.1` | P1 | `area/pos`, `area/crm` |
| Wave 2 | [#75](https://github.com/GlocalBan/retail_store_system/issues/75) | [v3.1] Sổ quỹ Thu-Chi ngoài ca (Cashbook), Công nợ Khách hàng (AR / Bán ghi nợ) & Hạn mức Tín dụng | `v3.1` | P0 | `area/finance` |
| Wave 2 | [#76](https://github.com/GlocalBan/retail_store_system/issues/76) | [v3.1] Sổ cái Kế toán Kép Tự động (Double-Entry Sub-Ledger), Landed Cost & Khóa kỳ Tài chính | `v3.1` | P1 | `area/finance` |
| Wave 2 | [#77](https://github.com/GlocalBan/retail_store_system/issues/77) | [v3.1] Hệ thống Chống Thất thoát & Phát hiện Gian lận POS (Loss Prevention & Anomaly Engine) | `v3.1` | P1 | `area/pos`, `area/finance` |
| Wave 3 | [#78](https://github.com/GlocalBan/retail_store_system/issues/78) | [v3.2] Quản lý Vị trí Kho (Zone/Aisle/Shelf/Bin), Kiểm kê Luân phiên (ABC Cycle Counting) & Giao diện Kiểm kho Di động | `v3.2` | P1 | `area/inventory` |
| Wave 3 | [#79](https://github.com/GlocalBan/retail_store_system/issues/79) | [v3.2] Dự báo Nhu cầu Thông minh (EWMA/Mùa vụ) & Tự động Cân bằng Tồn kho Liên chi nhánh (Auto-Rebalancing) | `v3.2` | P1 | `area/inventory` |
| Wave 3 | [#80](https://github.com/GlocalBan/retail_store_system/issues/80) | [v3.2] CRM 360°, Phân khúc RFM, Hạng Thành viên Tự động & Clienteling tại Quầy | `v3.2` | P1 | `area/crm`, `area/pos` |
| Wave 3 | [#81](https://github.com/GlocalBan/retail_store_system/issues/81) | [v3.2] Thẻ Quà tặng (Gift Cards) & Tín dụng Cửa hàng (Store Credit / Ví Trả trước) | `v3.2` | P2 | `area/pos`, `area/finance`, `area/crm` |
| Wave 3 | [#82](https://github.com/GlocalBan/retail_store_system/issues/82) | [v3.2] Quản trị Chuỗi Phân cấp (Vùng/Miền → Chi nhánh → Quầy), KPI Bán lẻ (GMROI/Sell-Through) & Hoa hồng Nhân viên | `v3.2` | P1 | `area/finance`, `area/platform` |
| Wave 4 | [#83](https://github.com/GlocalBan/retail_store_system/issues/83) | [v4.0] Tồn kho Khả dụng Đa kênh (ATP / Stock Reservation), BOPIS & Ship-from-Store | `v4.0` | P1 | `area/omnichannel`, `area/inventory` |
| Wave 4 | [#84](https://github.com/GlocalBan/retail_store_system/issues/84) | [v4.0] Tích hợp Đa kênh TMĐT & Giao vận – Đối soát COD (Shopee/TikTok/Lazada & GHN/GHTK/ViettelPost Adapter) | `v4.0` | P2 | `area/omnichannel`, `area/finance`, `external-dependency` |
| Wave 4 | [#85](https://github.com/GlocalBan/retail_store_system/issues/85) | [v4.0] Nền tảng Mở API-First: Đặc tả OpenAPI 3.1, Quản lý API Keys/Scopes & Outbound Event Webhooks | `v4.0` | P1 | `area/platform` |
| Wave 4 | [#86](https://github.com/GlocalBan/retail_store_system/issues/86) | [v4.0] Nâng cấp Kỹ thuật Nền tảng: Type-Safety (JSDoc/TS Check), Observability (Prometheus/OpenTelemetry) & i18n/Đa tiền tệ | `v4.0` | P2 | `area/platform` |

---

## 6. Bất biến Kiến trúc Bắt buộc cho Mọi Wave

Tham chiếu [AGENTS.md](../../AGENTS.md) và [domain-rules.md](../domain-rules.md):

1. **Phạm vi chi nhánh & quầy**: Mọi bảng nghiệp vụ mới phải gắn `branch_id` (và `register_id` cho dữ liệu quầy/ca), có chính sách `FORCE ROW LEVEL SECURITY` trên PostgreSQL tương đương `branchScope.js` trên SQLite.
2. **Phê duyệt độc lập (dual-actor)**: Giữ nguyên kiểm tra hai người khác nhau và xác thực quyền/giá/thuế ở phía server.
3. **Toàn vẹn tồn kho & giá vốn**: Mọi biến động lô **FEFO**, giá vốn **WAC**, thẻ kho (`stock_before + delta = stock_after`), sổ tiền/điểm/công nợ/GL phải nằm trong cùng transaction nguyên tử.
4. **Ngày nghiệp vụ Việt Nam**: Nhóm báo cáo, khung giờ khuyến mãi và hạn mức theo `Asia/Ho_Chi_Minh` (UTC+7).
5. **Tiến hóa lược đồ cộng thêm (additive)**: Gọi `ensureColumn` trước khi tạo index phụ thuộc; giữ tương thích nâng cấp trên DB lịch sử.
6. **Chống ghi trùng & offline**: Hỗ trợ `Idempotency-Key` cho thao tác ghi dễ retry; bảo toàn luồng POS Offline IndexedDB hiện có.
7. **Kiểm chứng & tài liệu**: Mỗi issue hoàn tất phải chạy xanh `npm run lint`, `npm test`, `npm run test:browser` (nếu chạm UI) và cập nhật đồng bộ `docs/database.md`, `docs/api.md`, `docs/domain-rules.md`, `CHANGELOG.md`.
