# Graph Report - retail_store_system  (2026-12-07)

## Corpus Check
- 999 files · ~271,643 words
- Verdict: corpus is large enough that graph structure adds value.

## Summary
- 1918 nodes · 4053 edges · 106 communities (64 shown, 42 thin omitted)
- Extraction: 92% EXTRACTED · 8% INFERRED · 0% AMBIGUOUS · INFERRED: 314 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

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
- Community 67
- Community 68
- Community 69
- Community 70
- Community 71
- Community 72
- Community 73
- Community 74
- Community 75
- Community 76
- Community 77
- Community 78
- Community 79
- Community 80
- Community 81
- Community 82
- Community 83
- Community 84
- Community 85
- Community 86
- Community 87
- Community 88
- Community 89
- Community 90
- Community 91
- Community 92
- Community 93
- Community 94
- Community 97
- Community 98
- Community 99

## God Nodes (most connected - your core abstractions)
1. `createApiRouter()` - 144 edges
2. `tn` - 131 edges
3. `withTransaction()` - 65 edges
4. `WarehouseService` - 63 edges
5. `js` - 58 edges
6. `SalesService` - 49 edges
7. `s()` - 44 edges
8. `CatalogService` - 35 edges
9. `_n` - 34 edges
10. `n()` - 31 edges

## Surprising Connections (you probably didn't know these)
- `startTestServer()` --calls--> `createApiRouter()`  [EXTRACTED]
  tests/m2-catalog-api.test.js → src/server/routes/api.js
- `startTestServer()` --calls--> `createApiRouter()`  [EXTRACTED]
  tests/m3-warehouse-api.test.js → src/server/routes/api.js
- `startTestServer()` --calls--> `openDatabase()`  [EXTRACTED]
  tests/m5-reports-rbac.test.js → src/server/dal/database.js
- `startTestServer()` --calls--> `createApiRouter()`  [EXTRACTED]
  tests/m5-reports-rbac.test.js → src/server/routes/api.js
- `main()` --calls--> `createServer()`  [EXTRACTED]
  tests/browser.cjs → server.js

## Import Cycles
- None detected.

## Communities (106 total, 42 thin omitted)

### Community 0 - "Community 0"
Cohesion: 0.05
Nodes (20): afterInit(), Ba(), Ca(), Ci(), f(), generateLabels(), ki(), Na (+12 more)

### Community 1 - "Community 1"
Cohesion: 0.05
Nodes (15): Bn(), _calculateBarValuePixels(), getLabelAndValue(), getMaxOverflow(), initialize(), jn(), js, g() (+7 more)

### Community 2 - "Community 2"
Cohesion: 0.04
Nodes (34): at(), b(), beforeDatasetDraw(), beforeDatasetsDraw(), beforeDraw(), beforeLayout(), buildLookupTable(), cn() (+26 more)

### Community 3 - "Community 3"
Cohesion: 0.10
Nodes (7): isValidIsoYmd(), parseNonNegativeInt(), parsePositiveInt(), toAuditDetailDto(), toPurchaseDetailDto(), WarehouseService, withTransaction()

### Community 4 - "Community 4"
Cohesion: 0.08
Nodes (17): CatalogService, diffDaysYmd(), DOC_TYPE_LABELS, fs, getAvailableProductImages(), isValidIsoYmd(), parseNonNegativeInt(), parsePaymentTermsDays() (+9 more)

### Community 5 - "Community 5"
Cohesion: 0.09
Nodes (15): allocateCheckoutLineFinancials(), allocateOrderPaidTotals(), diffDaysYmd(), normalizePhone(), parseNonNegativeInt(), parsePositiveInt(), parseRedeemPoints(), proRataByWeights() (+7 more)

### Community 6 - "Community 6"
Cohesion: 0.05
Nodes (27): action(), auditLines, badge(), BrowserSessionStore, dayKey(), DEFAULT_STORE_SETTINGS, empty(), expiryBadge() (+19 more)

### Community 7 - "Community 7"
Cohesion: 0.07
Nodes (13): ce(), de, en, he(), It(), Jt, kt(), mt() (+5 more)

### Community 9 - "Community 9"
Cohesion: 0.08
Nodes (26): DUMMY_PASSWORD_HASH, FORBIDDEN_PROFILE_FIELDS, assertRule(), ConflictException, ForbiddenException, NghiepVuException, NotFoundException, UnauthorizedException (+18 more)

