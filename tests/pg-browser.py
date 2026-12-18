"""H-P5. Disposable, internal Compose network only. Never print session data."""
import hashlib
from http.client import HTTPConnection
import json
import os
import time
import re
import secrets
from urllib.parse import urlsplit

import psycopg
from playwright.sync_api import sync_playwright, expect

BASE = "http://127.0.0.1:3000"
assert re.fullmatch(r"rf-pg-test-[a-z0-9-]+", os.environ["PG_PROOF_PROJECT"])


def row(sql, *args):
    result = db.execute(sql, args).fetchall()
    assert len(result) == 1, (sql, len(result))
    return result[0]


def fixture(width):
    password = secrets.token_hex(16)
    salt = secrets.token_hex(16)
    derived = hashlib.scrypt(password.encode(), salt=salt.encode(), n=16384, r=8, p=1)
    digest = f"scrypt${salt}${derived.hex()}"
    with db.transaction():
        for prefix, role, branch in [
            ("cash", "CASHIER", "CN01"), ("lead", "MANAGER", "CN01"),
            ("dest", "MANAGER", "CN02"), ("check", "MANAGER", "CN01"),
        ]:
            actor = prefix + str(width)
            db.execute("""INSERT INTO users
                (id,username,full_name,role_code,branch_id,is_hq,password_hash,created_at,updated_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s,now(),now())""",
                       (actor, actor, actor, role, branch, False, digest))
        po = "PO-UI-" + str(width)
        db.execute("""INSERT INTO purchases(id,supplier_id,created_by,status,total_amount,created_at)
                    VALUES (%s,'NCC001',%s,'DaThongNhat',27000,now())""", (po,"lead"+str(width)))
        db.execute("""INSERT INTO purchase_items(purchase_id,product_id,qty,unit_cost,expiry_date)
                     VALUES (%s,'SP001',1,27000,'2099-11-30')""", (po,))
    return password, po


def submit(page, form):
    page.locator(f"#{form}-form button[type=submit]").click()


def action(page, name, attr=""):
    page.locator(f'[data-action="{name}"]{attr}').first.click()


def post(page, path, click, status=200):
    with page.expect_response(lambda r: r.request.method == "POST" and
                              r.url == BASE + "/api/" + path) as pending:
        click()
    response = pending.value
    print("POST", path, response.status)
    assert response.status == status, (path, response.status)
    return response.json()


def wait_until(page, condition):
    deadline = time.monotonic() + 15
    while not page.evaluate(condition):
        assert time.monotonic() < deadline, condition
        page.wait_for_timeout(50)


