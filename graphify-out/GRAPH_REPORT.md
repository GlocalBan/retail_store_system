# Graph Report - retail_store_system  (2026-12-06)

## Corpus Check
- 94 files · ~206,197 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 4 file(s) not represented in the graph (top: (none) 2, .example 1, .lock 1)

## Summary
- 1104 nodes · 2296 edges · 77 communities (45 shown, 32 thin omitted)
- Extraction: 90% EXTRACTED · 10% INFERRED · 0% AMBIGUOUS · INFERRED: 228 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `936e630`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- Community 0
- Community 1
- Community 2
- Community 3
- Community 4
- Community 5
- Community 6
- Community 7
- Community 8
- Community 9
- Community 10
- Community 11
- Community 12
- Community 13
- Community 14
- Community 15
- Community 16
- Community 17
- Community 18
- Community 19
- Community 20
- Community 21
- Community 22
- Community 23
- Community 24
- Community 25
- Community 26
- Community 27
- Community 28
- Community 29
- Community 30
- Community 31
- Community 32
- Community 33
- Community 34
- Community 35
- Community 36
- Community 37
- Community 38
- Community 39
- Community 40
- Community 41
- Community 42
- Community 43
- Community 44
- Community 45
- Community 46
- Community 47
- Community 48
- Community 49
- Community 50
- Community 51
- Community 52
- Community 53
- Community 54
- Community 55
- Community 56
- Community 57
- Community 58
- Community 59
- Community 60
- Community 61
- Community 62
- Community 63
- Community 64
- Community 65
- Community 66
- Community 69
- Community 70
- Community 71

## God Nodes (most connected - your core abstractions)
1. `createApiRouter()` - 147 edges
2. `assertRule()` - 82 edges
3. `NotFoundException` - 65 edges
4. `withTransaction()` - 65 edges
5. `WarehouseService` - 62 edges
6. `SalesService` - 49 edges
7. `ConflictException` - 47 edges
8. `CatalogService` - 34 edges
9. `createRepositories()` - 31 edges
10. `ForbiddenException` - 30 edges

## Surprising Connections (you probably didn't know these)
- `main()` --calls--> `seed()`  [EXTRACTED]
  scripts/verify-product-images.js → src/domain/seed.js
- `createServer()` --calls--> `openDatabase()`  [EXTRACTED]
  server.js → src/server/dal/database.js
- `createServer()` --calls--> `createApiRouter()`  [EXTRACTED]
  server.js → src/server/routes/api.js
- `main()` --calls--> `createServer()`  [EXTRACTED]
  tests/browser.cjs → server.js
- `startServer()` --calls--> `createServer()`  [EXTRACTED]
  tests/loyalty-and-admin-rbac.test.js → server.js
- `startServer()` --calls--> `createServer()`  [EXTRACTED]
  tests/nfr05-production-ready.test.js → server.js
- `startTestServer()` --calls--> `createServer()`  [EXTRACTED]
  tests/phase2-retail-ops.test.js → server.js
- `startTestServer()` --calls--> `createServer()`  [EXTRACTED]
  tests/rf-fix-01-p0.test.js → server.js

## Import Cycles
- None detected.

## Communities (77 total, 32 thin omitted)

### Community 0 - "Community 0"
Cohesion: 0.07
Nodes (27): allocateOrderPaidTotals(), diffDaysYmd(), normalizePhone(), ORDER_STATUS_LABELS, parseAdjustDelta(), parseNonNegativeInt(), parsePositiveInt(), parseRedeemPoints() (+19 more)

### Community 1 - "Community 1"
Cohesion: 0.06
Nodes (40): AuthService, DUMMY_PASSWORD_HASH, FORBIDDEN_PROFILE_FIELDS, sanitizeUser(), NghiepVuException, UnauthorizedException, base64UrlDecode(), base64UrlEncode() (+32 more)

### Community 2 - "Community 2"
Cohesion: 0.09
Nodes (9): ConflictException, ForbiddenException, NotFoundException, addDaysYmd(), computeWeightedAverageCost(), diffDaysYmd(), toAuditDetailDto(), todayYmdVn() (+1 more)