### Community 10 - "Community 10"
Cohesion: 0.07
Nodes (26): ALLOWED_ROOT_FILES, ALLOWED_STATIC_DIRS, createServer(), fs, http, isAllowedStaticRelativePath(), MIME_TYPES, path (+18 more)

### Community 11 - "Community 11"
Cohesion: 0.07
Nodes (27): hashPassword(), { DatabaseSync }, DEFAULT_CATEGORIES, DEFAULT_THAM_SO, DEFAULT_UNITS, fs, openDatabase(), path (+19 more)

### Community 12 - "Community 12"
Cohesion: 0.06
Nodes (35): dependencies, chart.js@^4.6.1, @fontsource/be-vietnam-pro@^5.3.0, lucide@^1.76.0, notyf@^3.10.0, description, devDependencies, prettier@^3.10.1 (+27 more)

### Community 13 - "Community 13"
Cohesion: 0.07
Nodes (13): addVnDaysYmd(), api, apiRequest(), apiState, getAuthToken(), getDefaultReportRange(), loadPosData(), loadReportsData() (+5 more)

### Community 14 - "Community 14"
Cohesion: 0.10
Nodes (5): an(), on, rn(), sn, wn()

### Community 15 - "Community 15"
Cohesion: 0.08
Nodes (10): crypto, genId(), StockMovementRepository, AuditLogRepository, createRepositories(), crypto, genId(), RoleRepository (+2 more)

### Community 16 - "Community 16"
Cohesion: 0.11
Nodes (4): fn(), gn(), _n, xn()

### Community 17 - "Community 17"
Cohesion: 0.13
Nodes (23): addUtcDays(), allocateOrderItemFinancials(), allocateReturnFinancials(), computeFinancialMetrics(), diffUtcDays(), formatDayLabel(), formatMonthLabel(), getOrderPreTax() (+15 more)

### Community 18 - "Community 18"
Cohesion: 0.09
Nodes (19): bo, De(), et(), H(), ho(), _i(), ii(), ji() (+11 more)

### Community 19 - "Community 19"
Cohesion: 0.11
Nodes (6): Ae(), Gs(), Ie(), Qs(), d(), t()

### Community 20 - "Community 20"
Cohesion: 0.15
Nodes (9): AuthService, sanitizeUser(), hashPasswordAsync(), verifyPasswordAsync(), StaffService, toAuditSummaryDto(), toPurchaseSummaryDto(), validateDateRange() (+1 more)

### Community 21 - "Community 21"
Cohesion: 0.10
Nodes (23): buildTicks(), _calculateBarIndexPixels(), _getAxis(), _getAxisCount(), getFirstScaleIdForIndexAxis(), getPixelForTick(), getPixelForValue(), _getRuler() (+15 more)

### Community 22 - "Community 22"
Cohesion: 0.10
Nodes (22): ai(), ct(), dataset(), draw(), _e(), Ee(), fo(), hi() (+14 more)

### Community 23 - "Community 23"
Cohesion: 0.15
Nodes (6): Bo(), _generate(), _getTimestampsForTable(), Ho, l(), nt()

### Community 24 - "Community 24"
Cohesion: 0.10
Nodes (9): Bi(), ca, da(), Fi(), io(), na(), oo, $s (+1 more)

### Community 25 - "Community 25"
Cohesion: 0.13
Nodes (19): g(), j(), ko(), m(), n(), o(), Oe(), p() (+11 more)

### Community 27 - "Community 27"
Cohesion: 0.14
Nodes (4): dt(), ke(), Pn(), Sn()

### Community 30 - "Community 30"
Cohesion: 0.10
Nodes (14): { execFileSync }, files, fs, ignoreDirs, path, root, walk(), assert (+6 more)

### Community 31 - "Community 31"
Cohesion: 0.11
Nodes (13): createLoginRateLimiter(), bumpBucket(), pruneMap(), getClientIp(), assert, fs, path, ROOT_DIR (+5 more)

### Community 32 - "Community 32"
Cohesion: 0.15
Nodes (8): a(), aa(), afterDatasetsUpdate(), configure(), determineDataLimits(), Di(), ra(), So

### Community 33 - "Community 33"
Cohesion: 0.16
Nodes (12): addDaysYmd(), AUDIT_REASON_CODES, AUDIT_STATUS_LABELS, BATCH_STATUS_LABELS, computeWeightedAverageCost(), diffDaysYmd(), GRN_STATUS_LABELS, PAYABLE_STATUS_LABELS (+4 more)

