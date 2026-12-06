# Graph Report - retail_store_system  (2026-12-06)

## Corpus Check
- 103 files · ~202,381 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 4 file(s) not represented in the graph (top: (none) 2, .example 1, .lock 1)

## Summary
- 1067 nodes · 2212 edges · 79 communities (52 shown, 27 thin omitted)
- Extraction: 90% EXTRACTED · 10% INFERRED · 0% AMBIGUOUS · INFERRED: 220 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- Authentication & Profile Service
- Sales & Pricing Core Service
- Batch & FEFO Repository
- Sales & Return Repositories
- Catalog & Supplier Service
- Frontend Context & UI Helpers
- Warehouse & Purchase Service
- Project Manifest & Dependencies
- Frontend API Client & Loaders
- Unit & Catalog Mutations
- Financial & VAT Report Service
- Staff & Status Helpers
- catalog-data.js · src_domain_catalog_data_catalo
- payments.js · buildQuickCashDenominations()
- actions/catalog.js · handleCatalogAction()
- pos.js · addCart()
- AuditLogRepository · .append()
- sync.yml · jobs
- ref_node_fs · verify-product-images.js
- warehouseService.js · AUDIT_REASON_CODES
- ref_crypto · ref_fs
- ref_node_crypto · catalogRepositories.js
- backup.js · validateBackup()
- audit-logs.js · auditLogsView()
- ProductRepository · .addDamagedStock()
- ref_node_os · ref_node_sqlite
- reportRepository.js · ReportRepository
- rf-fix-02-p1.test.js · addDaysYmd()
- ref_node_path · browser.cjs
- customer-search.js · clearPhoneCustomer()
- features/purchases.js · createGrnModal()
- warehouseRepositories.js · StockAuditRepository
- PurchaseRepository · .constructor()
- ui.js · closeModal()
- ref_node_assert · ref_node_test
- Production Readiness Tests
- Inventory & Audit UI
- Blind Stock Audit Service
- SupplierRepository · .constructor()
- M1 RBAC API Tests
- M3 Warehouse API Tests
- Client Auth & Permissions
- calculateDiscounts() · totals()
- seed() · Store
- CategoryRepository · .constructor()
- UnitRepository · .constructor()
- SQLite Schema & Migrations
- User & Staff Repository
- Cashier Shift Repository
- VoucherRepository · .constructor()
- charts.js · categoryBarChart()
- rf-fix-01-p0.test.js · addDaysYmd()
- Syntax Check Lint Script
- HTTP Static & API Server
- domain/catalog.js · applyAllNearDatePromo()
- Customer & Supplier UI
- WriteOffRepository · .constructor()
- domain/purchases.js · approveSupplierResponse()
- Order & Receipt UI
- products.js · categoryApiModal()
- promotions.js · loadNearExpiryPromoSuggestionsIn
- createServer() · isAllowedStaticRelativePath()
- domain/inventory.js · audit()
- Returns UI
- THAM_SO Config Repository
- .prettierrc.json · printWidth
- exports.js · download()
- startTestServer() · loginAs()
- startTestServer() · loginAs()
- startServer() · close()
- Reports UI
- Staff Management UI

## God Nodes (most connected - your core abstractions)
1. `createApiRouter()` - 145 edges
2. `assertRule()` - 79 edges
3. `withTransaction()` - 64 edges
4. `NotFoundException` - 63 edges
5. `WarehouseService` - 62 edges
6. `ConflictException` - 47 edges
7. `SalesService` - 45 edges
8. `CatalogService` - 34 edges
9. `createRepositories()` - 30 edges
10. `SupplierOpsRepository` - 29 edges

## Surprising Connections (you probably didn't know these)
- `main()` --calls--> `seed()`  [EXTRACTED]
  scripts/verify-product-images.js → src/domain/seed.js
- `createServer()` --calls--> `openDatabase()`  [EXTRACTED]
  server.js → src/server/dal/database.js
- `createServer()` --calls--> `createApiRouter()`  [EXTRACTED]
  server.js → src/server/routes/api.js
- `main()` --calls--> `createServer()`  [EXTRACTED]
  tests/browser.cjs → server.js
- `startTestServer()` --calls--> `createServer()`  [EXTRACTED]
  tests/m1-rbac-api.test.js → server.js

## Import Cycles
- None detected.

## Communities (79 total, 27 thin omitted)

### Community 0 - "Authentication & Profile Service"
Cohesion: 0.06
Nodes (37): AuthService, FORBIDDEN_PROFILE_FIELDS, sanitizeUser(), NghiepVuException, UnauthorizedException, base64UrlDecode(), base64UrlEncode(), crypto (+29 more)

