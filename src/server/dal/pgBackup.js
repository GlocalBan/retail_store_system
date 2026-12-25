'use strict';

const { current, catalogs, upgrade, tables, valid, validate, validateRows, cleanRow } = require('../bll/pgBackupFormat');
const { assertRule, NghiepVuException } = require('../bll/errors');

const documents = [
  ['orders', 'HD', 'order_doc_seq'],
  ['returns', 'TH', 'return_doc_seq'],
  ['stock_transfers', 'STO-', 'transfer_doc_seq'],
  ['purchase_receipts', 'GRN', 'receipt_doc_seq'],
  ['cashier_shifts', 'CA', 'shift_doc_seq'],
  ['supplier_payables', 'CNCC', 'payable_doc_seq'],
];

// Identifiers are restricted to the application schema. No backup-provided SQL names.
function quote(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error('Unexpected schema identifier');
  return '"' + name + '"';
}

const gatewayTables = new Map(
  [
    'gateway_orders',
    'gateway_asns',
    'gateway_invoices',
    'gateway_debit_notes',
    'b2b_inbox_events',
    'b2b_outbox_events',
    'runtime_readiness',
  ].map((name) => [name, name]),
);

async function catalog(tx, migrationTrack) {
  const gateway = migrationTrack === 'gateway';
  const expected = new Map(gateway ? gatewayTables : tables);
  expected.set('b2b_connections', 'b2bConnections');
  const [tableCount, columnCount, forced] = catalogs[current.schemaVersion][migrationTrack || 'erp'];
  const rows = await tx.queryMany(`SELECT r.relname AS tab,a.attname AS name,t.typname AS type,
    a.attnum=ANY(pk.indkey) AS pk,a.attnotnull AS required,r.relrowsecurity AND r.relforcerowsecurity AS forced,
    CASE WHEN a.attidentity <> '' THEN pg_get_serial_sequence(r.oid::regclass::text,a.attname) END AS seq
    FROM pg_class r JOIN pg_attribute a ON r.oid=a.attrelid JOIN pg_type t ON t.oid=a.atttypid
    LEFT JOIN pg_index pk ON pk.indrelid=r.oid AND pk.indisprimary
    WHERE r.relnamespace=current_schema()::regnamespace AND r.relkind='r'
      AND r.relname<>'schema_migrations' AND a.attnum>0 AND NOT a.attisdropped
    ORDER BY r.relname,a.attnum`);
  const nodes = new Map();
  for (const col of rows) {
    if (!expected.has(col.tab)) throw new Error('Unexpected application table');
    if (!nodes.has(col.tab))
      nodes.set(col.tab, {
        table: col.tab,
        key: expected.get(col.tab),
        columns: [],
        parents: new Set(),
      });
    if (
      !migrationTrack &&
      col.tab === 'users' &&
      ['password_hash', 'supervisor_pin_hash'].includes(col.name)
    )
      continue;
    nodes.get(col.tab).columns.push(col);
  }
  const protectedTables = new Set(rows.filter((c) => c.forced).map((c) => c.tab));
  if (
    nodes.size !== tableCount || rows.length !== columnCount || protectedTables.size !== forced
  )
    throw new Error('Unsupported application catalog');
  // Never export or overwrite deployment-specific signing keys.
  if (!migrationTrack) nodes.delete('b2b_connections');
  const edges =
    await tx.queryMany(`SELECT child.relname AS child, parent.relname AS parent FROM pg_constraint c
    JOIN pg_class child ON child.oid=c.conrelid JOIN pg_class parent ON parent.oid=c.confrelid
    WHERE c.contype='f' AND child.relnamespace=current_schema()::regnamespace`);
  for (const { child, parent } of edges) nodes.get(child).parents.add(parent);
  const ordered = [];
  while (nodes.size) {
    const next = [...nodes.values()].find((n) => [...n.parents].every((p) => !nodes.has(p)));
    if (!next) throw new Error('Cyclic application references');
    ordered.push(next);
    nodes.delete(next.table);
  }
  return ordered;
}

async function globalScope(tx) {
  const row = await tx.queryOne(`SELECT current_database() AS db,current_schema() AS schema,
    set_config('app.scope_mode','global',true)`);
  if (row.db !== 'retailflow_erp' || row.schema !== 'retailflow_erp_app')
    throw new Error('Wrong backup database');
}

function project({ name, type, tab }) {
  const col = quote(name);
  if (tab === 'b2b_outbox_events' && name === 'lease_token') return 'NULL::text AS ' + col;
  if (tab === 'b2b_outbox_events' && name === 'lease_owner')
    return "CASE WHEN status='IN_PROGRESS' THEN 'restored:' || event_id END AS " + col;
  if (tab === 'supervisor_overrides' && name === 'token_hash')
    return (
      "CASE WHEN token_hash ~ '^disabled:[0-9a-f]{64}$' THEN token_hash ELSE 'disabled:' || encode(sha256(convert_to(token_hash,'UTF8')),'hex') END AS " +
      col
    );
  return projectValue({ name, type });
}