### Community 34 - "Community 34"
Cohesion: 0.18
Nodes (18): buildQuickCashDenominations(), buildVietQrPayload(), checkoutModal(), _crc16CcittFalse(), _emvTlv(), generateQrMatrix(), _GF_EXP, _GF_LOG (+10 more)

### Community 35 - "Community 35"
Cohesion: 0.17
Nodes (13): addCart(), applyPosPromoCode(), applyPosVoucherCode(), clearHeldOrdersStorage(), computePosCartPricing(), getHeldOrdersStorageKey(), holdCurrentPosOrder(), persistHeldOrders() (+5 more)

### Community 36 - "Community 36"
Cohesion: 0.13
Nodes (10): handleCatalogAction(), handleInventoryAction(), handleNavigationAction(), handleOrdersAction(), handleReturnsAction(), __barcodeLastHit, handleSalesAction(), startBarcodeCamera() (+2 more)

### Community 37 - "Community 37"
Cohesion: 0.16
Nodes (15): base64UrlDecode(), base64UrlEncode(), crypto, DEFAULT_TTL_SEC, resolveJwtSecret(), SCRYPT_PARAMS, signToken(), verifyToken() (+7 more)

### Community 38 - "Community 38"
Cohesion: 0.15
Nodes (10): Be(), bs(), Fs(), ge(), ms(), Ss, vs(), we() (+2 more)

### Community 40 - "Community 40"
Cohesion: 0.18
Nodes (6): parseAdjustDelta(), toCustomerDto(), toOrderSummaryDto(), toPointTransactionDto(), toReturnSummaryDto(), validateDateRange()

### Community 41 - "Community 41"
Cohesion: 0.18
Nodes (8): BACKUP_KEY_SET, BACKUP_TABLES, castThamSoValue(), crypto, isValidCalendarYmd(), REQUIRED_BACKUP_KEYS, SUPPORTED_BACKUP_VERSIONS, SystemService

### Community 42 - "Community 42"
Cohesion: 0.17
Nodes (13): dn(), e(), ei(), fe(), gi(), je(), mi(), ps() (+5 more)

### Community 43 - "Community 43"
Cohesion: 0.13
Nodes (14): jobs, sync, name, on, workflow_dispatch, contents, name, run (+6 more)

### Community 44 - "Community 44"
Cohesion: 0.17
Nodes (13): crypto, fs, IGNORED_FALLBACKS, IMG_DIR, isValidEan13(), main(), parseSourcesCsv(), path (+5 more)

### Community 45 - "Community 45"
Cohesion: 0.16
Nodes (13): addDaysYmd(), assert, createIsolatedProduct(), { DatabaseSync }, fs, http, os, path (+5 more)

### Community 48 - "Community 48"
Cohesion: 0.14
Nodes (3): calculateProfitAndLoss(), assert, test

### Community 49 - "Community 49"
Cohesion: 0.27
Nodes (5): validateBackup(), available(), createReturn(), resolveReturn(), importBackup()

### Community 50 - "Community 50"
Cohesion: 0.22
Nodes (9): auditLogsView(), dashboardView(), settingsView(), buildSidebarNav(), getRouteFromHash(), navigate(), render(), renderBreadcrumb() (+1 more)

### Community 55 - "Community 55"
Cohesion: 0.18
Nodes (5): confirmation(), confirmContext, getNotyf(), notify(), showModal()

### Community 58 - "Community 58"
Cohesion: 0.21
Nodes (9): escapeCsvCell(), formatCsv(), assert, { performance }, startServer(), loginAs(), openShift(), reqRaw() (+1 more)

### Community 60 - "Community 60"
Cohesion: 0.21
Nodes (9): addDaysYmd(), assert, createConfirmedPoWithPayable(), startTestServer(), assertLedgerParity(), loginAs(), reqJson(), test (+1 more)

### Community 61 - "Community 61"
Cohesion: 0.20
Nodes (10): addElements(), as(), es(), is(), ns(), os(), rs(), ss() (+2 more)

### Community 62 - "Community 62"
Cohesion: 0.24
Nodes (11): ao(), co(), Do(), ha(), inRange(), inXRange(), inYRange(), la() (+3 more)

### Community 63 - "Community 63"
Cohesion: 0.33
Nodes (10): clearPhoneCustomer(), customerLookupHTML(), customerSearchState, hideCustomerSuggestions(), matchingPhoneCustomers(), phoneDigits(), renderCustomerSuggestions(), searchCustomerPhone() (+2 more)