### Community 1 - "Sales & Pricing Core Service"
Cohesion: 0.08
Nodes (25): allocateOrderPaidTotals(), calculateOrderPricing(), computePromotionDiscount(), diffDaysYmd(), ORDER_STATUS_LABELS, parseNonNegativeInt(), parsePositiveInt(), PAYMENT_METHOD_LABELS (+17 more)

### Community 2 - "Batch & FEFO Repository"
Cohesion: 0.07
Nodes (3): BatchRepository, genId(), SupplierOpsRepository

### Community 3 - "Sales & Return Repositories"
Cohesion: 0.07
Nodes (4): CustomerRepository, OrderRepository, PromotionRepository, ReturnRepository

### Community 4 - "Catalog & Supplier Service"
Cohesion: 0.12
Nodes (17): CatalogService, diffDaysYmd(), DOC_TYPE_LABELS, fs, getAvailableProductImages(), isValidIsoYmd(), parseNonNegativeInt(), parsePaymentTermsDays() (+9 more)

### Community 5 - "Frontend Context & UI Helpers"
Cohesion: 0.07
Nodes (22): action(), auditLines, badge(), empty(), filters, foot(), ib(), icon() (+14 more)

### Community 6 - "Warehouse & Purchase Service"
Cohesion: 0.12
Nodes (4): addDaysYmd(), diffDaysYmd(), todayYmdVn(), WarehouseService

### Community 7 - "Project Manifest & Dependencies"
Cohesion: 0.07
Nodes (34): dependencies, chart.js@^4.6.1, @fontsource/be-vietnam-pro@^5.3.0, lucide@^1.76.0, notyf@^3.10.0, description, devDependencies, prettier@^3.10.1 (+26 more)

### Community 8 - "Frontend API Client & Loaders"
Cohesion: 0.07
Nodes (13): addVnDaysYmd(), api, apiRequest(), apiState, getAuthToken(), getDefaultReportRange(), loadPosData(), loadReportsData() (+5 more)

### Community 9 - "Unit & Catalog Mutations"
Cohesion: 0.15
Nodes (6): toUnitDto(), ConflictException, ForbiddenException, toCustomerDto(), toReturnDetailDto(), createApiRouter()

### Community 10 - "Financial & VAT Report Service"
Cohesion: 0.15
Nodes (20): addUtcDays(), allocateOrderItemFinancials(), allocateReturnFinancials(), computeFinancialMetrics(), diffUtcDays(), formatDayLabel(), formatMonthLabel(), getOrderPreTax() (+12 more)

### Community 11 - "Staff & Status Helpers"
Cohesion: 0.19
Nodes (5): NotFoundException, isValidIsoYmd(), parsePositiveInt(), toPurchaseDetailDto(), withTransaction()

### Community 12 - "catalog-data.js · src_domain_catalog_data_catalo"
Cohesion: 0.11
Nodes (14): { DatabaseSync }, DEFAULT_CATEGORIES, DEFAULT_THAM_SO, DEFAULT_UNITS, fs, path, PERMISSION_DEFINITIONS, ROLE_DEFINITIONS (+6 more)

### Community 13 - "payments.js · buildQuickCashDenominations()"
Cohesion: 0.18
Nodes (18): buildQuickCashDenominations(), buildVietQrPayload(), checkoutModal(), _crc16CcittFalse(), _emvTlv(), generateQrMatrix(), _GF_EXP, _GF_LOG (+10 more)

### Community 14 - "actions/catalog.js · handleCatalogAction()"
Cohesion: 0.13
Nodes (10): handleCatalogAction(), handleInventoryAction(), handleNavigationAction(), handleOrdersAction(), handleReturnsAction(), __barcodeLastHit, handleSalesAction(), startBarcodeCamera() (+2 more)

### Community 15 - "pos.js · addCart()"
Cohesion: 0.18
Nodes (10): addCart(), applyPosPromoCode(), applyPosVoucherCode(), computePosCartPricing(), holdCurrentPosOrder(), persistHeldOrders(), posView(), resetPosCart() (+2 more)

### Community 16 - "AuditLogRepository · .append()"
Cohesion: 0.12
Nodes (5): AuditLogRepository, createRepositories(), genId(), RoleRepository, TokenRevocationRepository

### Community 17 - "sync.yml · jobs"
Cohesion: 0.13
Nodes (14): jobs, sync, name, on, workflow_dispatch, contents, name, run (+6 more)

### Community 18 - "ref_node_fs · verify-product-images.js"
Cohesion: 0.17
Nodes (13): crypto, fs, IGNORED_FALLBACKS, IMG_DIR, isValidEan13(), main(), parseSourcesCsv(), path (+5 more)