function projectValue({ name, type }) {
  const col = quote(name);
  // pg's default Date decoder loses microseconds and depends on the host time zone.
  if (type === 'date') return 'to_char(' + col + ",'YYYY-MM-DD') AS " + col;
  if (type === 'timestamptz')
    return 'to_char(' + col + ' AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\') AS ' + col;
  // Project BIGINT as exact decimal text so 64-bit precision never depends on driver decoders.
  if (type === 'int8') return col + '::text AS ' + col;
  return col;
}

async function readSnapshot(tx) {
  await globalScope(tx);
  const schema = await catalog(tx);
  const data = {};
  for (const { table, key, columns } of schema) {
    const order = columns
      .filter((c) => c.pk)
      .map((c) => quote(c.name))
      .join(',');
    const rows = await tx.queryMany(
      'SELECT ' + columns.map(project).join(',') + ' FROM ' + quote(table) + ' ORDER BY ' + order,
    );
    data[key] = rows.map((row) => cleanRow(row, columns));
  }
  return data;
}

function resetParams(sequence, high) {
  const used = high != null && BigInt(high) > 0n;
  return [sequence, used ? String(high) : '1', used];
}

async function resetSequences(tx, schema, documentSequences = documents) {
  const targets = [];
  for (const { table, columns } of schema)
    for (const col of columns)
      if (col.seq) {
        const seq = col.seq.split('.').at(-1);
        const { high } = await tx.queryOne(
          'SELECT max(' + quote(col.name) + ')::text AS high FROM ' + quote(table),
        );
        targets.push(resetParams(seq, high));
      }
  for (const [table, prefix, sequence] of documentSequences) {
    const { high } = await tx.queryOne(
      'SELECT max(substring(id from $1)::bigint)::text AS high FROM ' + quote(table),
      ['^' + prefix + '([0-9]+)$'],
    );
    targets.push(resetParams(sequence, high));
  }
  const actual = await tx.queryMany(
    'SELECT sequencename FROM pg_sequences WHERE schemaname=current_schema()',
  );
  const names = new Set(targets.map(([name]) => name));
  if (names.size !== actual.length || actual.some((row) => !names.has(row.sequencename)))
    throw new Error('Unmapped PostgreSQL sequence');
  for (const params of targets) {
    // Plain setval survives rollback. RESTART first gives this transaction a
    // private sequence file and locks nextval until COMMIT or ROLLBACK.
    await tx.execute('ALTER SEQUENCE ' + quote(params[0]) + ' RESTART WITH 1');
    await tx.queryOne('SELECT setval($1::regclass,$2::bigint,$3::boolean)', params);
  }
  return {
    identities: targets.length - documentSequences.length,
    documents: documentSequences.length,
  };
}

async function insertTable(tx, { table, columns }, rows) {
  const fields = columns.map((c) => quote(c.name));
  const names = fields.join(',');
  let sql =
    'INSERT INTO ' +
    quote(table) +
    ' (' +
    names +
    ') SELECT ' +
    names +
    ' FROM jsonb_populate_recordset(NULL::' +
    quote(table) +
    ',$1::jsonb)';
  if (table === 'users' && !columns.some((c) => c.name === 'password_hash')) {
    // A historical stub cannot inherit another account's access or credentials.
    const select = columns.map(({ name }) => {
      if (name === 'status')
        return "CASE WHEN old.id IS NULL OR old.status='LOCKED' THEN 'LOCKED' ELSE src.status END";
      if (name === 'token_version') return 'greatest(src.token_version,old.token_version)';
      if (name === 'must_change_password')
        return 'src.must_change_password OR coalesce(old.must_change_password,true)';
      return 'src.' + quote(name);
    });
    sql =
      'INSERT INTO users (' +
      names +
      ',password_hash,supervisor_pin_hash) SELECT ' +
      select.join(',') +
      `,coalesce(old.password_hash,'!locked'),old.supervisor_pin_hash
      FROM jsonb_populate_recordset(NULL::users,$1::jsonb) src
      LEFT JOIN rf_restore_credentials old ON old.id=src.id AND old.username=src.username
        AND old.role_code=src.role_code AND old.branch_id=src.branch_id AND old.is_hq=src.is_hq
        AND old.supplier_id IS NOT DISTINCT FROM src.supplier_id`;
  }
  for (let start = 0; start < rows.length; start += 500) {
    const batch = rows.slice(start, start + 500);
    const result = await tx.execute(sql, [JSON.stringify(batch)]);
    valid(result.rowCount === batch.length, 'INVALID_BACKUP_ROW');
  }
}

