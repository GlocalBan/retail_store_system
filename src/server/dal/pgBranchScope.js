'use strict';

const readScope =
  "SELECT current_setting('app.current_branch_id', true) AS branch, current_setting('app.scope_mode', true) AS mode";
const setScope =
  "SELECT set_config('app.current_branch_id', $1, true), set_config('app.scope_mode', $2, true)";

// Internal capability: global is for trusted maintenance. HTTP callers only supply
// the branch resolved from the authenticated actor and active register.
async function withBranchScope(adapter, { branchId = '', global = false, tx }, operation) {
  if (typeof branchId !== 'string' || (!global && !branchId.trim()))
    throw new Error('Missing branch');
  return adapter.transaction(
    async (scoped) => {
      const previous = tx && (await scoped.queryOne(readScope));
      await scoped.queryOne(setScope, [branchId, global ? 'global' : 'branch']);
      const result = await operation(scoped);
      if (previous) await scoped.queryOne(setScope, [previous.branch ?? '', previous.mode ?? '']);
      return result;
    },
    { tx, savepoint: Boolean(tx) },
  );
}

module.exports = { withBranchScope };