A11Y_AUDIT_JS = """() => {
  const parseRgba = (s) => {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(s || '');
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : [0, 0, 0, 0];
  };
  const blend = (fg, bg) => {
    const a = fg[3];
    return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
  };
  const effBg = (el) => {
    const layers = [];
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const bg = parseRgba(getComputedStyle(cur).backgroundColor);
      if (bg[3] > 0) layers.push(bg);
    }
    let out = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) out = blend(layers[i], out);
    return out;
  };
  const lum = ([r, g, b]) => {
    const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrast = (a, b) => {
    const la = lum(a), lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const visible = (el) => {
    if (!el || el.closest('[hidden], .sr-only')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const missingNames = [];
  for (const el of document.querySelectorAll('#root button, #root a[href], #root input:not([type="hidden"]), #root select, #root textarea, dialog[open] button, dialog[open] input:not([type="hidden"]), dialog[open] select, dialog[open] textarea')) {
    if (!visible(el) || el.disabled) continue;
    const labelAttr = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || '';
    const labelledBy = el.getAttribute('aria-labelledby') ? (document.getElementById(el.getAttribute('aria-labelledby'))?.innerText || '') : '';
    const parentLabel = el.closest('label')?.innerText || '';
    const text = (el.innerText || '').trim();
    const imgAlt = el.querySelector('img[alt]')?.getAttribute('alt') || '';
    if (![labelAttr, labelledBy, parentLabel, text, imgAlt].some((v) => v.trim().length > 0)) {
      missingNames.push(el.tagName + ':' + (el.dataset.action || el.name || el.id || 'unnamed'));
    }
  }
  const nonTabular = [];
  for (const el of document.querySelectorAll('#root .money, dialog[open] .money')) {
    if (!visible(el)) continue;
    if (!getComputedStyle(el).fontVariantNumeric.includes('tabular-nums')) nonTabular.push(el.textContent.trim());
  }
  const contrastFails = [];
  for (const el of document.querySelectorAll('#root button, #root a, #root th, #root td, #root label, #root h1, #root h2, #root h3, #root p, #root span, #root strong, #root small, dialog[open] button, dialog[open] label, dialog[open] th, dialog[open] td, dialog[open] p, dialog[open] span, dialog[open] strong')) {
    if (!visible(el) || el.disabled || el.closest(':disabled')) continue;
    const hasDirectText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
    if (!hasDirectText) continue;
    const cs = getComputedStyle(el);
    const bg = effBg(el);
    const fg = blend(parseRgba(cs.color), bg);
    const r = contrast(fg, bg);
    const fs = parseFloat(cs.fontSize) || 13;
    const fw = Number(cs.fontWeight) || 400;
    const req = (fs >= 24 || (fs >= 18.66 && fw >= 700)) ? 3.0 : 4.5;
    if (r < req) {
      contrastFails.push({ tag: el.tagName, cls: el.className, text: el.textContent.trim().slice(0, 24), ratio: Number(r.toFixed(2)), req });
    }
  }
  return { missingNames, nonTabular, contrastFails: contrastFails.slice(0, 8) };
}"""


def audit_a11y(page, step):
    res = page.evaluate(A11Y_AUDIT_JS)
    assert not res["missingNames"], (step, "missingNames", res["missingNames"])
    assert not res["nonTabular"], (step, "nonTabular", res["nonTabular"])
    assert not res["contrastFails"], (step, "contrastFails", res["contrastFails"])


def layout(page, step):
    page.wait_for_load_state("networkidle")
    wait_until(page, "!document.querySelector('#content') || !Object.values(apiState.loading).some(Boolean)")
    size = page.evaluate("""() => [innerWidth,document.documentElement.scrollWidth,
                                      document.body.scrollWidth]""")
    print("layout", step, size)
    assert size[0] == page.viewport_size["width"] and max(size) == size[0], step
    audit_a11y(page, step)


def login(browser, name, password, route, width):
    page = browser.new_page(viewport={"width": width, "height": 1000}, base_url=BASE)
    page.set_default_timeout(10000)
    page.on("pageerror", lambda e: errors.append(("page", e.name)))
    page.on("console", lambda m: errors.append(("console", m.type)) if m.type == "error" else None)
    page.on("response", lambda r: errors.append((urlsplit(r.url).path,r.status)) if r.status >= 400 else None)
    page.goto("/#/" + route)
    layout(page, "login")
    page.fill("#login-form [name=username]", name)
    page.fill("#login-form [name=password]", password)
    result = post(page,"auth/login",lambda: submit(page,"login"))
    assert result["user"]["id"] == name
    expect(page.locator("#content")).to_be_visible()
    assert row("SELECT last_login_at IS NOT NULL FROM users WHERE id=%s",name) == (True,)
    layout(page,route)
    return page, result["token"]


def logout(page, token):
    if page.locator("button.mobile-menu").is_visible():
        page.locator("button.mobile-menu").click()
    action(page, "logout")
    post(page, "auth/logout", lambda: action(page,"confirm"))
    expect(page.locator("#login-form")).to_be_visible()
    rejected = page.request.get("/api/auth/me",headers={"Authorization":"Bearer " + token})
    assert rejected.status == 401
    layout(page,"logout")
    page.context.close()


