'use strict';

const { withTransaction } = require('./dbAdapter');

function runSqliteSteps(db, createSteps) {
  return withTransaction(db, () => runSyncSteps(createSteps));
}

function runSyncSteps(createSteps) {
    const steps = createSteps();
    let step = steps.next();
    while (!step.done) step = steps.next(step.value);
    return step.value;
}

async function runPostgresSteps(createSteps) {
  const steps = createSteps();
  let step = steps.next();
  while (!step.done) step = steps.next(await step.value);
  return step.value;
}

module.exports = { runSyncSteps, runSqliteSteps, runPostgresSteps };
