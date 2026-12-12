'use strict';

const { transportConfig, WEBHOOK_PATH } = require('../b2b/protocol');
const { PgTransport } = require('../b2b/pgTransport');
const { ErpB2bService } = require('../b2b/erp');
const { pgStatements, pgTradeRepositories, lockPurchase } = require('../b2b/pgErpRepository');
const { withBranchScope } = require('../dal/pgBranchScope');
const { acquireIdempotencyLock } = require('../dal/pgLocks');
const { runPostgresSteps } = require('../dal/transactionSteps');
const { WarehouseService } = require('../bll/warehouseService');
const { NotFoundException, assertRule } = require('../bll/errors');
const { readJsonBody, sendJson } = require('../middleware/rbac');

class TradeWarehouse extends WarehouseService {
  runPurchaseSteps(steps) {
    return runPostgresSteps(steps);
  }
  runOpsTransaction(steps) {
    return runPostgresSteps(steps);
  }
}

function match(method, path) {
  if (method === 'POST' && path === WEBHOOK_PATH) return { op: 'webhook' };
  if (method === 'GET' && path === '/api/b2b/outbox')
    return { op: 'list', permission: 'PURCHASE_CREATE' };
  const replay = /^\/api\/b2b\/outbox\/([^/]+)\/replay$/.exec(path);
  if (method === 'POST' && replay)
    return { op: 'replay', permission: 'PURCHASE_APPROVE', id: replay[1] };
  const terms = /^\/api\/b2b\/suppliers\/([^/]+)\/terms$/.exec(path);
  if (terms && ['GET', 'PUT'].includes(method))
    return {
      op: method === 'GET' ? 'terms' : 'configure',
      permission: 'SUPPLIER_MANAGE',
      id: terms[1],
    };
  const po = /^\/api\/purchases\/([^/]+)(?:\/(send|agree|counter|cancel))?$/.exec(path);
  if (method === 'POST' && path === '/api/purchases')
    return { op: 'create', permission: 'PURCHASE_CREATE' };
  if (po && method === (po[2] ? 'POST' : 'GET'))
    return {
      id: po[1],
      op: po[2] || 'detail',
      permission: ['agree', 'cancel'].includes(po[2]) ? 'PURCHASE_APPROVE' : 'PURCHASE_CREATE',
    };
}

function createPgB2bApi(adapter, { authorizePg, resolveRegister }, options) {
  const config = transportConfig(
    'retailflow-erp',
    options.b2b ?? {
      partnerId: process.env.B2B_PARTNER_ID,
      secret: process.env.B2B_WEBHOOK_SECRET,
      url: process.env.B2B_GATEWAY_URL,
      intervalMs: process.env.B2B_POLL_MS,
      retryMs: process.env.B2B_RETRY_MS,
    },
  );
  const transport = new PgTransport(
    adapter,
    config,
    async (event, tx) => {
      const { branchId, purchaseId } = event.payload;
      await lockPurchase(tx, branchId, purchaseId);
      const { b2b } = services(tx, branchId);
      await b2b.applyEvent(event);
    },
    options.b2bRuntime,
  );

  function services(tx, branchId) {
    const repos = pgTradeRepositories(adapter, tx, branchId);
    const b2b = new ErpB2bService(pgStatements(tx), repos, transport);
    const warehouse = new TradeWarehouse(tx, repos, b2b);
    b2b.warehouse = warehouse;
    return { repos, b2b, warehouse };
  }

  async function handle(req, res, payload, { op, permission, id }) {
    if (op === 'webhook') return sendJson(res, 200, await transport.receive(req));
    const body = req.method !== 'GET' && op !== 'replay' ? await readJsonBody(req) : {};
    assertRule(
      body && typeof body === 'object' && !Array.isArray(body),
      'Dữ liệu không hợp lệ.',
      400,
    );
    const result = await adapter.transaction(async (outer) => {
      if (req.method === 'GET')
        await outer.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const { user, branchId } = await authorizePg(outer, req, payload, permission);
      return withBranchScope(adapter, { tx: outer, branchId }, async (tx) => {
        await resolveRegister(tx, req, branchId);
        await tx.queryOne("SELECT set_config('app.authenticated_subject',$1,true)", [user.id]);
        const { repos, b2b, warehouse } = services(tx, branchId);
        if (op === 'list') return { items: await transport.list(branchId, tx) };
        if (op === 'replay') {
          await transport.replay(id, branchId, tx);
          await repos.auditLogs.append({
            actor: user,
            action: 'B2B_OUTBOX_REPLAY',
            entityType: 'B2bEvent',
            entityId: id,
          });
          return { ok: true };
        }
        if (op === 'terms') return { item: await b2b.supplierSettings(id) };
        if (op === 'configure') {
          await acquireIdempotencyLock(tx, 'supplier-terms', 'configuration');
          return { item: await b2b.configureSupplier(user, id, body) };
        }
        if (op === 'create') return { item: await warehouse.createPurchase(user, body) };
        if (op === 'detail') {
          const po = await repos.purchases.findById(id);
          if (!po) throw new NotFoundException();
          return { item: await warehouse._hydratePurchaseDetail(po) };
        }
        await lockPurchase(tx, branchId, id);
        if (op === 'cancel') return { item: await warehouse.cancelPurchase(user, id, body.reason) };
        const method = {
          send: 'sendPurchaseToSupplier',
          agree: 'agreePurchase',
          counter: 'counterPurchase',
        }[op];
        return { item: await warehouse[method](user, id, body) };
      });
    });
    sendJson(res, op === 'create' ? 201 : 200, result);
  }

  return { match, handle, transport };
}

module.exports = { createPgB2bApi };