def retry_proof(page, cashier):
    # Send the two deliberate faults through a loopback HTTP client. Chromium
    # logs HTTP 4xx/5xx as console errors for native fetch. Replay the actual
    # response through the application's fetch boundary, with no log filtering.
    attempts = []
    faults = []

    def exchange(opts):
        key = opts["headers"]["Idempotency-Key"]
        attempts.append(key)
        body = json.loads(opts["body"])
        with db.transaction():
            if len(attempts) == 1:
                row("SELECT id FROM cashier_shifts WHERE cashier_id=%s AND status='DangMo' FOR UPDATE", cashier)
            else:
                body["idempotencyKey"] = key + "-mismatch"
            conn = HTTPConnection("127.0.0.1", 3000, timeout=10)
            try:
                conn.request("POST","/api/pos/checkout",json.dumps(body).encode(),opts["headers"])
                res = conn.getresponse()
                data = res.read().decode()
                code = json.loads(data)["error"]["code"]
                faults.append((res.status,code))
                print("checkout fault",res.status,code)
                return [res.status,data]
            finally:
                conn.close()

    page.expose_function("probeCheckout", exchange)
    page.evaluate("""() => {
        const original = window.fetch;
        let left = 2;
        window.fetch = async (url,opts) => {
            if(url !== '/api/pos/checkout') return original(url,opts);
            if (--left === 0) window.fetch = original;
            const [status, body] = await window.probeCheckout(opts);
            return new Response(body, {status, headers: {'Content-Type':'application/json'}});
        };
    }""")
    for message in ["Hệ thống đang bận. Giỏ hàng đã được giữ lại", "Thông tin giao dịch chưa đồng nhất"]:
        submit(page,"checkout")
        expect(page.locator("#checkout-form #form-error")).to_contain_text(message,timeout=12000)
        assert page.evaluate("!posIsOffline() && posCart.items.length === 1")
        assert row("SELECT count(*) FROM orders WHERE cashier_id=%s",cashier) == (0,)
        layout(page,message)
    assert len(attempts) == 2 and attempts[0] == attempts[1]
    assert faults == [(503,"DB_BUSY_RETRYABLE"),(409,"IDEMPOTENCY_KEY_MISMATCH")]
    return attempts[0]


def stock():
    return row("""SELECT (SELECT stock_qty FROM products WHERE id='SP001'),
                    coalesce((SELECT stock_qty FROM branch_inventory WHERE branch_id='CN02' AND product_id='SP001'),0)""")


def verify_grn(gid, po, approver):
    # A PO may have several receipts. Only its receipt line identifies the lot.
    with db.transaction():
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        db.execute("""SELECT set_config('app.scope_mode','branch',true),
                      set_config('app.current_branch_id','CN01',true)""")
        lot, = row("""SELECT batch_code FROM purchase_receipt_items
                      WHERE receipt_id=%s AND product_id='SP001' AND received_qty=1""", gid)
        assert re.fullmatch(r"LO-\d{8}-" + re.escape(gid) + "-SP001", lot), lot
        ledger = row("""SELECT r.status,r.approved_by,r.total_received_amount,
                    p.total_amount,p.balance_amount,b.batch_code,b.initial_qty,b.qty_remaining
                FROM purchase_receipts r
                JOIN supplier_payables p ON p.receipt_id=r.id AND p.branch_id=r.branch_id
                    AND p.purchase_id=r.purchase_id AND p.supplier_id=r.supplier_id
                JOIN product_batches b ON b.purchase_id=r.purchase_id AND b.branch_id=r.branch_id
                    AND b.product_id='SP001' AND b.batch_code=%s
                WHERE r.id=%s AND r.purchase_id=%s AND r.branch_id='CN01'""", lot, gid, po)
        assert ledger == ("DaDuyet", approver, 27000, 27000, 27000, lot, 1, 1), ledger
        print("GRN ledger", gid, po, ledger)


