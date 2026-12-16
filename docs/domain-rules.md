# Retail accounting and branch controls

## [CURRENT IN CODE]

A rule below describes the intended accounting check and identifies its implementation. Linked findings identify cases in which the recorded result differs. Use the [database map](database.md) for table ownership and the [retail audit](../.agents/skills/retail-domain-audit/SKILL.md) for the review procedure.

### 1. Branch, register and approval actors

Branch-scoped reads, mutations and reports must resolve the authenticated actor's branch. Children inherit ownership from their parent document. Checkout and shifts also carry a register. A transfer has two explicit owners with different permitted actions. [Request scope](../src/server/dal/branchScope.js) · [Branch selection](../src/server/bll/branchService.js)

The implemented roles are `ADMIN`, `MANAGER`, `CASHIER`, `WAREHOUSE` and `SUPPLIER`. HQ switching combines `users.is_hq` with an eligible role. Supplier portal queries use the supplier identity. Route permission, branch selection and service-level approval are separate decisions.

| Operation | Actors that must differ | Denial |
|---|---|---|
| Goods receipt confirmation | `purchase_receipts.received_by` and approver | 403 |
| Disposal and customer return approval | Document `created_by` and approver | 403 |
| Transfer receipt | `stock_transfers.dispatched_by` and receiver | 403 |

Check the actual field for the operation. The creator of a transfer draft may differ from the dispatcher. [Warehouse approvals](../src/server/bll/warehouseService.js) · [Returns](../src/server/bll/salesService.js) · [Transfer states](../src/server/bll/stockTransferService.js)

### 2. Sellable stock, FEFO and traceability

For each branch and product, sellable base units must equal the sum of eligible `product_batches.qty_remaining`. Eligibility requires positive stock, a sellable status and either no expiry or an expiry strictly after today's date in Vietnam. A dated lot due **today** is already blocked. FEFO consumes dated lots in expiry order, then undated lots. Insufficient POS stock returns 400. Transfer dispatch uses 409 for insufficient available stock. [Lot queries](../src/server/dal/retailOpsRepositories.js)

Record the change in lots, cached balance and `stock_movements` in one posting transaction. CN01 keeps the cached balance on `products`. Other branches use `branch_inventory`. Each stock-card entry must satisfy `stock_before + delta = stock_after`. `order_item_batches` identifies the sold allocations for a return. Quarantine an expired return and preserve its expiry. Legacy lines without allocations have separate handling in [SalesService](../src/server/bll/salesService.js).