### Community 19 - "warehouseService.js · AUDIT_REASON_CODES"
Cohesion: 0.15
Nodes (11): AUDIT_REASON_CODES, AUDIT_STATUS_LABELS, BATCH_STATUS_LABELS, GRN_STATUS_LABELS, PAYABLE_STATUS_LABELS, PURCHASE_STATUS_LABELS, SUPPLIER_RETURN_STATUS_LABELS, toAuditSummaryDto() (+3 more)

### Community 20 - "ref_crypto · ref_fs"
Cohesion: 0.14
Nodes (3): calculateProfitAndLoss(), assert, test

### Community 21 - "ref_node_crypto · catalogRepositories.js"
Cohesion: 0.20
Nodes (5): crypto, genId(), StockMovementRepository, crypto, crypto

### Community 22 - "backup.js · validateBackup()"
Cohesion: 0.27
Nodes (5): validateBackup(), available(), createReturn(), resolveReturn(), importBackup()

### Community 23 - "audit-logs.js · auditLogsView()"
Cohesion: 0.22
Nodes (9): auditLogsView(), dashboardView(), settingsView(), buildSidebarNav(), getRouteFromHash(), navigate(), render(), renderBreadcrumb() (+1 more)

### Community 25 - "ref_node_os · ref_node_sqlite"
Cohesion: 0.18
Nodes (9): addDaysYmd(), assert, createIsolatedProduct(), { DatabaseSync }, fs, http, os, path (+1 more)

### Community 27 - "rf-fix-02-p1.test.js · addDaysYmd()"
Cohesion: 0.21
Nodes (9): addDaysYmd(), assert, createConfirmedPoWithPayable(), startTestServer(), assertLedgerParity(), loginAs(), reqJson(), test (+1 more)

### Community 28 - "ref_node_path · browser.cjs"
Cohesion: 0.20
Nodes (7): assert, delay(), fs, main(), os, path, { spawn }

### Community 29 - "customer-search.js · clearPhoneCustomer()"
Cohesion: 0.33
Nodes (10): clearPhoneCustomer(), customerLookupHTML(), customerSearchState, hideCustomerSuggestions(), matchingPhoneCustomers(), phoneDigits(), renderCustomerSuggestions(), searchCustomerPhone() (+2 more)

### Community 30 - "features/purchases.js · createGrnModal()"
Cohesion: 0.22
Nodes (5): purchaseModal(), purchasesView(), renderPurchaseLines(), supplierPortalView(), updatePurchaseOptions()

### Community 33 - "ui.js · closeModal()"
Cohesion: 0.22
Nodes (4): confirmation(), getNotyf(), notify(), showModal()

### Community 34 - "ref_node_assert · ref_node_test"
Cohesion: 0.22
Nodes (4): assert, test, assert, test

### Community 35 - "Production Readiness Tests"
Cohesion: 0.24
Nodes (7): assert, { performance }, startServer(), loginAs(), openShift(), reqRaw(), test

### Community 36 - "Inventory & Audit UI"
Cohesion: 0.22
Nodes (4): AUDIT_REASON_OPTIONS, auditModal(), inventoryView(), renderAuditLines()

### Community 39 - "M1 RBAC API Tests"
Cohesion: 0.25
Nodes (7): assert, { execFileSync }, path, startTestServer(), loginAs(), req(), test

### Community 40 - "M3 Warehouse API Tests"
Cohesion: 0.25
Nodes (7): computeWeightedAverageCost(), assert, http, startTestServer(), loginAs(), reqJson(), test

### Community 41 - "Client Auth & Permissions"
Cohesion: 0.28
Nodes (4): can(), hasPermission(), require(), requirePermission()

### Community 42 - "calculateDiscounts() · totals()"
Cohesion: 0.31
Nodes (6): calculateDiscounts(), totals(), checkout(), clearDraft(), hold(), saveDraft()

### Community 46 - "SQLite Schema & Migrations"
Cohesion: 0.28
Nodes (9): openDatabase(), runSafeMigrations(), seedCoreData(), startTestServer(), loginAs(), reqJson(), startTestServer(), loginAs() (+1 more)

### Community 50 - "charts.js · categoryBarChart()"
Cohesion: 0.25
Nodes (4): _chartInstances, destroyAllCharts(), mountCharts(), _pendingChartConfigs

### Community 51 - "rf-fix-01-p0.test.js · addDaysYmd()"
Cohesion: 0.25
Nodes (5): assert, startTestServer(), loginAs(), reqJson(), test

### Community 52 - "Syntax Check Lint Script"
Cohesion: 0.25
Nodes (7): { execFileSync }, files, fs, ignoreDirs, path, root, walk()

### Community 53 - "HTTP Static & API Server"
Cohesion: 0.25
Nodes (7): ALLOWED_ROOT_FILES, ALLOWED_STATIC_DIRS, fs, http, MIME_TYPES, path, SECURITY_HEADERS

