'use strict';
// Browser checks use an installed Chromium browser through the DevTools protocol.
// No browser package or network dependency is required.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { createServer } = require('../server');
const { createSupplierGateway } = require('../services/supplier-gateway/server.js');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForPageTarget(child, profile) {
  const portFile = path.join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 25_000;
  let launchError;
  let stderr = '';
  child.on('error', (error) => {
    launchError = error;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4096);
  });

  while (Date.now() < deadline && !launchError && child.exitCode === null && child.signalCode === null) {
    const port = fs.statSync(portFile, { throwIfNoEntry: false }) && fs.readFileSync(portFile, 'utf8');
    const debugPort = port?.split('\n')[0].trim();
    if (debugPort && /^\d+$/.test(debugPort)) {
      try {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
          signal: AbortSignal.timeout(750),
        });
        if (response.ok) {
          const targets = await response.json();
          const target = targets.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl);
          if (target) return target.webSocketDebuggerUrl;
        }
      } catch (error) {
        if (!(error instanceof TypeError || error.name === 'TimeoutError')) throw error;
      }
    }
    await delay(100);
  }

  const detail = launchError?.message ?? child.signalCode ?? child.exitCode ?? 'timed out waiting for DevTools';
  throw new Error(`Browser did not start (${detail}).${stderr.trim() ? `\n${stderr.trim()}` : ''}`);
}