def offline_retry_proof(browser, *, lose_response=False):
    # Separate context: this proof expects native Chromium 503 responses.
    suffix = 1366 if lose_response else 1280
    password, _ = fixture(suffix)
    cashier = f"cash{suffix}"
    page = browser.new_page(base_url=BASE)
    page.set_default_timeout(15000)
    session = page.request.post("/api/auth/login", data={"username": cashier, "password": password})
    assert session.status == 200
    token = session.json()["token"]
    headers = {"Authorization": "Bearer " + token, "X-Register-Id": "POS-01"}
    opened = page.request.post("/api/shifts/open", data={"openingCash": 0}, headers=headers)
    assert opened.status == 201
    shift = opened.json()["item"]["id"]
    initial, other = stock()
    page.goto("/#/pos")
    page.evaluate("token => setAuthToken(token)", token)
    page.reload()
    wait_until(page, "apiState.currentShift && apiState.productsLoaded && !apiState.loading.pos")
    keys = [f"proof-{suffix}-{k}" for k in "ABC"]
    page.evaluate("""async keys => {
        for (const [i, key] of keys.entries()) {
            const qty = i + 1;
            await offlinePosStore.enqueue({userId: store.user.id, scope: activeBranchContext, key,
                body: {items: [{productId: 'SP001', qty}], cashReceived: 150000,
                    offlineQuote: {shiftId: apiState.currentShift.id, totalAmount: 38880 * qty,
                        lines: [{productId: 'SP001', unitPrice: 36000, conversionFactor: 1,
                                 taxRate: 8, taxCategory: 'TAXABLE'}]}}});
        }
    }""", keys)
    read = "() => offlinePosStore.list(store.user.id, activeBranchContext)"
    original = page.evaluate(read)
    assert [r["key"] for r in original] == keys
    attempts = []
    url = BASE + "/api/pos/checkout"
    page.on("request", lambda req: attempts.append((req.headers["idempotency-key"], req.post_data_json))
            if req.url == url else None)

    def verify(count, unacknowledged=None):
        rows = page.evaluate(read)
        states = [(r["result"] or {}).get("status") for r in rows]
        assert states == ["SYNCED"] * count + [None] * (3-count), states
        assert [dict(r, result=None) for r in rows] == original
        ids = [r["result"]["orderId"] for r in rows[:count]]
        if unacknowledged:
            ids.append(unacknowledged)
        assert stock() == (initial - sum(range(1, len(ids)+1)), other)
        assert row("SELECT count(*) FROM orders WHERE cashier_id=%s", cashier) == (len(ids),)
        for i, (r, order_id) in enumerate(zip(rows, ids), 1):
            amount = 38880 * i
            assert row("""SELECT o.idempotency_key,o.offline_receipt_id,o.shift_id,o.branch_id,o.register_id,
                        o.total_amount,p.method,p.amount,p.received_amount-p.change_amount,
                        (SELECT sum(delta) FROM stock_movements WHERE doc_id=o.id AND doc_type='BAN_HANG'
                         AND product_id='SP001' AND branch_id='CN01')
                        FROM orders o JOIN order_payments p ON p.order_id=o.id WHERE o.id=%s AND o.cashier_id=%s""",
                       order_id, cashier) == (r["key"], r["body"]["offlineReceiptId"], shift,
                       "CN01", "POS-01", amount, "CASH", amount, amount, -i)

    if lose_response:
        # Let the real checkout commit, then hide just its response from the client.
        page.evaluate("""key => {
            const original = window.fetch;
            window.fetch = async (url, opts) => {
                const res = await original(url, opts);
                if (url === '/api/pos/checkout' && opts.headers['Idempotency-Key'] === key) {
                    window.fetch = original;
                    if (res.status === 201) {
                        await res.arrayBuffer();
                        throw new TypeError('fixture: response lost');
                    }
                }
                return res;
            };
        }""", keys[1])
        with page.expect_response(lambda r: r.url == url and r.request.headers["idempotency-key"] == keys[1]) as lost:
            assert page.evaluate("() => syncOfflineOrders().catch(e => e.offline)") is True
        assert lost.value.status == 201
        committed, = row("SELECT id FROM orders WHERE idempotency_key=%s", keys[1])
        verify(1, committed)
        with page.expect_response(lambda r: r.url == url and r.status == 200) as replay:
            page.reload()
        result = replay.value.json()
        assert result["idempotentReplay"] and result["item"]["id"] == committed
        wait_until(page, "!offlineSyncPromise")
        sequence = (0, 1, 1, 2)
    else:
        with db.transaction():
            row("SELECT pg_advisory_xact_lock(hashtextextended('idem:checkout:' || %s,0))", keys[1])
            with page.expect_response(lambda r: r.url == url and r.status == 503) as busy:
                failure = page.evaluate("""() => syncOfflineOrders().catch(e => [e.status,e.code,e.retryable])""")
            assert busy.value.headers["retry-after"] == "1"
            verify(1)
            assert failure == [503, "DB_BUSY_RETRYABLE", True]
            # Keep the lock until the automatic replay triggered by reload also settles.
            with page.expect_response(lambda r: r.url == url and r.status == 503) as retried:
                page.reload()
            assert retried.value.json()["error"]["code"] == "DB_BUSY_RETRYABLE"
            wait_until(page, "!offlineSyncPromise")
            verify(1)
        # The lock is gone. No manual sync or further reload should be necessary.
        wait_until(page, "offlineOrders.length === 3 && offlineOrders.every(r => r.result?.status === 'SYNCED') && !offlineSyncPromise")
        sequence = (0, 1, 1, 1, 2)
    verify(3)
    assert page.evaluate("() => syncOfflineOrders()") == {"synced": 0, "conflict": None}
    verify(3)
    assert attempts == [(keys[i], original[i]["body"]) for i in sequence]
    closed = page.request.post(f"/api/shifts/{shift}/close", data={"actualCash": 233280}, headers=headers)
    assert closed.status == 200
    assert row("SELECT cash_sales,order_count,variance FROM cashier_shifts WHERE id=%s", shift) == (233280,3,0)
    page.context.close()
    print("Offline POS", "lost 201" if lose_response else "503 x2", "reload, 3 receipts, 6 units, cash 233280, variance 0")


