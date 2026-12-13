'use strict';

// Node 24 bundles Acorn behind this flag. Keep it scoped to the checker.
if (!process.execArgv.includes('--expose-internals')) {
  require('node:child_process').execFileSync(process.execPath, ['--expose-internals', __filename], {
    stdio: 'inherit',
    timeout: 120000,
  });
  return;
}
const { parse } = require('internal/deps/acorn/acorn/dist/acorn');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const queue = 'src/server/b2b/pgQueue.js';
const files = [
  'server.js',
  ...['src/server', 'services/supplier-gateway'].flatMap((root) =>
    fs
      .readdirSync(root, { recursive: true })
      .filter((name) => /\.c?js$/.test(name))
      .map((name) => path.posix.join(root, name.replaceAll('\\', '/'))),
  ),
];
const violations = [];
let claims = 0;
const key = (node) => node?.name ?? node?.value;
const query = (node) =>
  node.type === 'CallExpression' &&
  ['query', 'queryOne', 'queryMany', 'execute'].includes(key(node.callee.property));
function walk(node, visit, parent, ancestors = []) {
  if (!node?.type) return;
  visit(node, parent, ancestors);
  ancestors.push(node);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) for (const child of v) walk(child, visit, node, ancestors);
    else if (v && typeof v === 'object') walk(v, visit, node, ancestors);
  }
  ancestors.pop();
}

const transaction = (node) =>
  node?.type === 'CallExpression' && key(node.callee.property) === 'transaction';
function protectedCall(node) {
  if (!transaction(node)) return false;
  const opts = node.arguments[1];
  if (opts?.type !== 'ObjectExpression') return false;
  const prop = opts.properties.findLast(
    (p) => p.type === 'SpreadElement' || p.computed || key(p.key) === 'savepoint',
  );
  return !prop?.computed && prop?.value?.value === true;
}

// A savepoint only recovers the outer tx after its callback unwinds.
// A catch inside that callback can still see a poisoned connection.
function unsafeRecovery(ancestors) {
  return ancestors.some((node, i) => {
    if (node.type !== 'CatchClause' || !ancestors.slice(0, i).some(transaction)) return false;
    const body = ancestors[i - 1].block.body;
    const expr = body[0]?.expression;
    const rolledBack =
      body.length === 1 && expr?.type === 'AwaitExpression' && protectedCall(expr.argument);
    return !rolledBack && !ancestors.slice(i + 1).some(protectedCall);
  });
}

for (const [body, expected] of [
  ['try { await tx.execute(sql) } catch { await tx.queryOne(sql) }', 1],
  ['try { await tx.transaction(fn,{savepoint:false}) } catch { await tx.query(sql) }', 1],
  ['try { await tx.transaction(fn,{savepoint:true}) } catch { await tx.queryMany(sql) }', 0],
  [
    'try { await tx.execute(sql) } catch { await tx.transaction(t=>t.query(sql),{savepoint:true}) }',
    0,
  ],
  [
    'await tx.transaction(async t=>{try { await t.query(sql) } catch { t.execute(sql) }},{savepoint:true})',
    1,
  ],
]) {
  let count = 0;
  walk(
    parse('db.transaction(async tx=>{' + body + '})', { ecmaVersion: 'latest' }),
    (node, _, path) => {
      if (query(node) && unsafeRecovery(path)) count++;
    },
  );
  assert.equal(count, expected, body);
}

function inspect(file, source) {
  const ast = parse(source, { ecmaVersion: 'latest', locations: true });
  walk(ast, (node, parent, ancestors) => {
    const report = (rule) => violations.push(file + ':' + node.loc.start.line + ' ' + rule);
    const owner = node.callee?.object;
    if (query(node) && unsafeRecovery(ancestors))
      report('query in transaction catch without savepoint');
    if (query(node) && /^pool$/i.test(key(owner?.property) ?? key(owner)))
      report('direct pool query');
    if (node.type === 'CatchClause') {
      let unique = false,
        statement = false;
      walk(node.body, (child) => {
        if (String(child.value) === '23505') unique = true;
        if (query(child)) statement = true;
      });
      if (unique && statement) report('query in unique-violation handler');
    }
    let sql;
    if (node.type === 'Literal' && typeof node.value === 'string') sql = node.value;
    if (node.type === 'TemplateLiteral') sql = node.quasis.map((q) => q.value.raw).join(' ');
    if (/\bSKIP\s+LOCKED\b/i.test(sql)) {
      if (
        file === queue &&
        parent.type === 'VariableDeclarator' &&
        parent.id.name === 'claimSql' &&
        /FROM\s+b2b_outbox_events\b/i.test(sql) &&
        /FOR UPDATE SKIP LOCKED/i.test(sql) &&
        !/\b(product_batches|branch_inventory|products)\b/i.test(sql)
      )
        claims++;
      else report('queue-only lock outside claim');
    }
  });
}

for (const file of files) inspect(file, fs.readFileSync(file, 'utf8'));
assert.deepEqual(violations, []);
assert.equal(claims, 1);
console.log(
  'AST',
  files.length,
  'files: direct pool.query=0, unguarded 23505=0, unguarded transaction catch=0, FEFO SKIP LOCKED=0, queue claims=1',
  queue,
);
