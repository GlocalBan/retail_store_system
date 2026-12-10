'use strict';

const retryable = new Set(['55P03', '40001', '40P01']);
class PgBusyError extends Error {}

async function withPgRetry(adapter, { branchScope, maxAttempts = 3, lockTimeoutMs = 1000, input }, fn) {
  if (adapter.engine !== 'postgres' || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1)
    throw new TypeError('Invalid PostgreSQL retry configuration');
  const { branchId = '', global = false } = branchScope;
  if (typeof branchId !== 'string' || typeof global !== 'boolean' || (!global && !branchId.trim()))
    throw new TypeError('Missing branch scope');
  const snapshot = structuredClone(input);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await adapter.transaction(async tx => {
        await tx.queryOne("SELECT set_config('app.current_branch_id',$1,true), set_config('app.scope_mode',$2,true)",
          [branchId, global ? 'global' : 'branch']);
        return fn(tx, structuredClone(snapshot));
      }, { lockTimeoutMs });
    } catch (error) {
      if (!retryable.has(error.code)) throw error;
      if (attempt === maxAttempts) throw new PgBusyError('PostgreSQL contention', { cause: error });
    }
  }
}

module.exports = { withPgRetry, PgBusyError };
