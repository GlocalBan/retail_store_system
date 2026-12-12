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
function walk(node, visit, parent) {
  if (!node?.type) return;
  visit(node, parent);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) for (const child of v) walk(child, visit, node);
    else if (v && typeof v === 'object') walk(v, visit, node);
  }
}

function inspect(file, source) {
  const ast = parse(source, { ecmaVersion: 'latest', locations: true });
  walk(ast, (node, parent) => {
    const report = (rule) => violations.push(file + ':' + node.loc.start.line + ' ' + rule);
    const owner = node.callee?.object;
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
  'files: direct pool.query=0, unguarded 23505=0, FEFO SKIP LOCKED=0, queue claims=1',
  queue,
);