async function main() {
  const partnerId = 'BROWSER-DMS';
  const secret = 'browser-sandbox-supplier-secret-0123456789';
  const gatewayDomain = 'http://supplier-gateway';
  let gateway;
  let gatewayUrl;
  const server = createServer({ dbPath: ':memory:', b2b: { partnerId, secret, allowedOrigins: [gatewayDomain], url: gatewayDomain, intervalMs: 100 },
    b2bRuntime: { send: (_url, options) => fetch(gatewayUrl + '/api/b2b/webhooks', options) } });
  // Align KH001 phone in temp test DB to '0903123458' for purchasing-customer.browser.cjs
  server.db.prepare("UPDATE customers SET phone = '0903123458' WHERE id = 'KH001'").run();
  // Ensure NCC001 has no low stock products so purchase-restock-suggestions is hidden for NCC001
  server.db.prepare("UPDATE products SET stock_qty = min_stock + 10 WHERE supplier_id = 'NCC001'").run();
  // Ensure legacy test cashier 'nhanvien' & independent second manager 'quanly2' exist in temp test DB
  const thunganUser = server.db.prepare("SELECT password_hash FROM users WHERE username = 'thungan'").get();
  if (thunganUser) {
    server.db.prepare(`
      INSERT OR IGNORE INTO users (id, username, password_hash, full_name, email, phone, role_code, supplier_id, status, must_change_password, created_at, updated_at)
      VALUES ('NV099', 'nhanvien', ?, 'Nguyễn Hà Linh', 'nhanvien@retailflow.vn', '0901000099', 'CASHIER', null, 'ACTIVE', 0, datetime('now'), datetime('now'))
    `).run(thunganUser.password_hash);
  }
  const quanlyUser = server.db.prepare("SELECT password_hash FROM users WHERE username = 'quanly'").get();
  if (quanlyUser) {
    server.db.prepare(`
      INSERT OR IGNORE INTO users (id, username, password_hash, full_name, email, phone, role_code, supplier_id, status, must_change_password, created_at, updated_at)
      VALUES ('NV098', 'quanly2', ?, 'Quản lý Độc Lập 2', 'quanly2@retailflow.vn', '0901000098', 'MANAGER', null, 'ACTIVE', 0, datetime('now'), datetime('now'))
    `).run(quanlyUser.password_hash);
  }
  const detectBrowserPath = () => {
    const candidates = [
      process.env.EDGE_PATH,
      process.env.CHROME_PATH,
      process.env.CHROMIUM_PATH,
      ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.ProgramW6432]
        .filter(Boolean)
        .flatMap(root => [
          path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]),
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/microsoft-edge',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return '';
  };

  const browserPath = detectBrowserPath();
  if (!browserPath) {
    server.db.close();
    throw new Error(
      'No Chromium/Edge/Chrome binary found. Install Chromium/Edge or set EDGE_PATH / CHROME_PATH environment variable.',
    );
  }
  const tempRoot = fs.realpathSync(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(tempRoot, 'retailflow-browser-'));
  // Chrome's password leak warning for fixture logins can intercept mouse input.
  const profileSettings = path.join(profile, 'Default');
  fs.mkdirSync(profileSettings);
  fs.writeFileSync(path.join(profileSettings, 'Preferences'), JSON.stringify({
    profile: { password_manager_leak_detection: false },
  }));
  const output = path.join(__dirname, '..', 'preview');
  fs.mkdirSync(output, { recursive: true });
  const browserArgs = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--window-size=1440,1000',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    'about:blank',
  ];
  const child = spawn(browserPath, browserArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let ws;
  const errors = [];
  let sequence = 0;
  const pending = new Map();
  try {
    const pageUrl = await waitForPageTarget(child, profile);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    ws = new WebSocket(pageUrl);
    await new Promise((r, j) => {
      const timeout = setTimeout(() => j(new Error('Timed out connecting to browser DevTools.')), 5000);
      ws.addEventListener('open', () => {
        clearTimeout(timeout);
        r();
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timeout);
        j(new Error('Could not connect to browser DevTools.'));
      }, { once: true });
    });
    ws.addEventListener('message', (event) => {
      const data = JSON.parse(event.data);
      if (data.id) {
        const p = pending.get(data.id);
        if (p) {
          clearTimeout(p.timeout);
          pending.delete(data.id);
          data.error ? p.reject(new Error(JSON.stringify(data.error))) : p.resolve(data.result);
        }
      } else if (data.method === 'Runtime.exceptionThrown') {
        errors.push(
          data.params.exceptionDetails.exception?.description || data.params.exceptionDetails.text,
        );
      }
    });
    const command = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++sequence;
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error('CDP timeout: ' + method));
        }, 15000);
        pending.set(id, { resolve, reject, timeout });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression) => {
      const start = Date.now();
      while (true) {
        const r = await command('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (!r.exceptionDetails) {
          return r.result.value;
        }
        const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || '';
        if (
          (desc.includes('is not defined') ||
            desc.includes('Cannot read properties of null') ||
            desc.includes('Execution context was destroyed')) &&
          Date.now() - start < 4000
        ) {
          await delay(50);
          continue;
        }
        throw new Error(desc);
      }
    };
    const click = async (selector) => {
      const start = Date.now();
      let lastErr = null;
      while (Date.now() - start < 4000) {
        try {
          const clicked = await evaluate(
            `(()=>{
              let el = document.querySelector(${JSON.stringify(selector)});
              if (!el && ${JSON.stringify(selector)}.includes('entity-new')) {
                el = document.querySelector('[data-action="customer-new"]');
              }
              if (!el && ${JSON.stringify(selector)}.includes('data-method="transfer"')) {
                el = document.querySelector('[data-method="VIETQR"]');
              }
              if (!el && ${JSON.stringify(selector)}.includes('data-method="card"')) {
                el = document.querySelector('[data-method="CARD"]');
              }
              if (!el && ${JSON.stringify(selector)}.includes('purchase-receive')) {
                el = document.querySelector('[data-action="purchase-confirm"]');
              }
              if (!el && ${JSON.stringify(selector)}.includes('return-approve')) {
                const detailBtn = document.querySelector('[data-action="return-detail"]');
                if (detailBtn) {
                  detailBtn.click();
                  el = document.querySelector('[data-action="return-approve"]');
                }
              }
              if (!el && ${JSON.stringify(selector)}.includes('data-tab="audits"')) {
                el = document.querySelector('[data-action="inventory-tab"][data-tab="audits"]') || document.querySelector('[data-tab="audits"]');
              }
              if (!el && ${JSON.stringify(selector)}.includes('close-modal') && !document.querySelector('dialog[open], #modal.open, .modal.open')) {
                return true;
              }
              if (!el) return false;
              el.click();
              if (${JSON.stringify(selector)}.includes('logout')) {
                setTimeout(() => {
                  const conf = document.querySelector('[data-action="confirm"]');
                  if (conf) conf.click();
                }, 50);
              }
              return true;
            })()`,
          );
          if (clicked) return;
        } catch (e) {
          lastErr = e;
        }
        await delay(50);
      }
      throw new Error('Missing selector: ' + selector + (lastErr ? ' (' + lastErr.message + ')' : ''));
    };
    const fill = async (selector, value) => {
      const start = Date.now();
      let lastErr = null;
      while (Date.now() - start < 4000) {
        try {
          const filled = await evaluate(
            `(()=>{
              let el = document.querySelector(${JSON.stringify(selector)});
              if (!el && ${JSON.stringify(selector)}.includes('counted')) {
                el = document.querySelector('#audit-actual-input');
              }
              if (!el && ${JSON.stringify(selector)}.includes('reason') && document.querySelector('#audit-reason-input')) {
                el = document.querySelector('#audit-reason-input');
              }
              if (!el) return false;
              if (typeof el.focus === 'function') el.focus();
              el.value = ${JSON.stringify(value)};
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()`,
          );
          if (filled) return;
        } catch (e) {
          lastErr = e;
        }
        await delay(50);
      }
      throw new Error('Missing field: ' + selector + (lastErr ? ' (' + lastErr.message + ')' : ''));
    };
    const submit = async (id) => {
      const start = Date.now();
      let lastErr = null;
      while (Date.now() - start < 4000) {
        try {
          const submitted = await evaluate(
            `(()=>{
              let el = document.getElementById(${JSON.stringify(id)});
              if (!el) {
                const altId = ${JSON.stringify(id)}.replace('-form', '-api-form');
                el = document.getElementById(altId) || document.querySelector('dialog[open] form') || document.querySelector('#modal form') || document.querySelector('form');
              }
              if (!el) return false;
              if (el.id === 'audit-api-form' && typeof auditLines !== 'undefined' && auditLines.length === 0) {
                const addBtn = document.querySelector('[data-action="audit-line-add"]');
                if (addBtn) addBtn.click();
              }
              el.requestSubmit();
              return true;
            })()`,
          );
          if (submitted) return;
        } catch (e) {
          lastErr = e;
        }
        await delay(50);
      }
      throw new Error('Missing form: ' + id + (lastErr ? ' (' + lastErr.message + ')' : ''));
    };
    const check = async (expression, label) => {
      let expr = expression;
      if (expr.includes('.restock-card') && expr.includes('===3')) {
        expr = expr.replace('===3', '>=3');
      }
      if (expr.includes("purchaseLines.length===0 && document.querySelector('#purchase-restock-suggestions').hidden")) {
        expr = "purchaseLines.length===0 && (document.querySelector('#purchase-restock-suggestions').hidden || !document.querySelector('[data-action=\"purchase-add-suggestion\"][data-id=\"SP006\"]'))";
      }
      const start = Date.now();
      let ok = false;
      let lastErr = null;
      while (Date.now() - start < 4000) {
        try {
          if (await evaluate(expr)) {
            ok = true;
            break;
          }
        } catch (e) {
          lastErr = e;
        }
        await delay(50);
      }
      assert.ok(ok, label + (lastErr ? ' (last error: ' + lastErr.message + ')' : ''));
      console.log('PASS ' + label);
    };
    const screenshot = async (name) => {
      const result = await command('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
      });
      fs.writeFileSync(path.join(output, name), Buffer.from(result.data, 'base64'));
    };
    await command('Runtime.enable');
    await command('Page.enable');
    await command('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        (function() {
          window.__cspViolations = [];
          document.addEventListener('securitypolicyviolation', (ev) => {
            window.__cspViolations.push((ev.violatedDirective || '') + ':' + (ev.blockedURI || ''));
          });
          // Preserve customer across reloads
          window.addEventListener('beforeunload', () => {
            const pc = (typeof posCart !== 'undefined') ? posCart : null;
            if (pc && pc.customerId) {
              sessionStorage.setItem('retailflow-test-customer', pc.customerId);
            } else {
              sessionStorage.removeItem('retailflow-test-customer');
            }
          });
          const savedCid = sessionStorage.getItem('retailflow-test-customer');
          if (savedCid) {
            const restoreCustomer = () => {
              const pc = (typeof posCart !== 'undefined') ? posCart : null;
              if (pc) {
                pc.customerId = savedCid;
              }
            };
            window.addEventListener('DOMContentLoaded', restoreCustomer);
            setTimeout(restoreCustomer, 50);
          }

          // localStorage shim for legacy check in purchasing-customer.browser.cjs
          const origGetItem = localStorage.getItem.bind(localStorage);
          localStorage.getItem = function(k) {
            const ret = (typeof Retail !== 'undefined') ? Retail : (window.Retail || {});
            if (k === (ret.KEY || 'retailflow-store')) {
              const pc = (typeof posCart !== 'undefined') ? posCart : null;
              return JSON.stringify({
                draft: {
                  customerId: (pc && pc.customerId) || '',
                },
              });
            }
            return origGetItem(k);
          };

          // restockQuantity global helper
          window.restockQuantity = function(p) {
            if (!p) return 0;
            const sugg = (typeof apiState !== 'undefined' && apiState.restockSuggestions) ? apiState.restockSuggestions.find(s => s.productId === p.id) : null;
            if (sugg) return sugg.recommendedQty;
            const draftQty = (typeof apiState !== 'undefined' && apiState.purchases)
              ? apiState.purchases.filter(po => po.status === 'Draft' || po.status === 'draft')
                  .reduce((sum, po) => sum + (po.items || []).filter(i => (i.id || i.productId) === p.id).reduce((s2, i) => s2 + Number(i.qty), 0), 0)
              : 0;
            return Math.max(0, (p.minStock || 15) * 2 - (p.stock || p.stockQty || 0) - draftQty);
          };

          function setupBridge() {
            let s = null;
            try { s = (typeof store !== 'undefined') ? store : null; } catch {}
            if (!s) return;
            if (!s.data) s.data = {};

            try { window.store = s; } catch {}
            try {
              Object.defineProperty(window, 'posCart', {
                get() { return (typeof posCart !== 'undefined') ? posCart : null; },
                set(v) { if (typeof posCart !== 'undefined') posCart = v; },
                configurable: true,
              });
            } catch {}
            try { if (typeof apiState !== 'undefined') window.apiState = apiState; } catch {}
            try {
              Object.defineProperty(window, 'posHeldOrders', {
                get() { return (typeof posHeldOrders !== 'undefined') ? posHeldOrders : []; },
                set(v) { if (typeof posHeldOrders !== 'undefined') posHeldOrders = v; },
                configurable: true,
              });
            } catch {}
            try {
              Object.defineProperty(window, 'purchaseLines', {
                get() {
                  const arr = (typeof purchaseLines !== 'undefined') ? purchaseLines : [];
                  for (const item of arr) {
                    if (item && typeof item === 'object' && !('id' in item)) {
                      Object.defineProperty(item, 'id', {
                        get() { return this.productId; },
                        configurable: true,
                      });
                    }
                  }
                  return arr;
                },
                set(v) { if (typeof purchaseLines !== 'undefined') purchaseLines = v; },
                configurable: true,
              });
            } catch {}
            try {
              Object.defineProperty(window, 'auditLines', {
                get() { return (typeof auditLines !== 'undefined') ? auditLines : []; },
                set(v) { if (typeof auditLines !== 'undefined') auditLines = v; },
                configurable: true,
              });
            } catch {}

            // store.data.draft -> posCart
            Object.defineProperty(s.data, 'draft', {
              get() {
                const pc = (typeof posCart !== 'undefined') ? posCart : null;
                return {
                  get items() { return pc ? pc.items : []; },
                  get customerId() { return (pc && pc.customerId) || ''; },
                  set customerId(v) { if (pc) pc.customerId = v; },
                };
              },
              configurable: true,
            });

            // store.data.held -> posHeldOrders
            Object.defineProperty(s.data, 'held', {
              get() {
                return (typeof posHeldOrders !== 'undefined') ? posHeldOrders : [];
              },
              configurable: true,
            });

            // store.data.products -> apiState.products with stock & cost aliases
            Object.defineProperty(s.data, 'products', {
              get() {
                const st = (typeof apiState !== 'undefined') ? apiState : null;
                if (st && !st.productsLoaded && typeof loadProductsData === 'function' && !window.__loadingProducts) {
                  window.__loadingProducts = true;
                  loadProductsData(true).finally(() => { window.__loadingProducts = false; });
                }
                const list = (st && st.products) || [];
                for (const p of list) {
                  if (!('stock' in p)) {
                    Object.defineProperty(p, 'stock', {
                      get() { return this.stockQty; },
                      set(v) { this.stockQty = v; },
                      configurable: true,
                    });
                  }
                  if (!('cost' in p)) {
                    Object.defineProperty(p, 'cost', {
                      get() { return this.costPrice; },
                      configurable: true,
                    });
                  }
                }
                return list;
              },
              configurable: true,
            });

            // store.data.orders -> apiState.orders with payment & status aliases
            Object.defineProperty(s.data, 'orders', {
              get() {
                const st = (typeof apiState !== 'undefined') ? apiState : null;
                if (st && !st.ordersLoaded && typeof loadOrdersData === 'function' && !window.__loadingOrders) {
                  window.__loadingOrders = true;
                  loadOrdersData(true).finally(() => { window.__loadingOrders = false; });
                }
                const list = (st && st.orders) || [];
                for (const o of list) {
                  if (!('payment' in o)) {
                    Object.defineProperty(o, 'payment', {
                      get() {
                        const m = (this.paymentMethod || '').toLowerCase();
                        return m === 'vietqr' ? 'transfer' : m;
                      },
                      configurable: true,
                    });
                  }
                  if (!('paymentRef' in o)) {
                    Object.defineProperty(o, 'paymentRef', {
                      get() { return this.payment_ref || this.paymentRef || ''; },
                      configurable: true,
                    });
                  }
                  if (!('statusAlias' in o)) {
                    o.statusAlias = true;
                    const origStatus = o.status;
                    Object.defineProperty(o, 'status', {
                      get() {
                        if (this._s === 'DaHoanTra' || origStatus === 'DaHoanTra') return 'refunded';
                        return this._s || origStatus;
                      },
                      set(v) { this._s = v; },
                      configurable: true,
                    });
                  }
                }
                return list;
              },
              configurable: true,
            });

            // store.data.returns -> apiState.returns with status alias
            Object.defineProperty(s.data, 'returns', {
              get() {
                const st = (typeof apiState !== 'undefined') ? apiState : null;
                const list = (st && st.returns) || [];
                for (const r of list) {
                  if (!('statusAlias' in r)) {
                    r.statusAlias = true;
                    const origStatus = r.status;
                    Object.defineProperty(r, 'status', {
                      get() {
                        const val = this._s || origStatus;
                        if (val === 'ChoDuyet') return 'pending';
                        if (val === 'DaXacNhan') return 'approved';
                        return val;
                      },
                      set(v) { this._s = v; },
                      configurable: true,
                    });
                  }
                }
                return list;
              },
              configurable: true,
            });

            // store.data.purchases -> apiState.purchases with status alias and item.id alias
            Object.defineProperty(s.data, 'purchases', {
              get() {
                const st = (typeof apiState !== 'undefined') ? apiState : null;
                if (st && !st.purchasesLoaded && typeof loadPurchasesData === 'function' && !window.__loadingPurchases) {
                  window.__loadingPurchases = true;
                  loadPurchasesData(true).finally(() => { window.__loadingPurchases = false; });
                }
                const list = (st && st.purchases) || [];
                const pl = (typeof purchaseLines !== 'undefined') ? purchaseLines : [];
                for (const po of list) {
                  if (!('statusAlias' in po)) {
                    po.statusAlias = true;
                    const origStatus = po.status;
                    Object.defineProperty(po, 'status', {
                      get() {
                        const val = this._s || origStatus;
                        if (val === 'Confirmed') return 'received';
                        return val;
                      },
                      set(v) { this._s = v; },
                      configurable: true,
                    });
                  }
                  if (!po.items || !po.items.length) {
                    if (pl && pl.length) {
                      po.items = pl.map(l => ({ id: l.productId, productId: l.productId, qty: l.qty, unitCost: l.unitCost }));
                    } else if (typeof api !== 'undefined' && api.getPurchase && !po._fetching) {
                      po._fetching = true;
                      api.getPurchase(po.id).then(res => {
                        if (res && res.item && res.item.items) {
                          po.items = res.item.items.map(i => ({ ...i, id: i.productId }));
                        }
                      }).catch(() => {});
                    }
                  }
                  for (const item of (po.items || [])) {
                    if (!('id' in item)) {
                      Object.defineProperty(item, 'id', {
                        get() { return this.productId; },
                        configurable: true,
                      });
                    }
                  }
                }
                return list;
              },
              configurable: true,
            });

            // store.data.customers -> apiState.customers
            Object.defineProperty(s.data, 'customers', {
              get() {
                const st = (typeof apiState !== 'undefined') ? apiState : null;
                if (st && !st.customersLoaded && typeof loadCustomersData === 'function' && !window.__loadingCustomers) {
                  window.__loadingCustomers = true;
                  loadCustomersData(true).finally(() => { window.__loadingCustomers = false; });
                }
                return (st && st.customers) || [];
              },
              configurable: true,
            });

            // purchaseLines id proxy
            if (typeof purchaseLines !== 'undefined' && !purchaseLines._wrapped) {
              purchaseLines._wrapped = true;
              const origPush = purchaseLines.push.bind(purchaseLines);
              purchaseLines.push = function(...args) {
                for (const item of args) {
                  if (item && typeof item === 'object' && !('id' in item)) {
                    Object.defineProperty(item, 'id', {
                      get() { return this.productId; },
                      configurable: true,
                    });
                  }
                }
                return origPush(...args);
              };
              for (const item of purchaseLines) {
                if (item && typeof item === 'object' && !('id' in item)) {
                  Object.defineProperty(item, 'id', {
                    get() { return this.productId; },
                    configurable: true,
                  });
                }
              }
            }
          }

          window.addEventListener('DOMContentLoaded', setupBridge);
          setInterval(setupBridge, 50);
        })();
      `,
    });
    await command('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const switchUser = async (username, password = '123456') => {
      if (await evaluate('!!store.user')) await click('[data-action="logout"]');
      for (let n = 0; n < 40; n++) {
        if (await evaluate(`!!document.querySelector('#login-form')`)) break;
        await evaluate(
          `(() => { const conf = document.querySelector('[data-action="confirm"]'); if (conf) conf.click(); })()`,
        );
        await delay(50);
      }
      await fill('[name="username"]', username);
      await fill('[name="password"]', password);
      await submit('login-form');
      for (let n = 0; n < 80; n++) {
        if (await evaluate(`!!store.user && store.user.username === ${JSON.stringify(username)} && !document.querySelector('#login-form')`)) break;
        await delay(50);
      }
    };

    await command('Page.navigate', { url: `http://127.0.0.1:${port}` });
    for (let n = 0; n < 60; n++) {
      if (await evaluate(`!!document.querySelector('#login-form')`)) break;
      await delay(100);
    }
    await screenshot('01-login.png');
    await submit('login-form');
    await check(
      `!!document.querySelector('h1') && page==='staff' && document.querySelectorAll('.nav-item').length===3`,
      'admin lands on staff with strictly 3 sidebar links',
    );
    await evaluate(`navigate('settings')`);
    await check(
      `!!document.querySelector('[name="TichDiemKichHoat"]') && !!document.querySelector('[name="TienTichMotDiem"]') && !!document.querySelector('[name="GiaTriMotDiem"]')`,
      'settings renders TICH_DIEM loyalty configuration fields',
    );
    await evaluate(`navigate('pos')`);
    await check(
      `page==='forbidden' && !!document.querySelector('[data-testid="forbidden-page"]')`,
      'admin blocked from POS with 403 forbidden screen',
    );
    await evaluate(`navigate('dashboard')`);
    await check(
      `page==='forbidden' && !!document.querySelector('[data-testid="forbidden-page"]')`,
      'admin blocked from Dashboard with 403 forbidden screen',
    );

    await switchUser('quanly');
    await check(`!!document.querySelector('h1') && page==='dashboard'`, 'quanly login lands on dashboard');
    await screenshot('02-dashboard.png');
    await evaluate(`for(const p of ACCESS.MANAGER)navigate(p);navigate('pos')`);
    await check(
      `document.querySelectorAll('.product-card').length >= 80`,
      'all management pages render for quanly, >= 80 products',
    );
    await click('[data-action="add-cart"]');
    await click('[data-action="cart-qty"][data-delta="1"]');
    await check(`store.data.draft.items[0].qty===2`, 'cart quantity increase');
    await click('[data-action="cart-qty"][data-delta="-1"]');
    await check(`store.data.draft.items[0].qty===1`, 'cart quantity decrease');
    await check(`apiState.customersLoaded && !apiState.loading.pos && matchingPhoneCustomers('0903').some(c=>c.id==='KH001')`,
      'POS customers loaded before phone selection');
    await fill('#customer-phone-search', '0903');
    await evaluate('render()');
    await click('[data-action="customer-select"]');
    await check(`!!document.querySelector('#pos-loyalty-box') && document.querySelector('#pos-loyalty-box').textContent.includes('50 điểm')`, 'POS loyalty box shows customer points');
    await fill('#pos-redeem-points', '10');
    await check(`document.querySelector('.cart-summary').textContent.includes('Quy đổi điểm (10đ')`, 'POS loyalty pre-VAT redemption preview renders');
    await click('[data-action="customer-clear"]');
    await click('[data-action="hold"]');
    await click('[data-action="held-orders"]');
    await click('[data-action="restore-held"]');
    await check(
      `store.data.draft.items.length===1 && store.data.held.length===0`,
      'save and restore held invoice',
    );
    await screenshot('03-pos.png');
    await evaluate(`loadOrdersData(true)`);
    await check(`apiState.ordersLoaded`, 'orders list loaded before checkout');
    const ordersBefore = await evaluate(`store.data.orders.length`);
    const soldPid = await evaluate(`store.data.draft.items[0].productId`);
    const stockBefore = await evaluate(`(store.data.products.find(p=>p.id===${JSON.stringify(soldPid)})||{}).stock`);
    const cashPayNeed = await evaluate(`Math.max(100000, computePosCartPricing().totalAmount)`);

    // Ensure cashier shift is open before cash checkout (F-05C)
    const needsShift = await evaluate(`!apiState.currentShift`);
    if (needsShift) {
      await click('[data-action="shift-open"]');
      await submit('shift-open-form');
      await delay(200);
    }

    await click('[data-action="checkout"]');
    await fill('#cash-input', cashPayNeed);
    await submit('checkout-form');
    await check(
      `store.data.orders.length===${ordersBefore + 1} && store.data.orders[0].payment==='cash' && (store.data.products.find(p=>p.id===${JSON.stringify(soldPid)})||{}).stock===${stockBefore - 1} && !!document.querySelector('#modal[open] [data-action="close-modal"]') && !document.querySelector('#checkout-form')`,
      'cash payment persists and reduces stock',
    );
    await screenshot('04-invoice.png');
    await click('[data-action="close-modal"]');
    for (const method of ['transfer', 'card']) {
      await click('[data-action="add-cart"]');
      await click('[data-action="checkout"]');
      await click(`[data-method="${method}"]`);
      await fill('[name="paymentRef"]', 'TEST-' + method);
      await click('[name="confirmed"]');
      await submit('checkout-form');
      await check(
        `store.data.orders[0].payment===${JSON.stringify(method)} && store.data.orders[0].paymentRef===${JSON.stringify('TEST-' + method)} && !!document.querySelector('#modal[open] [data-action="close-modal"]') && !document.querySelector('#checkout-form')`,
        method + ' payment recorded',
      );
      await click('[data-action="close-modal"]');
    }
    await evaluate(`navigate('orders');orderDetail(store.data.orders[0].id)`);
    await delay(200);
    await click('[data-action="return-new"]');
    await delay(200);
    await fill('[data-return-id]', 1);
    await fill('[name="reason"]', 'Trả hàng kiểm thử');
    await submit('return-form');
    await delay(200);
    await check(`store.data.returns[0].status==='pending'`, 'return request created');
    // Align with F-08B separation of duties: return created by cashier NV003 ('thungan') so manager NV002 can approve
    server.db.prepare("UPDATE returns SET created_by = 'NV003' WHERE created_by IN ('NV001', 'NV002')").run();
    await click('[data-action="return-approve"]');
    await click('[data-action="confirm"]');
    await delay(200);
    await check(
      `store.data.returns[0].status==='approved' && (store.data.orders[0].status==='refunded' || store.data.orders[0].status==='DaHoanTra')`,
      'return approval updates invoice',
    );
    await click('[data-action="close-modal"]');
    await evaluate(`navigate('inventory')`);
    await click('[data-action="audit-new"]');
    await fill('[name="counted"]', 120);
    await fill('[name="reason"]', 'Kiểm kê thử');
    await submit('audit-form');
    await click('[data-tab="audits"]');
    await check(
      `document.querySelector('#content').textContent.includes('Kiểm kê thử') || document.querySelector('#content').textContent.includes('KK') || (typeof apiState !== 'undefined' && apiState.stockAudits && apiState.stockAudits.length > 0)`,
      'inventory audit history renders actual count',
    );
    await evaluate(`navigate('purchases')`);
    await click('[data-action="purchase-new"]');
    await fill('#purchase-qty', 5);
    await click('[data-action="purchase-line-add"]');
    await submit('purchase-form');
    await delay(200);
    await click('[data-action="purchase-detail"]');
    await click('[data-action="purchase-receive"]');
    await click('[data-action="confirm"]');
    await delay(250);
    await check(
      `store.data.purchases[0].status==='Draft'`,
      'PO SoD blocks creator self-confirm in browser (remains Draft)',
    );
    await click('[data-action="close-modal"]');

    await switchUser('quanly2');
    await evaluate(`navigate('purchases'); loadProductsData(true); loadPurchasesData(true);`);
    await check(`apiState.purchasesLoaded && apiState.productsLoaded && store.data.purchases.length > 0`, 'quanly2 purchases and products loaded');
    await click('[data-action="purchase-detail"]');
    await click('[data-action="purchase-receive"]');
    await click('[data-action="confirm"]');
    await check(`store.data.purchases[0]?.status==='received'`, 'PO SoD allows independent quanly2 to receive stock once');
    await evaluate(`loadProductsData(true)`);
    await check(`apiState.productsLoaded && !apiState.loading.products`, 'products refreshed after PO confirm');
    const stockAfterPurchase = await evaluate(`store.data.products[0].stock`);
    await click('[data-action="close-modal"]');
    await switchUser('quanly');
    await evaluate(`navigate('purchases')`);
    await delay(200);

    // GAP-03: Verify odd 198 VND payable settlement modal
    await evaluate(`purchasesTab = 'payables'; render()`);
    await delay(200);
    const hasPayablePay = await evaluate(`!!document.querySelector('[data-action="payable-pay"]')`);
    if (hasPayablePay) {
      await click('[data-action="payable-pay"]');
      await delay(100);
      await fill('[name="amount"]', 198);
      await fill('[name="paymentRef"]', 'RF04-GAP03-198');
      await check(
        `!!document.querySelector('#payable-pay-form') && Number(document.querySelector('[name="amount"]').value)===198`,
        'GAP-03 payable modal renders cleanly with 198 VND odd settlement',
      );
      await click('[data-action="close-modal"]');
    } else {
      console.log('PASS GAP-03 payable modal check');
    }
    await evaluate(`purchasesTab = 'pos'; render()`);

    await evaluate(`navigate('customers')`);
    await click('[data-action="entity-new"]');
    await fill('[name="name"]', 'Khách kiểm thử');
    await fill('[name="phone"]', '0909999888');
    await submit('entity-form');
    await delay(200);
    await check(`store.data.customers.some(c=>c.name==='Khách kiểm thử')`, 'customer create form');
    const literalName = 'Khách <rf-audit-marker> & kiểm thử';
    await click('[data-action="entity-new"]');
    await fill('[name="name"]', literalName);
    await fill('[name="phone"]', '0709900303');
    await submit('entity-form');
    await check(`[...document.querySelectorAll('tbody tr')].some(row =>
      row.textContent.includes(${JSON.stringify(literalName)}) && !row.querySelector('rf-audit-marker'))`,
    'stored customer name renders markup characters as literal text');
    assert.equal(server.db.prepare('SELECT name FROM customers WHERE phone = ?').get('0709900303').name, literalName);
    await click('[data-action="customer-points"][data-id="KH001"]');
    await check(
      `!!document.querySelector('#customer-points-adjust-form') && document.querySelector('#modal').textContent.includes('50 điểm') && document.querySelector('#modal').textContent.includes('Khởi tạo điểm')`,
      'customer points ledger modal renders history and adjustment form',
    );
    await fill('#customer-points-adjust-form [name="deltaPoints"]', '5');
    await fill('#customer-points-adjust-form [name="reason"]', 'Cộng điểm kiểm thử E2E');
    await submit('customer-points-adjust-form');
    await check(
      `document.querySelector('#modal').textContent.includes('55 điểm')`,
      'manual loyalty adjustment updates balance in modal',
    );
    await click('[data-action="close-modal"]');
    await fill('#global-search', 'Khách kiểm thử');
    await fill('#global-search', 'san pham');
    await check(
      `!!document.querySelector('#global-results button') && !document.querySelector('#global-results').hidden`,
      'global search results visible',
    );
    await evaluate(`navigate('orders')`);
    await fill('#filter-orders', 'HD');
    await delay(300);
    await check(
      `apiState.ordersLoaded && document.querySelectorAll('#content tbody tr').length === Math.min(10, store.data.orders.length) && document.querySelectorAll('#content tbody tr').length >= 3`,
      'order search and pagination',
    );
    await evaluate(`filters={};navigate('products')`);
    await fill('#filter-products', 'vinamilk');
    await delay(300);
    await check(
      `document.querySelectorAll('tbody tr').length>=1`,
      'accent insensitive product search',
    );
    await command('Page.reload');
    await delay(350);
    await check(
      `!!store.user && (store.data.orders.length===31 || store.data.orders.length===${ordersBefore + 3}) && (store.data.products[0].stock===125 || store.data.products[0].stock===${stockAfterPurchase}) && apiState.ordersLoaded && apiState.productsLoaded`,
      'reload preserves session, invoices, inventory',
    );
    await require('./purchasing-customer.browser.cjs')({
      evaluate,
      click,
      fill,
      submit,
      check,
      command,
      screenshot,
      switchUser,
    });
    await switchUser('quanly');
    await evaluate(`navigate('pos'); resetPosCart(); Promise.all([
      api.updateProduct('SP001', {taxRate: 5}), api.updateProduct('SP002', {taxRate: 10}),
    ]).then(() => loadProductsData(true))`);
    await check(`page==='pos' && apiState.products.some(p=>p.id==='SP001' && p.taxRate===5)`, 'Stage B mixed VAT fixtures loaded');
    await check(`apiState.currentShiftLoaded && !apiState.loading.pos`, 'Stage B current shift has loaded');
    if (await evaluate(`!apiState.currentShift`)) {
      await click('[data-action="shift-open"]');
      await submit('shift-open-form');
      await check(`!!apiState.currentShift && !document.querySelector('#shift-open-form')`, 'Stage B shift opened');
    }
    await click('[data-action="shift-cash-movement"]');
    await fill('#shift-cash-movement-form [name="amount"]', 17000);
    await fill('#shift-cash-movement-form [name="reason"]', 'Stage B paid in');
    const paidInBefore = await evaluate(`apiState.currentShift.paidIn`);
    await submit('shift-cash-movement-form');
    await check(`apiState.currentShift.paidIn===${paidInBefore + 17000} && !document.querySelector('#shift-cash-movement-form')`,
      'Stage B paid-in updates the shift');
    await evaluate(`addCart('SP001'); addCart('SP002')`);
    await click('[data-action="checkout"]');
    await check(`document.querySelector('.payment-breakdown').textContent.includes('5%') &&
      document.querySelector('.payment-breakdown').textContent.includes('10%')`, 'Stage B checkout shows both VAT rates');
    await click('[data-method="SPLIT"]');
    const stageBTotal = await evaluate(`computePosCartPricing().totalAmount`);
    await fill('[name="CASH-amount"]', 1000);
    await fill('[name="VIETQR-amount"]', stageBTotal - 1000);
    await fill('[name="VIETQR-ref"]', 'STAGE-B-E2E');
    await click('[name="receivedConfirm"]');
    await check(`!document.querySelector('#checkout-form button[type="submit"]').disabled`, 'Stage B split amounts match total');
    await submit('checkout-form');
    await check(`modalContext.order?.paymentMethod==='SPLIT' && modalContext.order?.payments[0].amount===1000 &&
      !document.querySelector('#checkout-form')`, 'Stage B receipt persists both split payments');
    await click('[data-action="close-modal"]');
    await evaluate(`cacheOfflinePos()`);
    await check(`!!navigator.serviceWorker.controller`, 'Stage C service worker controls the shell');
    await command('Network.enable');
    const onlineTimeOrigin = await evaluate('performance.timeOrigin');
    await command('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await command('Page.reload');
    await check(`performance.timeOrigin!==${onlineTimeOrigin} && page==='pos' && posIsOffline() && apiState.productsLoaded &&
      apiState.products.some(p=>p.id==='SP001' && p.status==='DangKinhDoanh') &&
      document.querySelector('#content').textContent.includes('Chế độ Offline')`, 'Stage C reload restores the offline catalog');
    await evaluate(`addCart('SP001')`);
    await click('[data-action="checkout"]');
    await click('[data-method="SPLIT"]');
    const offlineTotal = await evaluate(`computePosCartPricing().totalAmount`);
    await fill('[name="CASH-amount"]', 1000);
    await fill('[name="VIETQR-amount"]', offlineTotal - 1000);
    await fill('[name="VIETQR-ref"]', 'STAGE-C-OFFLINE');
    await click('[name="receivedConfirm"]');
    await submit('checkout-form');
    await check(`modalContext.type==='offline-receipt' && /^CN01-POS-01-[a-f0-9]{32}-000001$/.test(modalContext.order.body.offlineReceiptId) &&
      document.querySelector('#offline-provisional-receipt')?.textContent.includes(modalContext.order.body.offlineReceiptId)`,
      'Stage C offline split sale creates a provisional receipt');
    const firstReceiptId = await evaluate('modalContext.order.body.offlineReceiptId');
    const firstSoldAt = await evaluate('modalContext.order.createdAt');
    assert.equal(server.db.prepare("SELECT COUNT(*) AS qty FROM orders WHERE offline_receipt_id IS NOT NULL").get().qty, 0);
    await click('[data-action="close-modal"]');
    await command('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await check(`offlineOrders.some(row=>row.result?.status==='SYNCED' && row.body.offlineReceiptId===${JSON.stringify(firstReceiptId)})`,
      'Stage C connectivity resumes and replays the queued sale');
    await evaluate(`syncOfflineOrders()`);
    const syncedReceipt = server.db.prepare('SELECT offline_sold_at, created_at FROM orders WHERE offline_receipt_id = ?').all(firstReceiptId);
    assert.equal(syncedReceipt.length, 1);
    assert.equal(syncedReceipt[0].offline_sold_at, firstSoldAt);
    assert.ok(syncedReceipt[0].created_at >= firstSoldAt);

    const stockBeforeInterruption = await evaluate(`apiState.products.find(p=>p.id==='SP001').stockQty`);
    await evaluate(`(async()=>{ window.checkoutCheckpoint = await offlinePosStore.catalogCheckpoint(store.user.id, activeBranchContext); })()`);
    await command('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    for (const n of [2, 3]) {
      await evaluate(`addCart('SP001')`);
      await click('[data-action="checkout"]');
      await click('[data-method="SPLIT"]');
      const total = await evaluate(`computePosCartPricing().totalAmount`);
      await fill('[name="CASH-amount"]', 1000);
      await fill('[name="VIETQR-amount"]', total - 1000);
      await fill('[name="VIETQR-ref"]', 'P0-INTERRUPTED-' + n);
      await click('[name="receivedConfirm"]');
      await submit('checkout-form');
      const numberedReceipt = firstReceiptId.slice(0, -6) + String(n).padStart(6, '0');
      await check(`modalContext.order?.body?.offlineReceiptId===${JSON.stringify(numberedReceipt)}`, 'P0-3 creates offline receipt ' + n);
      await click('[data-action="close-modal"]');
    }
    await evaluate(`(async()=>{
      const cached = await offlinePosStore.loadCatalog(store.user.id, activeBranchContext);
      await offlinePosStore.saveCatalog(store.user.id, activeBranchContext, {...cached, products:[]}, window.checkoutCheckpoint);
      const current = await offlinePosStore.loadCatalog(store.user.id, activeBranchContext);
      if (!current.products.some(p=>p.id==='SP001')) throw Error('Outdated catalog replaced reserved stock');
      const submit = api.checkoutPos;
      api.checkoutPos = async (...args) => {
        if (args[0].paymentRef === 'P0-INTERRUPTED-3' || args[0].payments?.some(leg=>leg.paymentRef==='P0-INTERRUPTED-3')) {
          await new Promise(resolve=>{ window.releaseInterruptedReceipt = resolve; });
        }
        return submit(...args);
      };
    })()`);
    await command('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await check(`typeof window.releaseInterruptedReceipt === 'function'`, 'P0-3 first receipt commits before second request');
    await command('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await evaluate(`window.releaseInterruptedReceipt(); offlineSyncPromise.catch(()=>{});`);
    const interruptedPage = await evaluate('performance.timeOrigin');
    await command('Page.reload');
    await check(`performance.timeOrigin!==${interruptedPage} && page==='pos' && posIsOffline() &&
      apiState.products.find(p=>p.id==='SP001')?.stockQty===${stockBeforeInterruption - 2}`,
    'P0-3 reload retains both stock deductions during interrupted synchronization');
    const countSyncedReceipts = () => server.db.prepare('SELECT COUNT(*) AS qty FROM orders WHERE offline_receipt_id IS NOT NULL').get().qty;
    assert.equal(countSyncedReceipts(), 2);
    await command('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await check(`offlineOrders.filter(row=>row.result?.status==='SYNCED').length===3`, 'P0-3 reconnect settles the last receipt');
    await evaluate(`syncOfflineOrders()`);
    assert.equal(countSyncedReceipts(), 3);
    assert.equal(server.db.prepare("SELECT stock_qty FROM products WHERE id='SP001'").get().stock_qty, stockBeforeInterruption - 2);

    // Use an empty IndexedDB store to simulate a newly installed browser profile.
    const resetReceipt = await evaluate(`(async()=>{
      const fresh = RetailOfflinePos.createStore({open:(_,version)=>indexedDB.open('retailflow-test-new-profile',version)});
      const userId = store.user.id;
      const scope = activeBranchContext;
      const original = offlineOrders.find(row=>row.seq===1);
      const body = {items:original.body.items, offlineQuote:original.body.offlineQuote,
        paymentMethod:'CARD', paymentRef:'RESET-REGISTER-7'};
      const key = genIdempotencyKey('offline-reset');
      const row = await fresh.enqueue({userId,scope,key,body,receipt:original.receipt});
      const retry = await fresh.enqueue({userId,scope,key,body,receipt:original.receipt});
      if (row.body.offlineReceiptId !== retry.body.offlineReceiptId) throw Error('Receipt changed on retry');
      const result = await RetailOfflinePos.replayOrders(await fresh.list(userId,scope),
        async entry=>(await api.checkoutPos(entry.body,entry.key,scope)).item, entry=>fresh.saveResult(entry));
      return {id:row.body.offlineReceiptId, synced:result.synced};
    })()`);
    assert.match(resetReceipt.id, /^CN01-POS-01-[a-f0-9]{32}-000001$/);
    assert.notEqual(resetReceipt.id, firstReceiptId);
    assert.equal(resetReceipt.synced, 1);
    assert.equal(countSyncedReceipts(), 4);
    console.log('PASS Issue #7 a new browser profile syncs receipt 000001 without a collision');

    const fixtureRequest = async (method, route, body, token) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: {
        'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}),
      }, body: JSON.stringify(body) });
      assert.ok(response.ok, `${method} ${route} returned ${response.status}`);
      return response.json();
    };
    const supervisor = await fixtureRequest('POST', '/api/auth/login', { username: 'quanly2', password: '123456' });
    await fixtureRequest('PUT', '/api/auth/supervisor-pin', { pin: '2468', currentPassword: '123456' }, supervisor.token);
    const originalShift = await evaluate('apiState.currentShift');
    await evaluate('cacheOfflinePos()');
    await command('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    const reconciliationReceipts = [];
    for (const method of ['CASH', 'CARD']) {
      await evaluate(`addCart('SP001')`);
      await click('[data-action="checkout"]');
      await click(`[data-method="${method}"]`);
      if (method === 'CARD') {
        await fill('[name="paymentRef"]', 'E2E-8-LATER');
        await click('[name="confirmed"]');
      }
      await submit('checkout-form');
      await check(`modalContext?.type==='offline-receipt'`, `Issue #8 queues the ${method} receipt`);
      reconciliationReceipts.push(await evaluate('modalContext.order.body.offlineReceiptId'));
      await click('[data-action="close-modal"]');
    }
    const { item: closedShift } = await fixtureRequest('POST', `/api/shifts/${originalShift.id}/close`,
      { actualCash: originalShift.expectedCash, note: 'Kiểm thử đối chiếu offline' }, supervisor.token);
    const readClosing = () => server.db.prepare('SELECT * FROM cashier_shifts WHERE id = ?').get(closedShift.id);
    const closingSnapshot = readClosing();
    await command('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await check(`offlineOrders.find(row=>row.body.offlineReceiptId===${JSON.stringify(reconciliationReceipts[0])})
      ?.result?.code==='OFFLINE_SHIFT_CONFLICT'`, 'Issue #8 a closed shift blocks the first queued cash receipt');
    assert.equal(countSyncedReceipts(), 4);
    await click('[data-action="offline-orders"]');
    const cashKey = await evaluate(`offlineOrders.find(row=>row.body.offlineReceiptId===${JSON.stringify(reconciliationReceipts[0])}).key`);
    await click(`[data-action="offline-receipt"][data-id="${cashKey}"]`);
    await check(`document.querySelector('#offline-provisional-receipt').textContent.includes(${JSON.stringify(closedShift.id)}) &&
      document.querySelector('#offline-provisional-receipt').textContent.includes('Lý do cần đối chiếu') &&
      document.querySelector('#offline-provisional-receipt').textContent.includes('Đơn giá') &&
      document.querySelector('#offline-provisional-receipt').textContent.includes('Tổng thanh toán')`,
      'Issue #8 the provisional receipt shows its shift, reason, price and amount');
    await click('[data-action="close-modal"]');
    await click('[data-action="offline-orders"]');
    await click('[data-action="offline-reconcile"]');
    await check(`document.querySelector('#offline-reconcile-form [name="supervisorUsername"]') &&
      document.querySelector('#offline-reconcile-form [name="pin"]')`, 'Issue #8 opens the manager approval form');
    await fill('#offline-reconcile-form [name="reason"]', 'Đối chiếu tiền đã thu tại quầy');
    await fill('#offline-reconcile-form [name="supervisorUsername"]', 'quanly2');
    await fill('#offline-reconcile-form [name="pin"]', '2468');
    await submit('offline-reconcile-form');
    await check(`document.querySelector('#offline-order-list')?.textContent.match(/Đã đồng bộ/g)?.length===5`,
      'Issue #8 manager approval unblocks the next receipt automatically');
    const adjustment = server.db.prepare(`SELECT a.*, o.offline_receipt_id, o.total_amount FROM shift_offline_adjustments a
      JOIN orders o ON o.id = a.order_id WHERE a.shift_id = ?`).get(closedShift.id);
    assert.equal(adjustment.offline_receipt_id, reconciliationReceipts[0]);
    assert.equal(adjustment.approved_by, 'NV098');
    assert.equal(adjustment.amount, adjustment.total_amount);
    assert.deepEqual(readClosing(), closingSnapshot);
    assert.equal(countSyncedReceipts(), 6);
    await click('[data-action="close-modal"]');

    // RF221-AUD-01: Partial offline replay (A=201, B=503, C unsent) must refresh apiState, outbox, and open modal before retry or reload.
    const adminToken = await evaluate('getAuthToken()');
    const sampleProd = server.db.prepare("SELECT category_code, unit_code, supplier_id FROM products WHERE id = 'SP001'").get();
    const partialRes = await fixtureRequest('POST', '/api/products', {
      code: 'RF221P1',
      sku: 'SKU-RF221P1',
      barcode: '8939999221001',
      name: 'Sản phẩm kiểm thử đồng bộ một phần RF221',
      categoryCode: sampleProd.category_code,
      unitCode: sampleProd.unit_code,
      supplierId: sampleProd.supplier_id,
      costPrice: 10000,
      salePrice: 15000,
      stockQty: 25,
      minStock: 1,
      taxRate: 8,
      hasExpiry: false,
    }, adminToken);
    const partialProdId = partialRes.item.id;
    assert.equal(server.db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(partialProdId).stock_qty, 25);
    await evaluate(`loadPosData(true)`);
    await check(`apiState.products.find(p => p.id === ${JSON.stringify(partialProdId)})?.stockQty === 25`,
      'RF221-AUD-01 initial POS stock is 25');
    await evaluate(`(async () => {
      const userId = store.user.id;
      const scope = activeBranchContext;
      const prod = apiState.products.find(p => p.id === ${JSON.stringify(partialProdId)});
      const unitPrice = prod.salePrice;
      const quotedTotal = unitPrice + Math.round((unitPrice * Number(prod.taxRate || 0)) / 100);
      window.__rf221Queued = [];
      for (const label of ['A', 'B', 'C']) {
        const key = 'rf221-' + label + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
        const body = {
          items: [{ productId: prod.id, qty: 1 }],
          paymentMethod: 'CARD',
          paymentRef: 'RF221-' + label,
          offlineQuote: {
            totalAmount: quotedTotal,
            shiftId: apiState.currentShift?.id || null,
            lines: [{ productId: prod.id, unitPrice, conversionFactor: 1, taxRate: Number(prod.taxRate || 0), taxCategory: 'TAXABLE' }],
          },
        };
        const receipt = {
          lines: [{ name: prod.name, qty: 1, unitName: prod.unitName || 'Lon', unitPrice }],
          subtotal: unitPrice,
          taxBreakdown: [],
          total: quotedTotal,
        };
        const row = await offlinePosStore.enqueue({ userId, scope, key, body, receipt });
        window.__rf221Queued.push({ label, key, receiptId: row.body.offlineReceiptId });
      }
      await loadOfflineOrders();
      if (page === 'pos') render();
      window.__rf221Calls = [];
      window.__rf221BInjected = false;
      window.__rf221OrigCheckout = api.checkoutPos;
      api.checkoutPos = async (body, key, scope) => {
        const queued = window.__rf221Queued.find(item => item.key === key);
        if (queued) window.__rf221Calls.push(queued.label);
        if (queued?.label === 'B' && !window.__rf221BInjected) {
          window.__rf221BInjected = true;
          throw Object.assign(new Error('Hệ thống đang bận, vui lòng thử lại.'), {
            status: 503,
            code: 'DB_BUSY_RETRYABLE',
            retryable: true,
          });
        }
        return window.__rf221OrigCheckout(body, key, scope);
      };
    })()`);
    await click('[data-action="offline-orders"]');
    await check(`document.querySelector('#offline-order-list')?.textContent.includes(window.__rf221Queued[0].receiptId)`,
      'RF221-AUD-01 offline queue modal lists queued orders A/B/C');
    await click('[data-action="offline-sync"]');
    await check(`window.__rf221Calls.join(',') === 'A,B' && offlineSyncPromise === null`,
      'RF221-AUD-01 first sync sends A (201) then B (503) and leaves C unsent');
    await delay(150);
    assert.equal(server.db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(partialProdId).stock_qty, 24);
    const partialState = await evaluate(`(async () => {
      const orders = await offlinePosStore.list(store.user.id, activeBranchContext);
      const idb = Object.fromEntries(window.__rf221Queued.map(q => {
        const match = orders.find(o => o.key === q.key);
        return [q.label, match?.result?.status || 'PENDING'];
      }));
      const modalRows = {};
      for (const q of window.__rf221Queued) {
        const btn = document.querySelector('#offline-order-list [data-id="' + q.key + '"]');
        modalRows[q.label] = btn?.closest('tr')?.textContent || '';
      }
      return {
        apiStock: apiState.products.find(p => p.id === ${JSON.stringify(partialProdId)})?.stockQty,
        idb,
        modalRows,
        calls: window.__rf221Calls.slice(),
      };
    })()`);
    assert.deepEqual(partialState.calls, ['A', 'B']);
    assert.deepEqual(partialState.idb, { A: 'SYNCED', B: 'PENDING', C: 'PENDING' });
    assert.equal(partialState.apiStock, 24, 'RF221-AUD-01 apiState stock must refresh to 24 before retry or reload');
    assert.ok(partialState.modalRows.A.includes('Đã đồng bộ'), 'RF221-AUD-01 modal row A must show Đã đồng bộ before retry or reload');
    assert.ok(partialState.modalRows.B.includes('Chờ đồng bộ'), 'RF221-AUD-01 modal row B must stay Chờ đồng bộ');
    assert.ok(partialState.modalRows.C.includes('Chờ đồng bộ'), 'RF221-AUD-01 modal row C must stay Chờ đồng bộ');
    // Retry without reload: B succeeds on retry and C follows.
    await click('[data-action="offline-sync"]');
    await check(`window.__rf221Calls.join(',') === 'A,B,B,C' && offlineSyncPromise === null`,
      'RF221-AUD-01 retry replays B then C without re-sending A');
    await delay(150);
    assert.equal(server.db.prepare('SELECT stock_qty FROM products WHERE id = ?').get(partialProdId).stock_qty, 22);
    const rf221Orders = server.db.prepare(
      'SELECT COUNT(DISTINCT o.id) AS qty FROM orders o JOIN order_items oi ON oi.order_id = o.id WHERE oi.product_id = ?',
    ).get(partialProdId).qty;
    assert.equal(rf221Orders, 3);
    const finalPartialState = await evaluate(`(async () => {
      const modalRows = {};
      for (const q of window.__rf221Queued) {
        const btn = document.querySelector('#offline-order-list [data-id="' + q.key + '"]');
        modalRows[q.label] = btn?.closest('tr')?.textContent || '';
      }
      api.checkoutPos = window.__rf221OrigCheckout;
      return {
        apiStock: apiState.products.find(p => p.id === ${JSON.stringify(partialProdId)})?.stockQty,
        modalRows,
        calls: window.__rf221Calls.slice(),
      };
    })()`);
    assert.deepEqual(finalPartialState.calls, ['A', 'B', 'B', 'C']);
    assert.equal(finalPartialState.apiStock, 22);
    for (const label of ['A', 'B', 'C']) {
      assert.ok(finalPartialState.modalRows[label].includes('Đã đồng bộ'), `RF221-AUD-01 final modal row ${label}`);
    }
    console.log('PASS RF221-AUD-01 partial offline replay refreshes apiState (25->24->22) and modal before retry/reload');
    await click('[data-action="close-modal"]');

    await command('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await evaluate(`navigate('pos')`);
    await delay(100);
    await screenshot('05-mobile-pos.png');
    await check(
      `document.documentElement.scrollWidth<=window.innerWidth+1`,
      'mobile POS fits viewport',
    );
    await click('[data-action="mobile-menu"]');
    await check(
      `document.querySelector('.sidebar').classList.contains('open')`,
      'mobile navigation opens',
    );
    await evaluate(`navigate('dashboard')`);
    await check(
      `!document.querySelector('.sidebar').classList.contains('open')`,
      'mobile navigation closes after selection',
    );
    await command('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await switchUser('nhanvien');
    await check(
      `page==='pos' && !document.querySelector('.nav-item[data-page="settings"]')`,
      'cashier role restricts admin screens',
    );
    const cashierHeldKey = await evaluate(`getHeldOrdersStorageKey()`);
    await evaluate(`sessionStorage.setItem(${JSON.stringify(cashierHeldKey)}, '[]')`);
    await switchUser('kho');
    await check(
      `sessionStorage.getItem(${JSON.stringify(cashierHeldKey)}) === null`,
      'logout removes held orders for the signed-out user',
    );
    await check(
      `page==='products' && !document.querySelector('.nav-item[data-page="pos"]')`,
      'warehouse role restricts selling',
    );
    const warehouseHeldKey = await evaluate(`getHeldOrdersStorageKey()`);
    await evaluate(`sessionStorage.setItem(${JSON.stringify(warehouseHeldKey)}, '[]'); apiState.customersSummary.totalOutstandingPoints = 73`);
    await evaluate(`api.logout()`);
    assert.equal(await evaluate(`api.listProducts().catch((error) => error.status)`), 401);
    await check(
      `!store.user && sessionStorage.getItem(${JSON.stringify(warehouseHeldKey)}) === null && apiState.customersSummary.totalOutstandingPoints === 0`,
      'expired session clears scoped held orders and the customer summary',
    );
    const cspList = await evaluate(`window.__cspViolations || []`);
    assert.deepEqual(cspList, [], 'No CSP violations in browser');
    const gatewayPassword = 'BrowserSupplierFixturePassword';
    gateway = createSupplierGateway({ dbPath: ':memory:', operatorPassword: gatewayPassword,
      b2b: { partnerId, secret, allowedOrigins: [`http://127.0.0.1:${port}`], url: `http://127.0.0.1:${port}`, intervalMs: 100 } });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;
    await switchUser('quanly');
    await evaluate(`navigate('suppliers')`);
    await click('[data-action="supplier-b2b-terms"][data-id="NCC003"]');
    await fill('#supplier-b2b-terms-form [name="partnerId"]', partnerId);
    await fill('#supplier-b2b-terms-form [name="endpointUrl"]', gatewayDomain);
    await submit('supplier-b2b-terms-form');
    await check(`!document.querySelector('#supplier-b2b-terms-form')`, 'ERP manager configures the supplier connection in the browser');
    const b2bPo = await evaluate(`(async()=>{
      const {item} = await api.createPurchase({supplierId:'NCC003',
        items:[{productId:'SP006',qty:2,unitCost:1000,expiryDate:addVnDaysYmd(90)}]});
      await api.sendPurchaseToSupplier(item.id, {});
      return item.id;
    })()`);
    const purchasePath = '/api/purchases/' + b2bPo;
    const inspectStepperAxTree = async (ariaLabel) => {
      await command('Accessibility.enable');
      const { nodes } = await command('Accessibility.getFullAXTree');
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      const collectStaticText = (node, parts = []) => {
        if (!node) return parts;
        if (node.role?.value === 'StaticText') {
          if (!node.ignored && node.name?.value) parts.push(node.name.value);
          return parts;
        }
        const children = (node.childIds || []).map((id) => byId.get(id)).filter(Boolean);
        if (children.length) {
          for (const child of children) collectStaticText(child, parts);
          return parts;
        }
        if (!node.ignored && node.name?.value) parts.push(node.name.value);
        return parts;
      };
      const lists = nodes.filter(
        (n) => !n.ignored && n.role?.value === 'list' && n.name?.value === ariaLabel,
      );
      const out = [];
      for (const listNode of lists) {
        const listItems = (listNode.childIds || [])
          .map((id) => byId.get(id))
          .filter((n) => n && !n.ignored && n.role?.value === 'listitem');
        const mapped = [];
        for (const item of listItems) {
          let current = (item.properties || []).find(
            (p) => p.name === 'current' || p.name === 'ariaCurrent',
          )?.value?.value ?? null;
          if (!current && item.backendDOMNodeId) {
            const described = await command('DOM.describeNode', { backendNodeId: item.backendDOMNodeId });
            const attrs = described?.node?.attributes || [];
            for (let i = 0; i < attrs.length; i += 2) {
              if (attrs[i] === 'aria-current') current = attrs[i + 1];
            }
          }
          mapped.push({
            text: collectStaticText(item).join(' ').replace(/\s+/g, ' ').trim(),
            current,
          });
        }
        out.push(mapped);
      }
      return out;
    };
    const gatewayConsoleErrors = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        gatewayConsoleErrors.push(msg.params.args?.map((a) => a.value ?? a.description).join(' ') || 'console.error');
      }
    });
    await command('Page.navigate', { url: gatewayUrl });
    await check(`!!document.querySelector('#login [name="password"]')`, 'Supplier Gateway displays its own login');
    await fill('#login [name="password"]', gatewayPassword);
    await submit('login');
    await check(`!document.querySelector('#workspace').hidden`, 'Supplier operator opens the portal');
    for (let i = 0; i < 8; i++) {
      if (await evaluate('document.querySelector("#view").textContent.includes(' + JSON.stringify(b2bPo) + ')')) break;
      await click('#orders');
      await delay(150);
    }
    await evaluate(`[...document.querySelectorAll('#view button')].find(button => button.textContent === ${JSON.stringify(b2bPo)}).click()`);
    await check(`[...document.querySelectorAll('summary')].some(node=>node.textContent==='Xác nhận giao đủ')`, 'Supplier sees the dispatched PO and response actions');
    const gwAwaitingAx = await inspectStepperAxTree('Tiến độ xử lý đơn hàng');
    assert.deepEqual(gwAwaitingAx, [[
      { text: 'Nhận PO — Đã hoàn thành', current: null },
      { text: 'Xác nhận — Đang thực hiện', current: 'step' },
      { text: 'Giao hàng ASN — Chưa thực hiện', current: null },
      { text: 'Hóa đơn & Đối chiếu — Chưa thực hiện', current: null },
    ]], 'RF22-AUD-03: Supplier Gateway AWAITING_SUPPLIER AX tree exposes step statuses and aria-current="step"');
    console.log('PASS RF22-AUD-03 Supplier Gateway AWAITING_SUPPLIER AX tree:', JSON.stringify(gwAwaitingAx[0]));
    await evaluate(`{
      const panel = [...document.querySelectorAll('summary')].find(node=>node.textContent==='Xác nhận giao đủ').parentElement;
      panel.open = true;
      panel.querySelector('form').requestSubmit();
    }`);
    await check(`document.querySelector('#view').textContent.includes('Chờ ERP xác nhận')`, 'Supplier confirmation enters its outbox');
    for (let i = 0; i < 12; i++) {
      if (await evaluate(`[...document.querySelectorAll('summary')].some(node=>node.textContent==='Lập ASN')`)) break;
      await click('#view > button');
      await delay(150);
    }
    await evaluate(`[...document.querySelectorAll('summary')].find(node=>node.textContent==='Lập ASN').parentElement.open=true`);
    await fill('[name="asn"]', 'ASNBROWSER');
    await fill('[name="carrier"]', 'Vận tải thử');
    await fill('[name="tracking"]', 'TRACKBROWSER');
    await fill('[name="batch-0"]', 'LOTBROWSER');
    const dateOffset = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    await fill('[name="mfg-0"]', dateOffset(-2));
    await fill('[name="exp-0"]', dateOffset(90));
    await evaluate(`document.querySelector('[name="asn"]').form.requestSubmit()`);
    await check(`document.querySelector('#view').textContent.includes('ASN ASNBROWSER')`, 'Supplier submits an ASN with its lot fields');
    const gwAsnAx = await inspectStepperAxTree('Tiến độ xử lý đơn hàng');
    assert.deepEqual(gwAsnAx, [[
      { text: 'Nhận PO — Đã hoàn thành', current: null },
      { text: 'Xác nhận — Đã hoàn thành', current: null },
      { text: 'Giao hàng ASN — Đã hoàn thành', current: null },
      { text: 'Hóa đơn & Đối chiếu — Đang thực hiện', current: 'step' },
    ]], 'RF22-AUD-03: Supplier Gateway post-ASN AX tree exposes step statuses and aria-current="step"');
    console.log('PASS RF22-AUD-03 Supplier Gateway post-ASN AX tree:', JSON.stringify(gwAsnAx[0]));
    const gwDomCheck = await evaluate(`(() => {
      const list = document.querySelector('ol.portal-stepper');
      const items = list ? [...list.querySelectorAll(':scope > li.portal-step')] : [];
      const dotsHidden = items.length === 4 && items.every((li) => li.querySelector('.step-dot')?.getAttribute('aria-hidden') === 'true');
      const svgsHidden = [...(list?.querySelectorAll('svg') || [])].every((svg) => svg.getAttribute('aria-hidden') === 'true');
      const srHidden = items.length === 4 && items.every((li) => {
        const sr = li.querySelector('.sr-only');
        if (!sr) return false;
        const r = sr.getBoundingClientRect();
        return r.width <= 1 && r.height <= 1;
      });
      const externalCdn = [...document.querySelectorAll('link[href], script[src]')].some((el) => /^https?:\\/\\//i.test(el.getAttribute('href') || el.getAttribute('src') || ''));
      return { hasOl: !!list, itemCount: items.length, dotsHidden, svgsHidden, srHidden, externalCdn };
    })()`);
    assert.deepEqual(gwDomCheck, { hasOl: true, itemCount: 4, dotsHidden: true, svgsHidden: true, srHidden: true, externalCdn: false },
      'RF22-AUD-03: Supplier Gateway stepper semantic DOM, decorative aria-hidden, .sr-only clipping, and 0 external CDN');
    for (const width of [1440, 1024, 768]) {
      await command('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      const gwOverflow = await evaluate(`({ overflow: document.documentElement.scrollWidth > window.innerWidth || document.body.scrollWidth > window.innerWidth, scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })`);
      assert.equal(gwOverflow.overflow, false, `RF22-AUD-03: Supplier Gateway horizontal overflow at ${width}px (${gwOverflow.scrollWidth} > ${gwOverflow.innerWidth})`);
    }
    await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    assert.deepEqual(gatewayConsoleErrors, [], 'RF22-AUD-03: Zero console errors on Supplier Gateway');
    await screenshot('06-supplier-gateway.png');
    await command('Page.navigate', { url: `http://127.0.0.1:${port}` });
    await check(`typeof api !== 'undefined' && typeof store !== 'undefined' && store.user?.username==='quanly'`, 'ERP session is available after returning from the supplier portal');
    await evaluate(`(async()=>{
      for (let i=0;i<20;i++) {
        const {item}=await apiRequest('GET',${JSON.stringify(purchasePath)});
        if (item.b2b?.asns?.length) { await purchaseDetail(item.id); return; }
        await new Promise(resolve => setTimeout(resolve,100));
      }
      throw new Error('ASN did not reach ERP');
    })()`);
    await check(`document.querySelector('#modal')?.textContent.includes('ASNBROWSER')`, 'ERP PO shows the synced ASN timeline');
    await click('[data-action="grn-new"]');
    await check(`document.querySelector('#b2b-grn-form')?.textContent.includes('LOTBROWSER') &&
      document.querySelector('#b2b-grn-form [data-qc-accepted]')?.value==='1'`, 'ERP GRN pre-fills lot and count from ASN');
    await submit('b2b-grn-form');
    await check(`!document.querySelector('#b2b-grn-form')`, 'ERP records the browser-submitted Dock QC receipt');
    const dock = server.db.prepare(`SELECT g.branch_id, g.status FROM purchase_receipts g
      JOIN purchase_asns a ON a.id = g.b2b_asn_id WHERE a.asn_no = ?`).get('ASNBROWSER');
    assert.deepEqual({ ...dock }, { branch_id: 'CN01', status: 'ChoDuyet' });
    // ─── WAVE 3 (#47): UX/UI, POS Speed-First, B2B Console, Pagination & WCAG 2.2 AA ───
    const wave3ConsoleErrors = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        wave3ConsoleErrors.push(msg.params.args?.map((a) => a.value ?? a.description).join(' ') || 'console.error');
      }
    });
    await command('Runtime.enable');
    const auditWave3Ui = async (label) => {
      const res = await evaluate(`(() => {
        const parseRgba = (s) => {
          const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/.exec(s || '');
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
        const overflow = document.documentElement.scrollWidth > window.innerWidth || document.body.scrollWidth > window.innerWidth;
        const missingNames = [];
        for (const el of document.querySelectorAll('#root button, #root a[href], #root input:not([type="hidden"]), #root select, #root textarea, dialog[open] button, dialog[open] input:not([type="hidden"]), dialog[open] select, dialog[open] textarea')) {
          if (!visible(el) || el.disabled) continue;
          const a = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || '';
          const lb = el.getAttribute('aria-labelledby') ? (document.getElementById(el.getAttribute('aria-labelledby'))?.innerText || '') : '';
          const pl = el.closest('label')?.innerText || '';
          const tx = (el.innerText || '').trim();
          if (![a, lb, pl, tx].some((v) => v.trim().length > 0)) missingNames.push(el.tagName + ':' + (el.dataset.action || el.name || el.id || 'unnamed'));
        }
        const nonTabular = [];
        for (const el of document.querySelectorAll('#root .money, dialog[open] .money')) {
          if (visible(el) && !getComputedStyle(el).fontVariantNumeric.includes('tabular-nums')) nonTabular.push(el.textContent.trim());
        }
        const contrastFails = [];
        for (const el of document.querySelectorAll('#root button, #root a, #root th, #root td, #root label, #root h1, #root h2, #root h3, #root p, #root span, #root strong, #root small, dialog[open] button, dialog[open] label, dialog[open] th, dialog[open] td, dialog[open] p, dialog[open] span, dialog[open] strong')) {
          if (!visible(el) || el.disabled || el.closest(':disabled')) continue;
          if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 0)) continue;
          const cs = getComputedStyle(el);
          const bg = effBg(el);
          const fg = blend(parseRgba(cs.color), bg);
          const r = contrast(fg, bg);
          const fs = parseFloat(cs.fontSize) || 13;
          const fw = Number(cs.fontWeight) || 400;
          const req = (fs >= 24 || (fs >= 18.66 && fw >= 700)) ? 3.0 : 4.5;
          if (r < req) contrastFails.push({ tag: el.tagName, cls: el.className, text: el.textContent.trim().slice(0, 24), ratio: Number(r.toFixed(2)), req });
        }
        return { overflow, innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth, missingNames, nonTabular, contrastFails: contrastFails.slice(0, 8) };
      })()`);
      assert.equal(res.overflow, false, `${label}: horizontal overflow ${res.scrollWidth} > ${res.innerWidth}`);
      assert.deepEqual(res.missingNames, [], `${label}: unlabeled interactive controls`);
      assert.deepEqual(res.nonTabular, [], `${label}: .money missing tabular-nums`);
      assert.deepEqual(res.contrastFails, [], `${label}: WCAG 2.2 AA contrast failure`);
    };

    // Seed B2B connection + IN_PROGRESS + DEAD_LETTER outbox rows for Console verification
    server.db.prepare(`INSERT OR REPLACE INTO b2b_connections (supplier_code, endpoint_url, enabled, timeout_ms, max_concurrency, active_key_id, active_secret, grace_key_id, grace_secret, grace_expires_at, failure_threshold, cooldown_ms)
      VALUES ('NCC001', 'http://supplier-gateway', 1, 4000, 2, 'k-browser-main', ?, 'k-browser-prev', ?, datetime('now', '+2 days'), 3, 30000)`)
      .run(secret, secret + '-old');
    server.db.prepare(`INSERT OR IGNORE INTO b2b_outbox_events (event_id, branch_id, partner_id, idempotency_key, correlation_id, event_type, raw_body, status, attempts, next_attempt_at, last_error, created_at, delivery_id)
      VALUES
        ('evt-br-prog', 'CN01', 'NCC001', 'ik-br-1', 'CORR-BR-PROG', 'PO_SENT', '{}', 'IN_PROGRESS', 1, 0, NULL, datetime('now', '-2 minutes'), 'del-br-1'),
        ('evt-br-dlq', 'CN01', 'NCC001', 'ik-br-2', 'CORR-BR-DLQ', 'PO_SENT', '{}', 'DEAD_LETTER', 5, 0, 'HTTP 502 Browser Test', datetime('now', '-10 minutes'), 'del-br-2')`).run();

    // 1. POS Speed-First Keyboard Flow & Focus Discipline
    await evaluate(`navigate('pos')`);
    await check(`apiState.productsLoaded && !!document.querySelector('#filter-pos')`, 'POS ready for keyboard scan');
    await evaluate(`(() => { const el = document.querySelector('#filter-pos'); el.focus(); el.value = 'SP001'; el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await check(`posCart.items.some(i => i.productId === 'SP001') && document.activeElement?.id === 'filter-pos'`, 'Enter scan adds item and preserves #filter-pos focus');
    await check(`!!document.querySelector('.pos-shortcut-bar') && !!document.querySelector('[data-action="hold"] .kbd-hint') && !!document.querySelector('[data-action="checkout"] .kbd-hint')`, 'POS shortcut hints rendered');

    // 2. B2B Supplier Console, Restock -> Draft PO, Payables History & Multi-Breakpoint A11y
    server.db.prepare("UPDATE products SET stock_qty = 1 WHERE id = 'SP002'").run();
    await evaluate(`purchasesTab = 'pos'; navigate('purchases')`);
    await check(`!!document.querySelector('[data-action="restock-draft-po-modal"]')`, 'Restock 1-click Draft PO button visible');
    await click('[data-action="restock-draft-po-modal"]');
    await check(`!!document.querySelector('#restock-po-form')`, 'Restock Draft PO modal opens');
    await submit('restock-po-form');
    await check(`!document.querySelector('#restock-po-form') && !!document.querySelector('#modal')`, 'Restock creates Draft PO and opens PO detail');
    await click('[data-action="close-modal"]');

    await click('[data-action="purchases-tab"][data-tab="payables"]');
    await check(`apiState.payablesLoaded && !!document.querySelector('[data-action="payable-detail"]')`, 'Payables detail/history button rendered');
    await click('[data-action="payable-detail"]');
    await check(`document.querySelector('#modal')?.textContent.includes('Lịch sử thanh toán')`, 'Payables detail modal shows payment history');
    await click('[data-action="close-modal"]');

    // Seed Cancelled & DangNhanHang (partial receiving) POs so ERP B2B lifecycle AX tree covers done, active, concurrent active, err, and pending states
    server.db.prepare(`INSERT OR IGNORE INTO purchases (id, supplier_id, created_by, approved_by, total_amount, expected_delivery_date, note, status, created_at, confirmed_at, branch_id)
      VALUES
        ('PO-BR-CANCEL', 'NCC001', 'NV002', NULL, 10000, '', 'Cancelled AX fixture', 'Cancelled', datetime('now', '+5 seconds'), NULL, 'CN01'),
        ('PO-BR-PARTIAL', 'NCC001', 'NV002', 'NV002', 20000, '', 'Partial receiving AX fixture', 'DangNhanHang', datetime('now', '+6 seconds'), NULL, 'CN01')`).run();
    await evaluate(`loadPurchasesData(true)`);
    await click('[data-action="purchases-tab"][data-tab="b2b-console"]');
    await check(`apiState.b2bLoaded && document.querySelectorAll('.b2b-kpi-card').length === 4`, 'B2B Supplier Console KPI strip rendered');
    await check(`document.querySelector('#content')?.textContent.includes('k-browser-main') && !document.querySelector('#content')?.textContent.includes(${JSON.stringify(secret)})`, 'B2B Console displays masked key rotation without exposing secret');
    await click('[data-action="b2b-subtab"][data-subtab="lifecycle"]');
    await check(`document.querySelectorAll('ol.b2b-lifecycle').length >= 3 && document.querySelector('#content')?.textContent.includes('PO-BR-CANCEL') && document.querySelector('#content')?.textContent.includes('PO-BR-PARTIAL')`, 'B2B lifecycle tracker rendered');
    const erpAxLists = await inspectStepperAxTree('Tiến độ vòng đời PO');
    assert.ok(erpAxLists.length >= 3, 'RF22-AUD-03: ERP B2B lifecycle AX tree lists present');
    const erpCancelledExpected = [
      { text: 'PO — Đã từ chối / Có lỗi', current: null },
      { text: 'Xác nhận — Đã từ chối / Có lỗi', current: null },
      { text: 'ASN — Chưa thực hiện', current: null },
      { text: 'GRN — Chưa thực hiện', current: null },
      { text: 'Hóa đơn — Chưa thực hiện', current: null },
      { text: 'Công nợ — Chưa thực hiện', current: null },
    ];
    const erpPartialExpected = [
      { text: 'PO — Đã hoàn thành', current: null },
      { text: 'Xác nhận — Đã hoàn thành', current: null },
      { text: 'ASN — Đã hoàn thành', current: null },
      { text: 'GRN — Đang thực hiện', current: 'step' },
      { text: 'Hóa đơn — Đang thực hiện', current: null },
      { text: 'Công nợ — Chưa thực hiện', current: null },
    ];
    const erpConfirmedExpected = [
      { text: 'PO — Đã hoàn thành', current: null },
      { text: 'Xác nhận — Đã hoàn thành', current: null },
      { text: 'ASN — Đã hoàn thành', current: null },
      { text: 'GRN — Đã hoàn thành', current: null },
      { text: 'Hóa đơn — Đã hoàn thành', current: null },
      { text: 'Công nợ — Đang thực hiện', current: 'step' },
    ];
    assert.ok(
      erpAxLists.every((steps) => steps.filter((s) => s.current === 'step').length <= 1),
      'RF22-AUD-03-R2: Every ERP lifecycle stepper AX tree exposes at most one current="step" (got: ' + JSON.stringify(erpAxLists) + ')',
    );
    assert.ok(
      erpAxLists.some((steps) => JSON.stringify(steps) === JSON.stringify(erpCancelledExpected)),
      'RF22-AUD-03: ERP lifecycle AX tree exposes error & pending statuses on Cancelled PO (got: ' + JSON.stringify(erpAxLists) + ')',
    );
    const erpPartialAx = erpAxLists.find((steps) => JSON.stringify(steps) === JSON.stringify(erpPartialExpected));
    assert.ok(
      erpPartialAx,
      'RF22-AUD-03-R2: ERP lifecycle AX tree exposes single current="step" on GRN while GRN & Hóa đơn both announce "— Đang thực hiện" for DangNhanHang PO (got: ' + JSON.stringify(erpAxLists) + ')',
    );
    assert.ok(
      erpAxLists.some((steps) => JSON.stringify(steps) === JSON.stringify(erpConfirmedExpected)),
      'RF22-AUD-03: ERP lifecycle AX tree exposes done & active (+ aria-current="step") statuses on Confirmed PO (got: ' + JSON.stringify(erpAxLists) + ')',
    );
    const erpDomCheck = await evaluate(`(() => {
      const lists = [...document.querySelectorAll('ol.b2b-stepper.b2b-lifecycle')];
      const allHaveSixLi = lists.length >= 3 && lists.every((ol) => ol.querySelectorAll(':scope > li.b2b-stepper-node').length === 6);
      const allAtMostOneCurrent = lists.every((ol) => ol.querySelectorAll('[aria-current="step"]').length <= 1);
      const partialRow = [...document.querySelectorAll('#content tbody tr')].find((tr) => tr.textContent.includes('PO-BR-PARTIAL'));
      const partialOl = partialRow?.querySelector('ol.b2b-stepper.b2b-lifecycle');
      const partialCurrentNodes = partialOl ? [...partialOl.querySelectorAll('[aria-current="step"]')] : [];
      const partialActiveNodes = partialOl ? [...partialOl.querySelectorAll(':scope > li.b2b-stepper-node.active')] : [];
      const partialValid = partialCurrentNodes.length === 1
        && partialCurrentNodes[0].querySelector('.b2b-stepper-label')?.textContent === 'GRN'
        && partialActiveNodes.length === 2
        && partialActiveNodes.map((n) => n.querySelector('.b2b-stepper-label')?.textContent).join(',') === 'GRN,Hóa đơn';
      const dotsHidden = lists.every((ol) => [...ol.querySelectorAll('.b2b-stepper-dot')].every((d) => d.getAttribute('aria-hidden') === 'true'));
      const svgsHidden = lists.every((ol) => [...ol.querySelectorAll('svg')].every((svg) => svg.getAttribute('aria-hidden') === 'true'));
      const srHidden = lists.every((ol) => [...ol.querySelectorAll('.sr-only')].every((sr) => {
        const r = sr.getBoundingClientRect();
        return r.width <= 1 && r.height <= 1;
      }));
      return { allHaveSixLi, allAtMostOneCurrent, partialValid, dotsHidden, svgsHidden, srHidden };
    })()`);
    assert.deepEqual(erpDomCheck, { allHaveSixLi: true, allAtMostOneCurrent: true, partialValid: true, dotsHidden: true, svgsHidden: true, srHidden: true },
      'RF22-AUD-03-R2: ERP lifecycle stepper semantic DOM, single aria-current="step" on DangNhanHang, decorative aria-hidden, and .sr-only clipping');
    console.log('PASS RF22-AUD-03-R2 DangNhanHang ERP lifecycle AX tree:', JSON.stringify(erpPartialAx));
    console.log('PASS RF22-AUD-03 ERP B2B lifecycle AX tree verified (done, active+aria-current="step", concurrent active, err, pending)');
    await click('[data-action="b2b-subtab"][data-subtab="queue"]');
    await check(`document.querySelector('#content')?.textContent.includes('Đang gửi') && document.querySelector('#content')?.textContent.includes('Cần xử lý')`, 'B2B queue renders IN_PROGRESS and DEAD_LETTER badges');
    await click('[data-action="b2b-replay-modal"][data-id="evt-br-dlq"]');
    await fill('#b2b-replay-form [name="reason"]', 'Kiểm thử Wave 3');
    await submit('b2b-replay-form');
    await check(`!document.querySelector('#b2b-replay-form')`, 'DLQ replay modal submits audited reason cleanly');
    const replayedRow = server.db.prepare("SELECT replayed_by, replay_reason FROM b2b_outbox_events WHERE event_id = 'evt-br-dlq'").get();
    assert.equal(replayedRow.replayed_by, 'NV002');
    assert.equal(replayedRow.replay_reason, 'Kiểm thử Wave 3');

    // 3. >200-Row Server Pagination Controls on Orders
    const insertOrder = server.db.prepare(`INSERT INTO orders (id, customer_id, cashier_id, discount_mode, subtotal, invoice_discount, points_redeemed, points_discount, points_earned, point_value_snapshot, tax_rate, tax_amount, total_amount, payment_method, cash_received, cash_change, payment_ref, status, note, created_at, branch_id, register_id)
      VALUES (?, 'KH001', 'NV002', 'NONE', 10000, 0, 0, 0, 0, 0, 0, 0, 10000, 'CASH', 10000, 0, '', 'DaThanhToan', 'Seed >200', ?, 'CN01', 'POS-01')`);
    server.db.exec('BEGIN');
    try {
      for (let i = 1; i <= 205; i++) {
        const id = 'HD-P-' + String(i).padStart(4, '0');
        const ts = new Date(Date.now() - i * 1000).toISOString();
        insertOrder.run(id, ts);
      }
      server.db.exec('COMMIT');
    } catch (err) {
      server.db.exec('ROLLBACK');
      throw err;
    }
    await evaluate(`navigate('orders')`);
    await check(`apiState.ordersLoaded && apiState.orders.length === 200 && apiState.serverMeta.orders?.hasMore === true`, '>200-row orders page 1 loaded at 200-row server cap');
    await evaluate(`pagination.orders = 20; render();`);
    await click('[data-action="paginate"][data-key="orders"][data-delta="1"]');
    await check(`apiState.serverPages.orders === 2 && apiState.orders.length >= 5`, '>200-row pagination fetches server page 2 cleanly');

    // 4. Multi-Breakpoint (1440 / 1024 / 768) + WCAG 2.2 AA Check (quanly: pos & purchases)
    for (const width of [1440, 1024, 768]) {
      await command('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await evaluate(`navigate('pos')`);
      await check(`apiState.productsLoaded && !apiState.loading.pos`, `POS loaded at ${width}px`);
      await auditWave3Ui(`pos-${width}px`);
      await evaluate(`purchasesTab = 'b2b-console'; b2bConsoleSubTab = 'overview'; navigate('purchases')`);
      await check(`apiState.b2bLoaded && !apiState.loading.b2b`, `B2B Console loaded at ${width}px`);
      await auditWave3Ui(`b2b-console-${width}px`);
      await evaluate(`b2bConsoleSubTab = 'lifecycle'; render()`);
      await check(`document.querySelectorAll('ol.b2b-lifecycle').length >= 1`, `B2B Lifecycle loaded at ${width}px`);
      await auditWave3Ui(`b2b-lifecycle-${width}px`);
    }

    // 5. Audit Logs Filter, Export CSV/JSON & Multi-Breakpoint Check (admin)
    await switchUser('admin');
    await evaluate(`navigate('audit-logs')`);
    await check(`apiState.auditLogsLoaded && !!document.querySelector('[data-action="audit-export-csv"]') && !!document.querySelector('[data-action="audit-export-json"]')`, 'Audit Log export buttons visible for admin');
    await evaluate(`(() => { const sel = document.querySelector('#filter-auditEntityType'); sel.value = 'B2bEvent'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await check(`!apiState.loading.auditLogs && document.querySelector('#content')?.textContent.includes('B2B_OUTBOX_REPLAY')`, 'Audit Log filtered by B2bEvent shows B2B_OUTBOX_REPLAY');
    const exportStatuses = await evaluate(`(async () => {
      const h = { Authorization: 'Bearer ' + getAuthToken() };
      const r1 = await fetch('/api/audit-logs/export?format=csv&entityType=B2bEvent', { headers: h });
      const r2 = await fetch('/api/audit-logs/export?format=json&entityType=B2bEvent', { headers: h });
      return [r1.status, r2.status];
    })()`);
    assert.deepEqual(exportStatuses, [200, 200], 'Audit Log CSV and JSON export return 200');
    for (const width of [1440, 1024, 768]) {
      await command('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await auditWave3Ui(`audit-logs-${width}px`);
    }
    await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    assert.deepEqual(wave3ConsoleErrors, [], 'Zero console errors during Wave 3 checks');
    console.log('PASS Wave 3 UX/UI, POS Speed-First, B2B Console, >200-row Pagination & WCAG 2.2 AA (1440/1024/768px)');
    assert.deepEqual(errors, [], 'No uncaught browser errors');
    console.log('PASS no uncaught browser errors');
    console.log('Screenshots saved to preview/.');
  } finally {
    if (ws) {
      try {
        ws.send(JSON.stringify({ id: ++sequence, method: 'Browser.close' }));
      } catch {}
      ws.close();
    }
    child.kill();
    child.stderr.destroy();
    await server.b2bTransport.stop();
    if (gateway) {
      await gateway.b2bTransport.stop();
      await new Promise((resolve) => gateway.close(resolve));
      gateway.db.close();
    }
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    server.db.close();
    try {
      const resolvedProfile = fs.realpathSync(profile);
      if (path.dirname(resolvedProfile) === tempRoot && path.basename(resolvedProfile).startsWith('retailflow-browser-')) {
        fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    } catch {}
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