def journey(browser,width):
    password,po = fixture(width)
    suffix = str(width)
    cashier = "cash" + suffix
    cash,token = login(browser,cashier,password,"pos",width)
    cashier_auth = {"Authorization": "Bearer " + token}
    assert cash.request.get("/api/payables", headers=cashier_auth).status == 403
    assert cash.request.get("/api/orders", headers={**cashier_auth, "X-Branch-Id": "CN02"}).status == 403
    wait_until(cash, "apiState.currentShiftLoaded && apiState.productsLoaded && !apiState.loading.pos")
    action(cash,"shift-open")
    cash.fill('[name=openingCash]',"100000")
    post(cash,"shifts/open",lambda: submit(cash,"shift-open"),201)
    shift, = row("SELECT id FROM cashier_shifts WHERE cashier_id=%s AND status='DangMo'",cashier)
    initial,destination = stock()
    lot,qty = row("""SELECT id,qty_remaining FROM product_batches WHERE branch_id='CN01' AND product_id='SP001'
        AND qty_remaining>0 AND status IN ('ConHan','CanDate') AND (expiry_date IS NULL OR expiry_date>(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
        ORDER BY expiry_date ASC NULLS LAST,created_at,id LIMIT 1""")
    layout(cash,"shift")
    cash.locator("#filter-pos").focus()
    assert cash.evaluate("getComputedStyle(document.activeElement).outlineStyle !== 'none'")
    cash.fill("#filter-pos", "SP001")
    cash.locator("#filter-pos").press("Enter")
    wait_until(cash, "posCart.items.length === 1 && document.activeElement?.id === 'filter-pos'")
    assert cash.locator('[data-action="hold"] .kbd-hint').is_visible()
    assert cash.locator('[data-action="checkout"] .kbd-hint').is_visible()
    assert cash.locator('[data-action="cart-qty"][data-delta="1"]').get_attribute("aria-label")
    action(cash,"checkout")
    cash.fill("#cash-input","1000000")
    key=retry_proof(cash,cashier)
    with cash.expect_request("**/api/pos/checkout") as sale:
        order = post(cash,"pos/checkout",lambda:submit(cash,"checkout"),201)["item"]["id"]
    assert sale.value.headers["idempotency-key"] == key
    assert row("""SELECT o.id,o.shift_id,b.batch_id,b.qty,p.qty_remaining FROM orders o
                  JOIN order_item_batches b ON b.order_id=o.id JOIN product_batches p ON p.id=b.batch_id
                  WHERE o.cashier_id=%s""",cashier) == (order,shift,lot,1,qty-1)
    assert stock() == (initial-1,destination)
    print("FEFO",lot,"qty",qty,"->",qty-1)
    today, = row("SELECT (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date")
    query = f"/api/orders?fromDate={today}&toDate={today}"
    visible = cash.request.get(query, headers=cashier_auth).json()
    assert [item["id"] for item in visible["items"]] == [order]
    empty = cash.request.get(query + "&search=%25_", headers=cashier_auth).json()
    assert empty["items"] == [] and empty["summary"] == visible["summary"]
    assert visible["summary"]["total"] == 1
    expect(cash.locator("#modal [data-action=return-new]")).to_be_visible()
    layout(cash,"receipt")
    action(cash,"return-new")
    cash.fill("[data-return-id]","1")
    cash.fill("[name=reason]","Trả nguyên kiện")
    rid=post(cash,"returns",lambda:submit(cash,"return"),201)["item"]["id"]
    assert row("SELECT status,created_by FROM returns WHERE id=%s",rid) == ("ChoDuyet",cashier)
    assert stock()==(initial-1,destination)
    lead,lead_token=login(browser,"lead"+suffix,password,"returns",width)
    action(lead,"return-detail",f'[data-id="{rid}"]')
    action(lead,"return-approve")
    post(lead,f"returns/{rid}/approve",lambda:action(lead,"confirm"))
    assert row("""SELECT status,refund_shift_id,approved_by FROM returns WHERE id=%s""",rid)==("DaXacNhan",shift,"lead"+suffix)
    assert row("SELECT qty_remaining FROM product_batches WHERE id=%s",lot)==(qty,)
    assert stock()==(initial,destination)
    layout(lead,"return")
    print("return",rid,"restored",lot)

    def navigate(page, name):
        page.goto("/#/" + name)
        wait_until(page,"page === '" + name + "'")
        layout(page,name)

    def transfers(page):
        action(page,"inventory-tab","[data-tab=transfers]")
        expect(page.locator("[data-action=stock-transfer-new]")).to_be_visible()
        layout(page,"transfers")

    expect(lead.locator("#modal [data-action=close-modal]").first).to_be_visible()
    action(lead,"close-modal")
    navigate(lead,"inventory")
    transfers(lead)
    action(lead,"stock-transfer-new")
    lead.select_option("[name=destinationBranchId]", "CN02")
    lead.select_option("#stock-transfer-create-form [name=productId]","SP001")
    lead.fill("#stock-transfer-create-form [name=quantity]","1")
    tid = post(lead,"stock-transfers",lambda:submit(lead,"stock-transfer-create"),201)["item"]["id"]
    assert row("SELECT status,source_branch_id,destination_branch_id FROM stock_transfers WHERE id=%s",tid)==("Draft","CN01","CN02")
    action(lead,"stock-transfer-detail",f'[data-id="{tid}"]')
    action(lead,"stock-transfer-dispatch")
    post(lead,f"stock-transfers/{tid}/dispatch",lambda:action(lead,"confirm"))
    assert row("SELECT status,dispatched_by FROM stock_transfers WHERE id=%s",tid)==("InTransit","lead"+suffix)
    assert stock()==(initial-1,destination)
    dest,dest_token = login(browser,"dest"+suffix,password,"inventory",width)
    assert dest.request.get("/api/orders/" + order, headers={"Authorization": "Bearer " + dest_token}).status == 404
    print("RBAC cashier AP 403, branch switch 403, foreign order 404")
    transfers(dest)
    action(dest,"stock-transfer-detail",f'[data-id="{tid}"]')
    post(dest,f"stock-transfers/{tid}/receive",lambda:submit(dest,"stock-transfer-receive"))
    assert row("""SELECT t.status,t.received_by,i.quantity,i.received_quantity FROM stock_transfers t
               JOIN stock_transfer_items i ON t.id=i.transfer_id WHERE t.id=%s""",tid)==("Received","dest"+suffix,1,1)
    assert stock()==(initial-1,destination+1)
    assert row("SELECT branch_id,is_hq FROM users WHERE id=%s","dest"+suffix)==("CN02",False)
    print("transfer",tid,"CN01 -1 CN02 +1 non-HQ")
    layout(dest,"receive")
    expect(dest.locator("#stock-transfer-receive-form")).to_contain_text("Đã nhận")
    action(dest,"close-modal")
    expect(dest.locator("#modal")).not_to_be_visible()
    expect(lead.locator("#modal [data-action=close-modal]").first).to_be_visible()
    action(lead,"close-modal")
    navigate(lead,"purchases")
    action(lead,"grn-new",f'[data-purchase-id="{po}"]')
    lead.fill("[data-grn-qty=SP001]","1")
    layout(lead,"create GRN")
    gid=post(lead,"grns",lambda:submit(lead,"grn-api"),201)["item"]["id"]
    assert row("SELECT status,received_by FROM purchase_receipts WHERE id=%s",gid)==("ChoDuyet","lead"+suffix)
    assert stock()==(initial-1,destination+1)
    check,check_token = login(browser,"check"+suffix,password,"purchases",width)
    action(check,"purchases-tab","[data-tab=grns]")
    action(check,"grn-confirm",f'[data-id="{gid}"]')
    post(check,f"grns/{gid}/confirm",lambda:action(check,"confirm"))
    verify_grn(gid, po, "check"+suffix)
    assert stock()==(initial,destination+1)
    print("GRN",gid,"CN01 +1 AP 27000")
    layout(check,"confirmed GRN")
    action(check, "purchases-tab", '[data-tab="b2b-console"]')
    layout(check, "b2b-console-overview")
    action(check, "b2b-subtab", '[data-subtab="lifecycle"]')
    layout(check, "b2b-console-lifecycle")
    action(check, "b2b-subtab", '[data-subtab="queue"]')
    layout(check, "b2b-console-queue")
    action(check, "purchases-tab", '[data-tab="payables"]')
    layout(check, "payables-tab")
    action(check, "payable-detail")
    expect(check.locator("#modal")).to_contain_text("Lịch sử thanh toán")
    layout(check, "payable-detail-modal")
    action(check, "close-modal")
    navigate(check, "orders")
    expect(check.locator(".table-foot [aria-label='Trang trước']")).to_be_visible()
    expect(check.locator(".table-foot [aria-label='Trang sau']")).to_be_visible()
    action(cash,"close-modal")
    action(cash,"shift-close")
    cash.fill("#shift-actual-cash","100000")
    layout(cash,"close shift")
    post(cash,f"shifts/{shift}/close",lambda:submit(cash,"shift-close"))
    assert row("""SELECT status,actual_cash,variance,order_count,cash_sales=cash_refunds
                 FROM cashier_shifts WHERE id=%s""",shift)==("DaDong",100000,0,1,True)
    for page,session in [(check,check_token),(lead,lead_token),(dest,dest_token),(cash,token)]:
        logout(page,session)
    assert row("SELECT count(DISTINCT user_id) FROM revoked_tokens WHERE user_id=ANY(%s)",
               [role+suffix for role in ("cash","lead","dest","check")])==(4,)
    print("shift closed variance=0, 4 revocations, 4 post-logout HTTP 401")