Expiry sweeps update one branch at a time and keep lot status, stock and stock-card entries in the same transaction. SQLite backup export sweeps all branches using its export date. PostgreSQL export uses a read-only snapshot. See the [offline stock check](database.md#kiểm-tra-thẻ-kho-trước-khi-phục-hồi) for pending expiry and movement checks. Return approval sweeps the product before posting the return, so the stock card records the expired balance separately from the returned quantity.

### 3. Receipts, payables and transfers

A directly confirmed purchase and a GRN against that purchase are mutually exclusive receiving paths. Post each accepted base unit once to its lot and cost calculation. Create the payable for the posted document, with its receipt reference where applicable. A partial receipt constrains the next receipt and blocks PO cancellation. [Receiving service](../src/server/bll/warehouseService.js)

For supplier returns, match supplier and lot provenance before reducing stock or debt. A new payment above the outstanding balance is rejected. If a later return reduces the payable below the amount already paid, preserve the resulting credit through `credit_amount` and the credit records. An otherwise valid payment with a reused nonempty `paymentRef` yields 409. [Settlement repository](../src/server/dal/retailOpsRepositories.js)

Transfers progress from `Draft` through `InTransit` to `Received` or `ReceivedWithDiscrepancy`. Source stock leaves at dispatch at the source weighted-average cost. Receipt uses the same dispatch-time cost for the accepted quantity, then rounds the destination weighted-average cost to whole VND. The original lot costs remain available for traceability. Older dispatches with no carrying-cost snapshot use their recorded lot costs. Sellable customer returns enter stock at the sale's recorded unit cost.

### 4. Price, tenders, retries and cash

Server posting resolves product price, category, unit conversion and eligible lots. Item-based promotion preview uses the same eligibility rules. A voucher preview accepts a subtotal, and an offline quote is provisional. Checkout revalidates both. Apply a promotion or a voucher, allocate loyalty discounts before VAT and persist per-line tax and paid totals. Compare previews with posting for a mixed-rate cart. [Pricing arithmetic](../src/domain/retailPricing.js) · [Sales service](../src/server/bll/salesService.js)

Reuse the original `Idempotency-Key` on checkout retry. A matching replay returns the original sale. Sum `order_payments.amount` to the order total. A cash leg requires an open cashier shift at that register (`OPEN_SHIFT_REQUIRED`). Approved cash refunds belong to the disbursing `refund_shift_id`.

Trên PostgreSQL, lệnh duyệt trả khóa ca chi trước khóa voucher, khách hàng và tồn kho. Lệnh điều chuyển khóa cặp chi nhánh–sản phẩm của cả hai đầu theo cùng thứ tự. GRN khóa PO và ghi lô, WAC, thẻ kho cùng công nợ khi duyệt. Người lập phiếu trả hoặc GRN không được tự duyệt. [Kiểm thử Wave 3B](../tests/pg-sprint3-ops-runtime.test.js)

Expected till cash equals opening cash + cash sales + paid in − cash refunds − paid out − cash drops. Variance equals counted cash minus expected cash. Keep signed values. Shift sale totals use the branch and register on the shift itself, including when looking up legacy orders without a shift reference. Partial returns take account of the points and the monetary deductions already recovered for the order.

A manager can approve an offline cash receipt for the original closed shift of the same seller and register. The receipt time must fall within that shift. Post the order and one supplemental entry for the cash leg in the same transaction. Preserve the closing figures and the original receipt and retry key. Stock, price, tax and payment checks still apply.

### 5. Reports and the business day

Group timestamped events by `Asia/Ho_Chi_Minh` (UTC+7). Preserve legacy date-only values as local calendar dates. Sales and approved returns can fall into different reporting periods. Combine approved disposal loss and approved negative stocktake adjustments for the selected branch/category. `netProfitAfterShrinkage` equals gross profit minus both losses. [Report service](../src/server/bll/reportService.js) · [Date conversion](../src/server/dal/dbAdapter.js)

Return COGS uses the quantity actually returned to sellable inventory. Quarantined units keep their original cost in COGS. Offline sale reports use the original validated sale time in Vietnam. Server posting and invoice issuance retain their own timestamps. Offline availability reserves outbox quantities until a fresh server snapshot covers their postings, including when replay is interrupted.

### 6. Additive schema evolution

Apply `ensureColumn` before any new ordinary or unique index references the column. Confirm suitable backfills and uniqueness on historical rows before activating the index. Exercise a fresh database and two consecutive startups on the same legacy fixture. Reconcile lots, orders, tenders, transfer state and foreign keys. [Schema initialization](../src/server/dal/database.js) · [Storage and recovery](database.md)

### Nhập hàng từ ASN và đối chiếu nhà cung cấp

Hiệu lực PO B2B gắn phiên bản và chi nhánh đã gửi. Báo giá lại tạo vòng thương lượng mới. Khi có phản hồi đã ký, ERP mới cho chốt đúng phiên bản. Giao nhiều đợt được tính theo lượng ASN chưa nhận và lượng thực nhận của ASN đã duyệt. Số lượng từ chối có thể được giao bù. Hủy PO sau khi đã phát sinh GRN duyệt hoặc công nợ trả 409.

Trên PostgreSQL, sự kiện chưa giao thành công chặn các sự kiện sau của cùng PO, kể cả khi đã hết lượt thử. Sau năm lần thất bại, người có quyền duyệt kiểm tra nguyên nhân và gửi lại sự kiện gốc. Người nhận chỉ ghi nhận một lần cho cùng đối tác và mã sự kiện. [Hàng đợi](../src/server/b2b/pgQueue.js)

QC tính tỷ lệ hạn dùng còn lại bằng thời gian từ ngày nhận tại Việt Nam đến hạn dùng chia cho thời gian từ ngày sản xuất đến hạn dùng. Lô hết hạn bị chặn. Lô còn hạn dưới ngưỡng cần ghi lý do ngoại lệ và qua bước duyệt độc lập với người nhận. Chỉ lượng chấp nhận tham gia sổ tồn, giá vốn và giá trị nhận hàng.

Mỗi ASN gắn một hóa đơn và một GRN có hiệu lực. GRN đối chiếu đúng hóa đơn của ASN và điều khoản PO. Dung sai mặc định bằng 0. Công nợ chỉ chi được ở trạng thái `MATCHED`. Giá trị hóa đơn đã đối chiếu gồm VAT theo chứng từ và credit được chấp nhận. Kỳ hạn tính từ ngày Việt Nam của thời điểm duyệt GRN cộng số ngày kỳ hạn đã chụp khi phát hành PO. Debit note tham chiếu duy nhất nguồn QC, sai lệch hóa đơn hoặc phiếu trả về NCC. Khi NCC chấp nhận credit cho phiếu trả, ERP ghi giảm công nợ đã đối chiếu hoặc ghi tín dụng NCC; phần đã trả thừa được lưu lại.

## Phục hồi toàn hệ thống trên PostgreSQL

Dừng ghi ở các chi nhánh và chờ các lượt gửi B2B hoàn tất trước khi phục hồi ERP. Đối chiếu PO, ASN, GRN và công nợ với Gateway trước khi mở lại hàng đợi. Bản sao ERP giữ mã sự kiện, vô hiệu hóa mã duyệt cũ và loại thông tin xác thực của worker.

Hệ thống giữ mật khẩu và PIN tại đích khi mã người dùng, tên đăng nhập, vai trò, chi nhánh, quyền trụ sở và nhà cung cấp đều khớp. Tài khoản lịch sử thiếu đối ứng hoặc đã khóa ở đích vẫn bị khóa. Quản trị viên thực hiện phải còn hoạt động và còn quyền sao lưu sau phục hồi.

## [MULTI-BRANCH ROADMAP]

- [ROADMAP / ASSUMPTION] Regional-manager jurisdiction would need a regional assignment model and enforcement tests. Today's roles distinguish store assignments and HQ access.
- PostgreSQL khóa ca của thu ngân tại quầy trước khi bán, kể cả thanh toán thẻ. Thu ngân chỉ đối chiếu phiếu tiền mặt của ca gốc đã chốt khi thời điểm bán nằm trong ca và một quản lý khác xác nhận bằng PIN. Mỗi phiếu có một bút toán bổ sung, giữ nguyên số liệu chốt két. Checkout khóa các cặp chi nhánh–sản phẩm theo thứ tự xác định trước khi quét hạn và trừ lô theo FEFO. [Kiểm thử ca và sổ bán hàng](../tests/pg-sprint3-pos-runtime.test.js)