async function verifyLedgers(tx, adminId) {
  valid(
    await tx.queryOne(
      `SELECT 1 FROM users u JOIN role_permissions rp ON rp.role_code=u.role_code
    WHERE u.id=$1 AND u.status='ACTIVE' AND u.role_code='ADMIN' AND rp.permission_code='BACKUP_MANAGE'`,
      [adminId],
    ),
    'INVALID_BACKUP_ADMIN',
  );
  const drift =
    await tx.queryOne(`SELECT 1 FROM orders o LEFT JOIN order_payments p ON p.order_id=o.id
    WHERE o.status<>'DaHuy' GROUP BY o.id HAVING count(p.id)=0 OR sum(p.amount)<>o.total_amount
    UNION ALL SELECT 1 FROM purchase_receipts r JOIN purchases p ON p.id=r.purchase_id
      WHERE r.branch_id<>p.branch_id OR r.supplier_id<>p.supplier_id
    UNION ALL SELECT 1 FROM supplier_payables a JOIN purchases p ON p.id=a.purchase_id
      WHERE a.branch_id<>p.branch_id OR a.supplier_id<>p.supplier_id OR a.balance_amount<>greatest(a.total_amount-a.paid_amount,0)
    UNION ALL SELECT 1 FROM b2b_purchase_terms t JOIN purchases p ON p.id=t.purchase_id WHERE t.branch_id<>p.branch_id
    UNION ALL SELECT 1 FROM purchase_asns a JOIN b2b_purchase_terms t USING(purchase_id)
      WHERE (a.branch_id,a.partner_id)<>(t.branch_id,t.partner_id)
    UNION ALL SELECT 1 FROM supplier_invoices i JOIN purchase_asns a ON i.asn_id=a.id
      WHERE (i.branch_id,i.partner_id)<>(a.branch_id,a.partner_id)
    UNION ALL SELECT 1 FROM b2b_outbox_events e WHERE e.event_id IS DISTINCT FROM e.raw_body::jsonb->>'eventId'
      OR e.branch_id IS DISTINCT FROM e.raw_body::jsonb#>>'{payload,branchId}'
      OR e.partner_id IS DISTINCT FROM e.raw_body::jsonb->>'partnerId'
      OR e.correlation_id IS DISTINCT FROM e.raw_body::jsonb->>'correlationId'
    UNION ALL SELECT 1 FROM stock_movements
      WHERE stock_before < 0 OR stock_after < 0
         OR stock_before::numeric + delta::numeric <> stock_after::numeric
    UNION ALL SELECT 1 FROM products
      WHERE stock_qty < 0 OR damaged_stock_qty < 0 OR sale_price < 0 OR cost_price < 0
    UNION ALL SELECT 1 FROM branch_inventory
      WHERE stock_qty < 0 OR damaged_stock_qty < 0 OR cost_price < 0
    UNION ALL SELECT 1 FROM product_batches
      WHERE initial_qty < 0 OR qty_remaining < 0 OR unit_cost < 0
    UNION ALL SELECT 1 FROM customers
      WHERE loyalty_points < 0
    LIMIT 1`);
  valid(!drift, 'INVALID_BACKUP_INVARIANT');
}

async function restore(tx, snapshot, authorize) {
  validate(snapshot);
  const data = upgrade(snapshot);
  await globalScope(tx);
  // Stop new claims in every process. Never hold this lock while doing HTTP.
  await tx.execute(
    'LOCK TABLE ' +
      [...tables.keys()].sort().map(quote).join(',') +
      ' IN ACCESS EXCLUSIVE MODE NOWAIT',
  );
  const actor = await authorize(tx);
  const schema = await catalog(tx);
  validateRows(schema, data);
  const busy = await tx.queryOne(
    "SELECT 1 FROM b2b_outbox_events WHERE status='IN_PROGRESS' AND lease_expires_at>now() LIMIT 1",
  );
  assertRule(!busy, 'Đang gửi chứng từ B2B. Hãy thử lại sau.', 409, 'B2B_DELIVERY_ACTIVE');
  // The application role has no TEMP grant. Create and drop this private
  // relation within the same transaction. No credentials enter the payload.
  await tx.execute(`CREATE TABLE rf_restore_credentials AS SELECT id,username,role_code,branch_id,is_hq,
    supplier_id,status,token_version,must_change_password,password_hash,supervisor_pin_hash FROM users`);
  // Replace the complete FK graph together. Keep all append-only triggers
  // enabled and refuse to cascade into anything outside this manifest.
  await tx.execute(
    'TRUNCATE TABLE ' +
      [...schema]
        .reverse()
        .map((d) => quote(d.table))
        .join(',') +
      ' CONTINUE IDENTITY RESTRICT',
  );
  for (const def of schema) await insertTable(tx, def, data[def.key]);
  await tx.execute('DROP TABLE rf_restore_credentials');
  await verifyLedgers(tx, actor.id);
  await resetSequences(tx, schema);
}

function translateError(error) {
  if (error instanceof NghiepVuException) return error;
  if (error.code === '55P03')
    return new NghiepVuException('Hệ thống đang bận.', 409, 'RESTORE_BUSY');
  if (/^(22|23)/.test(error.code))
    return new NghiepVuException(
      'Dữ liệu phục hồi không hợp lệ.',
      400,
      error.code === '23503' ? 'INVALID_BACKUP_FK' : 'INVALID_BACKUP_ROW',
    );
  // Do not log input rows or database driver details.
  return new NghiepVuException('Không thể hoàn tất thao tác sao lưu.', 500, 'BACKUP_FAILED');
}

module.exports = {
  readSnapshot,
  restore,
  translateError,
  resetParams,
  documents,
  catalog,
  quote,
  projectValue,
  insertTable,
  resetSequences,
};