def wave3_pg_proof(browser):
    password = secrets.token_hex(16)
    salt = secrets.token_hex(16)
    derived = hashlib.scrypt(password.encode(), salt=salt.encode(), n=16384, r=8, p=1)
    digest = f"scrypt${salt}${derived.hex()}"
    with db.transaction():
        for uid, role, hq in [("adm_w3", "ADMIN", True), ("hqm_w3", "MANAGER", True)]:
            db.execute("""INSERT INTO users
                (id,username,full_name,role_code,branch_id,is_hq,password_hash,created_at,updated_at)
                VALUES (%s,%s,%s,%s,'CN01',%s,%s,now(),now())""", (uid, uid, uid, role, hq, digest))
        db.execute("UPDATE products SET stock_qty = 1 WHERE id = 'SP002'")
        db.execute("""INSERT INTO b2b_outbox_events
            (event_id,branch_id,partner_id,idempotency_key,correlation_id,event_type,raw_body,status,attempts,next_attempt_at,lease_until,lease_owner,lease_expires_at,last_error,created_at)
            VALUES
              ('evt-pg-prog','CN01','S5','ik-pg-1','CORR-PG-1','PO_SENT','{}','IN_PROGRESS',1,now(),now() + interval '10 minutes','w3-lease',now() + interval '10 minutes',NULL,now()),
              ('evt-pg-dlq','CN01','S5','ik-pg-2','CORR-PG-2','PO_SENT','{}','DEAD_LETTER',5,now(),to_timestamp(0),NULL,NULL,'HTTP 502 PG',now())""")
    adm, adm_token = login(browser, "adm_w3", password, "audit-logs", 1440)
    expect(adm.locator('[data-action="audit-export-csv"]')).to_be_visible()
    expect(adm.locator('[data-action="audit-export-json"]')).to_be_visible()
    adm_auth = {"Authorization": "Bearer " + adm_token}
    assert adm.request.get("/api/audit-logs/export?format=csv", headers=adm_auth).status == 200
    assert adm.request.get("/api/audit-logs/export?format=json", headers=adm_auth).status == 200
    logout(adm, adm_token)
    hqm, hqm_token = login(browser, "hqm_w3", password, "purchases", 1440)
    action(hqm, "restock-draft-po-modal")
    expect(hqm.locator("#restock-po-form")).to_be_visible()
    layout(hqm, "restock-po-modal")
    draft_po = post(hqm, "purchases/from-restock", lambda: submit(hqm, "restock-po"), 201)["item"]["id"]
    assert row("SELECT status FROM purchases WHERE id=%s", draft_po) == ("Draft",)
    action(hqm, "close-modal")
    action(hqm, "purchases-tab", '[data-tab="b2b-console"]')
    layout(hqm, "hqm-b2b-console")
    action(hqm, "b2b-subtab", '[data-subtab="queue"]')
    expect(hqm.locator("#content")).to_contain_text("Đang gửi")
    expect(hqm.locator("#content")).to_contain_text("Cần xử lý")
    action(hqm, "b2b-replay-modal", '[data-id="evt-pg-dlq"]')
    expect(hqm.locator("#b2b-replay-form")).to_be_visible()
    post(hqm, "b2b/outbox/evt-pg-dlq/replay", lambda: submit(hqm, "b2b-replay"), 200)
    assert row("SELECT replayed_by FROM b2b_outbox_events WHERE event_id='evt-pg-dlq'") == ("hqm_w3",)
    logout(hqm, hqm_token)
    print("Wave 3 PG proof: audit export, restock->Draft PO, B2B HQ status + IN_PROGRESS + audited DLQ replay PASS")

with psycopg.connect(host="postgres",dbname="retailflow_erp",user="retailflow_erp_app",
                     password=os.environ.pop("ERP_PASSWORD"),autocommit=True,connect_timeout=5) as db:
    assert row("""SELECT NOT rolsuper AND NOT rolbypassrls AND
        NOT has_database_privilege(current_database(),'CREATE'),
        EXISTS(SELECT 1 FROM pg_opclass WHERE opcname='gin_trgm_ops' AND pg_opclass_is_visible(oid))
        FROM pg_roles WHERE rolname=current_user""") == (True,True)
    print("pg_trgm visible, CREATE=false, superuser=false, bypassrls=false")
    db.execute("SET app.scope_mode='global'")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--disable-dev-shm-usage"])
        try:
            errors = []
            try:
                wave3_pg_proof(browser)
            finally:
                print("browser diagnostics admin_wave3", errors[:6])
            assert not errors
            for width in [1440, 1024, 768]:
                errors = []
                try:
                    journey(browser,width)
                finally:
                    print("browser diagnostics",width,errors[:6])
                assert not errors
                print("H-P5",width,"console=0 page_errors=0 overflow=0")
            offline_retry_proof(browser)
            offline_retry_proof(browser, lose_response=True)
        finally:
            browser.close()