### Community 64 - "Community 64"
Cohesion: 0.22
Nodes (5): purchaseModal(), purchasesView(), renderPurchaseLines(), supplierPortalView(), updatePurchaseOptions()

### Community 67 - "Community 67"
Cohesion: 0.24
Nodes (4): customersApiView(), entitiesView(), POINT_TX_TYPE_LABELS, suppliersApiView()

### Community 68 - "Community 68"
Cohesion: 0.22
Nodes (4): AUDIT_REASON_OPTIONS, auditModal(), inventoryView(), renderAuditLines()

### Community 69 - "Community 69"
Cohesion: 0.27
Nodes (9): calculateOrderPricing(), computePromotionDiscount(), assert, http, startTestServer(), loginAs(), openShift(), reqJson() (+1 more)

### Community 73 - "Community 73"
Cohesion: 0.28
Nodes (4): can(), hasPermission(), require(), requirePermission()

### Community 74 - "Community 74"
Cohesion: 0.31
Nodes (6): calculateDiscounts(), totals(), checkout(), clearDraft(), hold(), saveDraft()

### Community 80 - "Community 80"
Cohesion: 0.25
Nodes (4): _chartInstances, destroyAllCharts(), mountCharts(), _pendingChartConfigs

### Community 81 - "Community 81"
Cohesion: 0.36
Nodes (5): applyAllNearDatePromo(), getExpiryInfo(), importReferenceCatalogCsv(), isValidEan13(), toggleNearDatePromo()

### Community 83 - "Community 83"
Cohesion: 0.38
Nodes (6): Bt(), Ft(), Gt(), jt(), vt(), zt()

### Community 87 - "Community 87"
Cohesion: 0.48
Nodes (6): invoiceDownload(), orderDetail(), ordersView(), orderTable(), printInvoice(), receiptHTML()

### Community 91 - "Community 91"
Cohesion: 0.60
Nodes (5): startServer(), createSecondManager(), loginAs(), openShift(), reqRaw()

### Community 92 - "Community 92"
Cohesion: 0.70
Nodes (4): audit(), auditExpiredProducts(), move(), resolveAudit()

### Community 93 - "Community 93"
Cohesion: 0.50
Nodes (3): returnModal(), returnsView(), searchReturn()

### Community 94 - "Community 94"
Cohesion: 0.50
Nodes (3): printWidth, singleQuote, tabWidth

## Knowledge Gaps
- **42 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `createApiRouter()` connect `Community 20` to `Community 33`, `Community 3`, `Community 4`, `Community 5`, `Community 69`, `Community 40`, `Community 9`, `Community 10`, `Community 41`, `Community 11`, `Community 45`, `Community 15`, `Community 17`, `Community 31`?**
  _High betweenness centrality (0.057) - this node is a cross-community bridge._
- **Are the 116 inferred relationships involving `createApiRouter()` (e.g. with `routes/api.js` and `.changePassword()`) actually correct?**
  _`createApiRouter()` has 116 INFERRED edges - model-reasoned connections that need verification._
- **Should `Community 0` be split into smaller, more focused modules?**
  _Cohesion score 0.05299608551641072 - nodes in this community are weakly interconnected._
- **Why does `createRepositories()` connect `Community 15` to `Community 9`, `Community 10`, `Community 11`, `Community 20`, `Community 28`, `Community 29`, `Community 51`, `Community 52`, `Community 53`, `Community 54`, `Community 59`, `Community 60`, `Community 65`, `Community 66`, `Community 69`, `Community 70`, `Community 71`, `Community 72`, `Community 76`, `Community 77`, `Community 78`, `Community 79`, `Community 82`?**
  _High betweenness centrality (0.052) - this node is a cross-community bridge._
- **Should `Community 1` be split into smaller, more focused modules?**
  _Cohesion score 0.05128205128205128 - nodes in this community are weakly interconnected._
- **Why does `tn` connect `Community 8` to `Community 32`, `Community 2`, `Community 39`, `Community 14`, `Community 47`, `Community 18`, `Community 19`, `Community 84`, `Community 85`, `Community 21`, `Community 22`, `Community 24`, `Community 25`, `Community 26`, `Community 27`?**
  _High betweenness centrality (0.027) - this node is a cross-community bridge._
- **Should `Community 2` be split into smaller, more focused modules?**
  _Cohesion score 0.04057971014492753 - nodes in this community are weakly interconnected._