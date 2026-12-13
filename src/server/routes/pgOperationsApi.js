'use strict';

const { createHash } = require('node:crypto');
const { readJsonBody, sendJson } = require('../middleware/rbac');
const { withPgRetry } = require('../dal/pgRetry');
const { withBranchScope } = require('../dal/branchScope');
const { acquireIdempotencyLock } = require('../dal/pgLocks');
const { writeAudit } = require('../dal/pgPosLedger');
const { resolveCheckoutIdempotencyKey } = require('../bll/salesService');
const { runOperation } = require('../bll/pgOperationsService');
const { assertRule } = require('../bll/errors');

const paths = {
  returns: { create: 'RETURN_CREATE', approve: 'RETURN_APPROVE', reject: 'RETURN_APPROVE' },
  'stock-transfers': {
    create: 'INVENTORY_VIEW',
    dispatch: 'INVENTORY_VIEW',
    receive: 'INVENTORY_VIEW',
  },
  grns: { create: 'PURCHASE_CREATE', confirm: 'PURCHASE_APPROVE' },
};

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}

function createPgOperationsApi(adapter, { authorizePg, resolveRegister }, options) {
  function match(method, path) {
    if (method !== 'POST') return;
    const found =
      /^\/api\/(returns|stock-transfers|grns)(?:\/([^/]+)\/(approve|reject|dispatch|receive|confirm))?$/.exec(
        path,
      );
    if (!found) return;
    const [, kind, rawId, op = 'create'] = found;
    const permission = paths[kind][op];
    if (permission) return { kind, op, id: rawId ? decodeURIComponent(rawId) : null, permission };
  }
  async function parse(req) {
    const body = await readJsonBody(req);
    assertRule(
      body && typeof body === 'object' && !Array.isArray(body),
      'Nội dung yêu cầu không hợp lệ.',
      400,
    );
    const { idempotencyKey, ...fields } = body;
    return {
      body: fields,
      key: resolveCheckoutIdempotencyKey(idempotencyKey, req.headers['idempotency-key']),
    };
  }
  async function handle(req, res, payload, route, input) {
    const { branchId } = await adapter.transaction((tx) =>
      authorizePg(tx, req, payload, route.permission),
    );
    const { maxAttempts, lockTimeoutMs } = options.pgRetry ?? {};
    const returned = await withPgRetry(
      adapter,
      { branchScope: { branchId }, maxAttempts, lockTimeoutMs, input },
      async (tx, { body, key }) => {
        const { user, branchId: authorized } = await authorizePg(
          tx,
          req,
          payload,
          route.permission,
        );
        assertRule(
          authorized === branchId,
          'Phạm vi chi nhánh đã thay đổi.',
          403,
          'BRANCH_ACCESS_DENIED',
        );
        const scope = { branchId, actor: user, ...(await resolveRegister(tx, req, branchId)) };
        const operation = key && [route.kind, route.op, route.id, canonical(body)];
        const requestSignature = key && hash([scope.registerId, ...operation]);
        const replayId = key && hash([user.id, branchId, key]);
        if (replayId) {
          await acquireIdempotencyLock(tx, 'operations', replayId);
          // Recognize pre-upgrade receipts even if their register is now inactive.
          const registers = await tx.queryMany('SELECT id FROM registers WHERE branch_id=$1', [
            branchId,
          ]);
          const legacy = (id) => hash([user.id, branchId, id, key]);
          const ids = [replayId, ...registers.map(({ id }) => legacy(id))];
          await tx.queryOne("SELECT set_config('app.legacy_receipts',$1,true)", [JSON.stringify(ids)]);
          const records = await tx.queryMany(
            "SELECT entity_id,after_json FROM audit_logs WHERE action='PG_OP_REPLAY' AND entity_id=ANY($1::text[])",
            [ids],
          );
          if (records.length) {
            const [record] = records;
            const saved = JSON.parse(record.after_json);
            assertRule(
              records.length === 1 &&
                (record.entity_id === replayId
                  ? saved.requestSignature === requestSignature
                  : record.entity_id === legacy(scope.registerId) &&
                    saved.requestSignature === hash(operation)),
              'Nội dung khác giao dịch gốc.',
              409,
              'IDEMPOTENCY_KEY_CONFLICT',
            );
            return { item: saved.item, idempotentReplay: true };
          }
        }
        await tx.queryOne("SELECT set_config('app.authenticated_subject',$1,true)", [user.id]);
        const item = await withBranchScope(scope, () =>
          runOperation(tx, adapter, scope, route, body, options.transport),
        );
        if (replayId)
          await writeAudit(tx, {
            actor: user,
            action: 'PG_OP_REPLAY',
            entityType: 'PostgresOperation',
            entityId: replayId,
            after: { requestSignature, item },
          });
        return { item };
      },
    );
    sendJson(res, route.op === 'create' && !returned.idempotentReplay ? 201 : 200, returned);
  }
  return { match, parse, handle };
}

module.exports = { createPgOperationsApi };