### Community 3 - "Community 3"
Cohesion: 0.10
Nodes (18): CatalogService, diffDaysYmd(), DOC_TYPE_LABELS, fs, getAvailableProductImages(), isValidIsoYmd(), parseNonNegativeInt(), parsePaymentTermsDays() (+10 more)

### Community 4 - "Community 4"
Cohesion: 0.06
Nodes (22): action(), auditLines, badge(), empty(), filters, foot(), ib(), icon() (+14 more)

### Community 5 - "Community 5"
Cohesion: 0.07
Nodes (34): dependencies, chart.js@^4.6.1, @fontsource/be-vietnam-pro@^5.3.0, lucide@^1.76.0, notyf@^3.10.0, description, devDependencies, prettier@^3.10.1 (+26 more)

### Community 6 - "Community 6"
Cohesion: 0.07
Nodes (13): addVnDaysYmd(), api, apiRequest(), apiState, getAuthToken(), getDefaultReportRange(), loadPosData(), loadReportsData() (+5 more)

### Community 7 - "Community 7"
Cohesion: 0.08
Nodes (25): { DatabaseSync }, DEFAULT_CATEGORIES, DEFAULT_THAM_SO, DEFAULT_UNITS, fs, openDatabase(), path, PERMISSION_DEFINITIONS (+17 more)

### Community 8 - "Community 8"
Cohesion: 0.13
Nodes (23): addUtcDays(), allocateOrderItemFinancials(), allocateReturnFinancials(), computeFinancialMetrics(), diffUtcDays(), formatDayLabel(), formatMonthLabel(), getOrderPreTax() (+15 more)

### Community 11 - "Community 11"
Cohesion: 0.10
Nodes (14): { execFileSync }, files, fs, ignoreDirs, path, root, walk(), assert (+6 more)

### Community 12 - "Community 12"
Cohesion: 0.13
Nodes (6): AuditLogRepository, createRepositories(), crypto, genId(), TokenRevocationRepository, CustomerPointRepository

### Community 13 - "Community 13"
Cohesion: 0.13
Nodes (16): ALLOWED_ROOT_FILES, ALLOWED_STATIC_DIRS, createServer(), fs, http, isAllowedStaticRelativePath(), MIME_TYPES, path (+8 more)

### Community 14 - "Community 14"
Cohesion: 0.18
Nodes (18): buildQuickCashDenominations(), buildVietQrPayload(), checkoutModal(), _crc16CcittFalse(), _emvTlv(), generateQrMatrix(), _GF_EXP, _GF_LOG (+10 more)

### Community 15 - "Community 15"
Cohesion: 0.22
Nodes (4): assertRule(), isValidIsoYmd(), parseNonNegativeInt(), parsePositiveInt()

### Community 16 - "Community 16"
Cohesion: 0.13
Nodes (10): handleCatalogAction(), handleInventoryAction(), handleNavigationAction(), handleOrdersAction(), handleReturnsAction(), __barcodeLastHit, handleSalesAction(), startBarcodeCamera() (+2 more)

### Community 17 - "Community 17"
Cohesion: 0.14
Nodes (9): assert, test, assert, startTestServer(), loginAs(), reqJson(), test, assert (+1 more)

### Community 18 - "Community 18"
Cohesion: 0.18
Nodes (10): addCart(), applyPosPromoCode(), applyPosVoucherCode(), computePosCartPricing(), holdCurrentPosOrder(), persistHeldOrders(), posView(), resetPosCart() (+2 more)

### Community 19 - "Community 19"
Cohesion: 0.13
Nodes (12): AUDIT_REASON_CODES, AUDIT_STATUS_LABELS, BATCH_STATUS_LABELS, GRN_STATUS_LABELS, PAYABLE_STATUS_LABELS, PURCHASE_STATUS_LABELS, SUPPLIER_RETURN_STATUS_LABELS, toAuditSummaryDto() (+4 more)

### Community 20 - "Community 20"
Cohesion: 0.13
Nodes (14): jobs, sync, name, on, workflow_dispatch, contents, name, run (+6 more)

### Community 21 - "Community 21"
Cohesion: 0.16
Nodes (13): addDaysYmd(), assert, createIsolatedProduct(), { DatabaseSync }, fs, http, os, path (+5 more)

### Community 22 - "Community 22"
Cohesion: 0.14
Nodes (3): calculateProfitAndLoss(), assert, test

