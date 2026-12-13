'use strict';
const { readPage } = require('../bll/pagination');

const { sendJson, readJsonBody } = require('../middleware/rbac');
const { withPgRetry } = require('../dal/pgRetry');
const { withBranchScope } = require('../dal/branchScope');
const { resolveCheckoutIdempotencyKey } = require('../bll/salesService');
const { assertRule } = require('../bll/errors');
const { checkout } = require('../bll/pgCheckoutService');
const { PgPosControl } = require('../bll/pgPosControl');
const { manageShift } = require('../bll/pgShiftService');
const { writeAudit } = require('../dal/pgPosLedger');

const routes = new Map([
  ['POST /api/pos/checkout', 'checkout'],
  ['POST /api/orders', 'checkout'],
  ['POST /api/pos/offline-reconcile', 'reconcile'],
  ['POST /api/promotions/validate', 'promotion'],
  ['POST /api/vouchers/validate', 'voucher'],
  ['POST /api/shifts/open', 'open'],
  ['GET /api/shifts/current', 'current'],
  ['GET /api/shifts', 'list'],
  ['POST /api/auth/supervisor-override', 'override'],
  ['PUT /api/auth/supervisor-pin', 'pin'],
]);

function createPgPosApi(adapter, { authorizePg, resolveRegister }, options) {
  const attempts = new Map();
  function match(method, path) {
    const close = method === 'POST' && /^\/api\/shifts\/([^/]+)\/(close|movements)$/.exec(path);
    const op = close ? close[2] : routes.get(method + ' ' + path);
    if (op) return { op, id: close ? decodeURIComponent(close[1]) : null };
  }
  async function parse(req, { op }, url) {
    const data =
      req.method === 'GET' ? Object.fromEntries(url.searchParams) : await readJsonBody(req);
    if (op === 'list') Object.assign(data, readPage(url.searchParams, 30));
    const body = op === 'reconcile' ? data?.checkout : data;
    assertRule(
      body && typeof body === 'object' && !Array.isArray(body),
      'Nội dung yêu cầu không hợp lệ.',
      400,
    );
    const key = ['checkout', 'reconcile'].includes(op)
      ? resolveCheckoutIdempotencyKey(body.idempotencyKey, req.headers['idempotency-key'])
      : null;
    return { body, key, approval: data?.approval };
  }
  async function handle(req, res, payload, { op, id }, input) {
    const shifts = ['open', 'close', 'list', 'current', 'movements'].includes(op);
    const permission = shifts ? 'SHIFT_MANAGE' : 'POS_SELL';
    // Discover the actor's default branch before binding any write scope. Recheck
    // identity, permission, branch and register inside every transaction attempt.
    const { branchId } = await adapter.transaction((tx) =>
      authorizePg(tx, req, payload, permission),
    );
    const { lockTimeoutMs, maxAttempts } = options.pgRetry ?? {};
    const config = { branchScope: { branchId }, input, lockTimeoutMs, maxAttempts };
    const pinAttempt = { counted: false };
    let result;
    try {
      result = await withPgRetry(adapter, config, async (tx, fresh) => {
        const {
          user,
          permissions,
          branchId: authorized,
        } = await authorizePg(tx, req, payload, permission);
        assertRule(
          authorized === branchId,
          'Phạm vi chi nhánh đã thay đổi.',
          403,
          'BRANCH_ACCESS_DENIED',
        );
        const scope = { actor: user, branchId, ...(await resolveRegister(tx, req, branchId)) };
        assertRule(
          !(Number(fresh.body.redeemPoints ?? fresh.body.pointsRedeemed) > 0) ||
            permissions.includes('LOYALTY_VIEW'),
          'Bạn không có quyền quy đổi điểm.',
          403,
          'FORBIDDEN',
        );
        await tx.queryOne("SELECT set_config('app.authenticated_subject',$1,true)", [user.id]);
        const control = new PgPosControl(tx, adapter, scope, attempts, pinAttempt);
        return withBranchScope(scope, async () => {
          if (op === 'pin') {
            await control.setPin(user, fresh.body);
            return { ok: true };
          }
          if (op === 'override') {
            try {
              return await control.issueOverride(user, fresh.body);
            } catch (e) {
              if (e.code === 'SUPERVISOR_PIN_INVALID') return { denial: e };
              throw e;
            }
          }
          return shifts
            ? manageShift(tx, scope, op, fresh.body, id, control)
            : checkout(tx, adapter, scope, op, fresh, control);
        });
      });
    } catch (e) {
      if (e.auditDenial)
        await withPgRetry(adapter, { branchScope: { branchId } }, (tx) =>
          writeAudit(tx, e.auditDenial),
        );
      throw e;
    }
    if (result.denial) throw result.denial;
    const created =
      ['checkout', 'reconcile', 'open', 'override', 'movements'].includes(op) &&
      !result.idempotentReplay;
    sendJson(res, created ? 201 : 200, result);
  }
  return { match, parse, handle };
}

module.exports = { createPgPosApi };