### Community 54 - "domain/catalog.js · applyAllNearDatePromo()"
Cohesion: 0.36
Nodes (5): applyAllNearDatePromo(), getExpiryInfo(), importReferenceCatalogCsv(), isValidEan13(), toggleNearDatePromo()

### Community 55 - "Customer & Supplier UI"
Cohesion: 0.32
Nodes (3): customersApiView(), entitiesView(), suppliersApiView()

### Community 58 - "Order & Receipt UI"
Cohesion: 0.48
Nodes (6): invoiceDownload(), orderDetail(), ordersView(), orderTable(), printInvoice(), receiptHTML()

### Community 61 - "createServer() · isAllowedStaticRelativePath()"
Cohesion: 0.50
Nodes (5): createServer(), isAllowedStaticRelativePath(), startTestServer(), loginAs(), reqJson()

### Community 62 - "domain/inventory.js · audit()"
Cohesion: 0.70
Nodes (4): audit(), auditExpiredProducts(), move(), resolveAudit()

### Community 63 - "Returns UI"
Cohesion: 0.50
Nodes (3): returnModal(), returnsView(), searchReturn()

### Community 65 - ".prettierrc.json · printWidth"
Cohesion: 0.50
Nodes (3): printWidth, singleQuote, tabWidth

### Community 69 - "startTestServer() · loginAs()"
Cohesion: 0.83
Nodes (4): startTestServer(), loginAs(), openShift(), reqJson()

### Community 70 - "startTestServer() · loginAs()"
Cohesion: 0.83
Nodes (4): startTestServer(), loginAs(), openShift(), reqJson()

### Community 71 - "startServer() · close()"
Cohesion: 0.67
Nodes (3): startServer(), loginAs(), reqRaw()

## Knowledge Gaps
- **27 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `createRepositories()` connect `AuditLogRepository · .append()` to `Authentication & Profile Service`, `Sales & Pricing Core Service`, `Batch & FEFO Repository`, `Sales & Return Repositories`, `Unit & Catalog Mutations`, `ref_node_crypto · catalogRepositories.js`, `ProductRepository · .addDamagedStock()`, `reportRepository.js · ReportRepository`, `rf-fix-02-p1.test.js · addDaysYmd()`, `warehouseRepositories.js · StockAuditRepository`, `PurchaseRepository · .constructor()`, `ref_node_assert · ref_node_test`, `SupplierRepository · .constructor()`, `M3 Warehouse API Tests`, `CategoryRepository · .constructor()`, `UnitRepository · .constructor()`, `User & Staff Repository`, `Cashier Shift Repository`, `VoucherRepository · .constructor()`, `rf-fix-01-p0.test.js · addDaysYmd()`, `WriteOffRepository · .constructor()`, `THAM_SO Config Repository`?**
  _High betweenness centrality (0.143) - this node is a cross-community bridge._
- **Are the 114 inferred relationships involving `createApiRouter()` (e.g. with `routes/api.js` and `.changePassword()`) actually correct?**
  _`createApiRouter()` has 114 INFERRED edges - model-reasoned connections that need verification._
- **Should `Authentication & Profile Service` be split into smaller, more focused modules?**
  _Cohesion score 0.06498015873015874 - nodes in this community are weakly interconnected._
- **Why does `createApiRouter()` connect `Unit & Catalog Mutations` to `Authentication & Profile Service`, `Sales & Pricing Core Service`, `Catalog & Supplier Service`, `Blind Stock Audit Service`, `Warehouse & Purchase Service`, `startTestServer() · loginAs()`, `M3 Warehouse API Tests`, `startTestServer() · loginAs()`, `Financial & VAT Report Service`, `Staff & Status Helpers`, `catalog-data.js · src_domain_catalog_data_catalo`, `SQLite Schema & Migrations`, `AuditLogRepository · .append()`, `warehouseService.js · AUDIT_REASON_CODES`, `HTTP Static & API Server`, `ref_node_os · ref_node_sqlite`, `createServer() · isAllowedStaticRelativePath()`?**
  _High betweenness centrality (0.138) - this node is a cross-community bridge._
- **Should `Sales & Pricing Core Service` be split into smaller, more focused modules?**
  _Cohesion score 0.07946127946127945 - nodes in this community are weakly interconnected._
- **Why does `SupplierOpsRepository` connect `Batch & FEFO Repository` to `AuditLogRepository · .append()`, `ref_node_crypto · catalogRepositories.js`?**
  _High betweenness centrality (0.038) - this node is a cross-community bridge._
- **Should `Batch & FEFO Repository` be split into smaller, more focused modules?**
  _Cohesion score 0.07084785133565621 - nodes in this community are weakly interconnected._