### Community 23 - "Community 23"
Cohesion: 0.19
Nodes (13): crypto, fs, IGNORED_FALLBACKS, IMG_DIR, isValidEan13(), main(), parseSourcesCsv(), path (+5 more)

### Community 24 - "Community 24"
Cohesion: 0.27
Nodes (5): validateBackup(), available(), createReturn(), resolveReturn(), importBackup()

### Community 25 - "Community 25"
Cohesion: 0.22
Nodes (9): auditLogsView(), dashboardView(), settingsView(), buildSidebarNav(), getRouteFromHash(), navigate(), render(), renderBreadcrumb() (+1 more)

### Community 30 - "Community 30"
Cohesion: 0.21
Nodes (9): addDaysYmd(), assert, createConfirmedPoWithPayable(), startTestServer(), assertLedgerParity(), loginAs(), reqJson(), test (+1 more)

### Community 31 - "Community 31"
Cohesion: 0.33
Nodes (10): clearPhoneCustomer(), customerLookupHTML(), customerSearchState, hideCustomerSuggestions(), matchingPhoneCustomers(), phoneDigits(), renderCustomerSuggestions(), searchCustomerPhone() (+2 more)

### Community 32 - "Community 32"
Cohesion: 0.22
Nodes (5): purchaseModal(), purchasesView(), renderPurchaseLines(), supplierPortalView(), updatePurchaseOptions()

### Community 35 - "Community 35"
Cohesion: 0.22
Nodes (4): confirmation(), getNotyf(), notify(), showModal()

### Community 36 - "Community 36"
Cohesion: 0.24
Nodes (7): assert, { performance }, startServer(), loginAs(), openShift(), reqRaw(), test

### Community 37 - "Community 37"
Cohesion: 0.36
Nodes (3): seed(), Store, seedCoreData()

### Community 38 - "Community 38"
Cohesion: 0.24
Nodes (4): customersApiView(), entitiesView(), POINT_TX_TYPE_LABELS, suppliersApiView()

### Community 39 - "Community 39"
Cohesion: 0.22
Nodes (4): AUDIT_REASON_OPTIONS, auditModal(), inventoryView(), renderAuditLines()

### Community 40 - "Community 40"
Cohesion: 0.27
Nodes (9): calculateOrderPricing(), computePromotionDiscount(), assert, http, startTestServer(), loginAs(), openShift(), reqJson() (+1 more)

### Community 44 - "Community 44"
Cohesion: 0.28
Nodes (3): crypto, genId(), StockMovementRepository

### Community 45 - "Community 45"
Cohesion: 0.28
Nodes (4): can(), hasPermission(), require(), requirePermission()

### Community 46 - "Community 46"
Cohesion: 0.31
Nodes (6): calculateDiscounts(), totals(), checkout(), clearDraft(), hold(), saveDraft()

### Community 52 - "Community 52"
Cohesion: 0.25
Nodes (4): _chartInstances, destroyAllCharts(), mountCharts(), _pendingChartConfigs

### Community 53 - "Community 53"
Cohesion: 0.36
Nodes (5): applyAllNearDatePromo(), getExpiryInfo(), importReferenceCatalogCsv(), isValidEan13(), toggleNearDatePromo()

### Community 54 - "Community 54"
Cohesion: 0.29
Nodes (5): assert, startServer(), loginAs(), reqRaw(), test

### Community 56 - "Community 56"
Cohesion: 0.48
Nodes (6): invoiceDownload(), orderDetail(), ordersView(), orderTable(), printInvoice(), receiptHTML()

### Community 61 - "Community 61"
Cohesion: 0.60
Nodes (5): startServer(), createSecondManager(), loginAs(), openShift(), reqRaw()

### Community 62 - "Community 62"
Cohesion: 0.70
Nodes (4): audit(), auditExpiredProducts(), move(), resolveAudit()

### Community 63 - "Community 63"
Cohesion: 0.50
Nodes (3): returnModal(), returnsView(), searchReturn()

### Community 65 - "Community 65"
Cohesion: 0.50
Nodes (3): startTestServer(), loginAs(), reqJson()

### Community 66 - "Community 66"
Cohesion: 0.50
Nodes (3): printWidth, singleQuote, tabWidth

## Knowledge Gaps
- **32 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.