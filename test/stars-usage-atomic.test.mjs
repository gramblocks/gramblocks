import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { createFakeBotApi } from './fixtures/stars-sdk-duck.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REGISTRY_DIR = path.join(REPO_ROOT, 'registry');

const TABLE_META = Symbol('atomic.table');
const COLUMN_META = Symbol('atomic.column');
const SQL_EXPR = Symbol('atomic.sql');

function createColumnBuilder(name, sqlType) {
  const meta = {
    name,
    key: name,
    sqlType,
    tableName: null,
    isPrimaryKey: false,
    autoIncrement: false,
    isNotNull: false,
    hasDefault: false,
    defaultValue: undefined,
    isUnique: false,
  };
  const col = {
    [COLUMN_META]: meta,
    primaryKey(opts = {}) {
      meta.isPrimaryKey = true;
      meta.autoIncrement = Boolean(opts.autoIncrement);
      return col;
    },
    notNull() {
      meta.isNotNull = true;
      return col;
    },
    default(value) {
      meta.hasDefault = true;
      meta.defaultValue = value;
      return col;
    },
    unique() {
      meta.isUnique = true;
      return col;
    },
  };
  return col;
}

function index(name) {
  return {
    name,
    unique: false,
    columns: [],
    on(...columns) {
      this.columns = columns;
      return this;
    },
  };
}

function uniqueIndex(name) {
  const idx = index(name);
  idx.unique = true;
  return idx;
}

function table(tableName, shape, extraConfig) {
  const columns = [];
  const keyToCol = new Map();
  const colNameToKey = new Map();
  const tableObj = {};

  for (const [key, col] of Object.entries(shape)) {
    const meta = col[COLUMN_META];
    meta.key = key;
    meta.tableName = tableName;
    columns.push(meta);
    keyToCol.set(key, meta);
    colNameToKey.set(meta.name, key);
    tableObj[key] = col;
  }

  const extrasRaw = typeof extraConfig === 'function' ? extraConfig(tableObj) : [];
  const indexes = Array.isArray(extrasRaw) ? extrasRaw : Object.values(extrasRaw || {});

  tableObj[TABLE_META] = {
    tableName,
    columns,
    keyToCol,
    colNameToKey,
    indexes,
  };
  return tableObj;
}

function sql(strings, ...values) {
  return { [SQL_EXPR]: true, strings, values };
}

const eq = (col, val) => ({ op: 'eq', col, val });
const ne = (col, val) => ({ op: 'ne', col, val });
const lt = (col, val) => ({ op: 'lt', col, val });
const lte = (col, val) => ({ op: 'lte', col, val });
const gt = (col, val) => ({ op: 'gt', col, val });
const gte = (col, val) => ({ op: 'gte', col, val });
const isNull = (col) => ({ op: 'isNull', col });
const isNotNull = (col) => ({ op: 'isNotNull', col });
const inArray = (col, vals) => ({ op: 'inArray', col, vals });
const and = (...conds) => ({ op: 'and', conds: conds.filter(Boolean) });
const or = (...conds) => ({ op: 'or', conds: conds.filter(Boolean) });
const desc = (col) => ({ dir: 'DESC', col });
const asc = (col) => ({ dir: 'ASC', col });

function quoteIdent(ident) {
  return `"${String(ident).replaceAll('"', '""')}"`;
}

function getColumnMeta(col) {
  if (!col || !col[COLUMN_META]) throw new Error('Expected sdk/db column');
  return col[COLUMN_META];
}

function getTableMeta(tableDef) {
  if (!tableDef || !tableDef[TABLE_META]) throw new Error('Expected sdk/db table');
  return tableDef[TABLE_META];
}

function compileSqlExpr(expr, params, { qualifyTable = false } = {}) {
  let out = '';
  for (let i = 0; i < expr.strings.length; i += 1) {
    out += expr.strings[i];
    if (i < expr.values.length) {
      const v = expr.values[i];
      if (v && v[COLUMN_META]) {
        const meta = v[COLUMN_META];
        out += qualifyTable && meta.tableName
          ? `${quoteIdent(meta.tableName)}.${quoteIdent(meta.name)}`
          : quoteIdent(meta.name);
      } else if (v && v[SQL_EXPR]) {
        out += compileSqlExpr(v, params, { qualifyTable });
      } else {
        out += '?';
        params.push(v === undefined ? null : v);
      }
    }
  }
  return out;
}

function compileCondition(cond, params, { qualifyTable = false } = {}) {
  if (!cond) return '1 = 1';
  if (cond[SQL_EXPR]) return compileSqlExpr(cond, params, { qualifyTable });
  const colRef = (c) => {
    const meta = getColumnMeta(c);
    return qualifyTable && meta.tableName
      ? `${quoteIdent(meta.tableName)}.${quoteIdent(meta.name)}`
      : quoteIdent(meta.name);
  };
  switch (cond.op) {
    case 'eq':
      if (cond.val === null) return `${colRef(cond.col)} IS NULL`;
      params.push(cond.val);
      return `${colRef(cond.col)} = ?`;
    case 'ne':
      if (cond.val === null) return `${colRef(cond.col)} IS NOT NULL`;
      params.push(cond.val);
      return `${colRef(cond.col)} != ?`;
    case 'lt':
      params.push(cond.val);
      return `${colRef(cond.col)} < ?`;
    case 'lte':
      params.push(cond.val);
      return `${colRef(cond.col)} <= ?`;
    case 'gt':
      params.push(cond.val);
      return `${colRef(cond.col)} > ?`;
    case 'gte':
      params.push(cond.val);
      return `${colRef(cond.col)} >= ?`;
    case 'isNull':
      return `${colRef(cond.col)} IS NULL`;
    case 'isNotNull':
      return `${colRef(cond.col)} IS NOT NULL`;
    case 'inArray': {
      if (!Array.isArray(cond.vals) || cond.vals.length === 0) return '1 = 0';
      const placeholders = cond.vals.map((v) => {
        params.push(v);
        return '?';
      });
      return `${colRef(cond.col)} IN (${placeholders.join(', ')})`;
    }
    case 'and':
      return cond.conds.length === 0
        ? '1 = 1'
        : `(${cond.conds.map((c) => compileCondition(c, params, { qualifyTable })).join(' AND ')})`;
    case 'or':
      return cond.conds.length === 0
        ? '1 = 0'
        : `(${cond.conds.map((c) => compileCondition(c, params, { qualifyTable })).join(' OR ')})`;
    default:
      throw new Error(`Unsupported operator: ${String(cond.op)}`);
  }
}

function mapRowFromDb(tableMeta, row) {
  if (!row) return undefined;
  const mapped = {};
  for (const col of tableMeta.columns) {
    if (Object.prototype.hasOwnProperty.call(row, col.name)) {
      mapped[col.key] = row[col.name];
    }
  }
  return mapped;
}

function createAtomicSqliteHarness(sqliteDb = new DatabaseSync(':memory:')) {
  sqliteDb.exec('PRAGMA foreign_keys = OFF;');
  let beforeWriteHook = null;
  let afterWriteHook = null;

  function compileRaw(query, rawParams) {
    if (query && query[SQL_EXPR]) {
      const params = [];
      const text = compileSqlExpr(query, params);
      return { text, params };
    }
    if (typeof query === 'string') {
      return { text: query, params: rawParams === undefined ? [] : [rawParams] };
    }
    throw new TypeError('Expected sql`...` or SQL string');
  }

  const db = {
    async run(query, rawParams) {
      const { text, params } = compileRaw(query, rawParams);
      if (typeof beforeWriteHook === 'function') {
        beforeWriteHook(text, params);
      }
      const stmt = sqliteDb.prepare(text);
      let result;
      if (stmt.columns().length > 0) {
        const rows = stmt.all(...params).map((r) => ({ ...r }));
        result = {
          rowsAffected: rows.length,
          lastInsertRowid: rows.length > 0 && rows[0].id !== undefined ? Number(rows[0].id) : 0,
          rows,
        };
      } else {
        const info = stmt.run(...params);
        result = {
          rowsAffected: Number(info.changes ?? 0),
          lastInsertRowid: Number(info.lastInsertRowid ?? 0),
          rows: [],
        };
      }
      if (typeof afterWriteHook === 'function') {
        afterWriteHook(text, params, result);
      }
      return result;
    },

    async get(query, rawParams) {
      const { text, params } = compileRaw(query, rawParams);
      const row = sqliteDb.prepare(text).get(...params);
      return row ? { ...row } : undefined;
    },

    async all(query, rawParams) {
      const { text, params } = compileRaw(query, rawParams);
      return sqliteDb
        .prepare(text)
        .all(...params)
        .map((r) => ({ ...r }));
    },

    select() {
      let fromMeta = null;
      let whereCond = null;
      let orderList = [];
      let limitVal = null;
      let offsetVal = null;

      function compileSelect() {
        const params = [];
        let query = `SELECT * FROM ${quoteIdent(fromMeta.tableName)}`;
        if (whereCond) query += ` WHERE ${compileCondition(whereCond, params)}`;
        if (orderList.length > 0) {
          query += ` ORDER BY ${orderList
            .map((o) => `${quoteIdent(getColumnMeta(o.col).name)} ${o.dir}`)
            .join(', ')}`;
        }
        if (limitVal !== null) {
          query += ' LIMIT ?';
          params.push(limitVal);
        }
        if (offsetVal !== null) {
          query += ' OFFSET ?';
          params.push(offsetVal);
        }
        return { query, params };
      }

      const builder = {
        from(tableDef) {
          fromMeta = getTableMeta(tableDef);
          return builder;
        },
        where(cond) {
          whereCond = cond;
          return builder;
        },
        orderBy(...orders) {
          orderList = orders.filter(Boolean);
          return builder;
        },
        limit(n) {
          limitVal = n;
          return builder;
        },
        offset(n) {
          offsetVal = n;
          return builder;
        },
        async all() {
          const { query, params } = compileSelect();
          return sqliteDb.prepare(query).all(...params).map((r) => mapRowFromDb(fromMeta, r));
        },
        async get() {
          const { query, params } = compileSelect();
          return mapRowFromDb(fromMeta, sqliteDb.prepare(query).get(...params));
        },
      };
      return builder;
    },

    insert(tableDef) {
      const meta = getTableMeta(tableDef);
      let rowValues = null;
      let conflictMode = null;
      let conflictTarget = null;
      let conflictSet = null;
      let conflictSetWhere = null;
      let wantReturning = false;

      const builder = {
        values(obj) {
          rowValues = obj;
          return builder;
        },
        onConflictDoNothing() {
          conflictMode = 'nothing';
          return builder;
        },
        onConflictDoUpdate({ target, set, setWhere }) {
          conflictMode = 'update';
          conflictTarget = Array.isArray(target) ? target : [target];
          conflictSet = set;
          conflictSetWhere = setWhere || null;
          return builder;
        },
        returning() {
          wantReturning = true;
          return builder;
        },
        async run() {
          const cols = [];
          const placeholders = [];
          const params = [];
          for (const col of meta.columns) {
            if (Object.prototype.hasOwnProperty.call(rowValues, col.key) && rowValues[col.key] !== undefined) {
              cols.push(quoteIdent(col.name));
              const v = rowValues[col.key];
              if (v && v[SQL_EXPR]) {
                placeholders.push(compileSqlExpr(v, params));
              } else {
                placeholders.push('?');
                params.push(v);
              }
            }
          }
          let query = `INSERT INTO ${quoteIdent(meta.tableName)} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`;
          if (conflictMode === 'nothing') {
            query += ' ON CONFLICT DO NOTHING';
          } else if (conflictMode === 'update') {
            const targets = conflictTarget.map((c) => quoteIdent(getColumnMeta(c).name)).join(', ');
            const setParts = [];
            for (const [k, v] of Object.entries(conflictSet)) {
              const colMeta = meta.keyToCol.get(k);
              if (v && v[SQL_EXPR]) {
                setParts.push(`${quoteIdent(colMeta.name)} = ${compileSqlExpr(v, params, { qualifyTable: true })}`);
              } else {
                setParts.push(`${quoteIdent(colMeta.name)} = ?`);
                params.push(v === undefined ? null : v);
              }
            }
            query += ` ON CONFLICT (${targets}) DO UPDATE SET ${setParts.join(', ')}`;
            if (conflictSetWhere) {
              query += ` WHERE ${compileCondition(conflictSetWhere, params, { qualifyTable: true })}`;
            }
          }
          if (wantReturning) {
            query += ' RETURNING *';
            if (typeof beforeWriteHook === 'function') beforeWriteHook(query, params);
            const rows = sqliteDb.prepare(query).all(...params);
            if (typeof afterWriteHook === 'function') afterWriteHook(query, params, rows);
            return rows.map((r) => mapRowFromDb(meta, r));
          }
          if (typeof beforeWriteHook === 'function') beforeWriteHook(query, params);
          const info = sqliteDb.prepare(query).run(...params);
          if (typeof afterWriteHook === 'function') afterWriteHook(query, params, info);
          return info;
        },
      };
      return builder;
    },

    update(tableDef) {
      const meta = getTableMeta(tableDef);
      let setValues = null;
      let whereCond = null;
      let wantReturning = false;

      const builder = {
        set(obj) {
          setValues = obj;
          return builder;
        },
        where(cond) {
          whereCond = cond;
          return builder;
        },
        returning() {
          wantReturning = true;
          return builder;
        },
        async run() {
          const params = [];
          const setParts = [];
          for (const [k, v] of Object.entries(setValues)) {
            if (v === undefined) continue;
            const colMeta = meta.keyToCol.get(k);
            if (v && v[SQL_EXPR]) {
              setParts.push(`${quoteIdent(colMeta.name)} = ${compileSqlExpr(v, params)}`);
            } else {
              setParts.push(`${quoteIdent(colMeta.name)} = ?`);
              params.push(v);
            }
          }
          let query = `UPDATE ${quoteIdent(meta.tableName)} SET ${setParts.join(', ')}`;
          if (whereCond) query += ` WHERE ${compileCondition(whereCond, params)}`;
          if (wantReturning) {
            query += ' RETURNING *';
            if (typeof beforeWriteHook === 'function') beforeWriteHook(query, params);
            const rows = sqliteDb.prepare(query).all(...params);
            if (typeof afterWriteHook === 'function') afterWriteHook(query, params, rows);
            return rows.map((r) => mapRowFromDb(meta, r));
          }
          if (typeof beforeWriteHook === 'function') beforeWriteHook(query, params);
          const info = sqliteDb.prepare(query).run(...params);
          if (typeof afterWriteHook === 'function') afterWriteHook(query, params, info);
          return info;
        },
      };
      return builder;
    },
  };

  return {
    sqliteDb,
    db,
    ensureTables(tables) {
      for (const tableDef of tables) {
        const meta = getTableMeta(tableDef);
        const defs = meta.columns.map((col) => {
          const parts = [quoteIdent(col.name), col.sqlType];
          if (col.isPrimaryKey) {
            parts.push('PRIMARY KEY');
            if (col.autoIncrement) parts.push('AUTOINCREMENT');
          }
          if (col.isNotNull) parts.push('NOT NULL');
          if (col.isUnique && !col.isPrimaryKey) parts.push('UNIQUE');
          if (col.hasDefault) {
            if (col.defaultValue && col.defaultValue[SQL_EXPR]) {
              parts.push(`DEFAULT ${compileSqlExpr(col.defaultValue, [])}`);
            } else if (typeof col.defaultValue === 'string') {
              parts.push(`DEFAULT '${col.defaultValue.replaceAll("'", "''")}'`);
            } else {
              parts.push(`DEFAULT ${Number(col.defaultValue)}`);
            }
          }
          return parts.join(' ');
        });
        sqliteDb.exec(`CREATE TABLE IF NOT EXISTS ${quoteIdent(meta.tableName)} (${defs.join(', ')});`);
        for (const idx of meta.indexes || []) {
          const uniqueKw = idx.unique ? 'UNIQUE ' : '';
          const colList = idx.columns.map((c) => quoteIdent(getColumnMeta(c).name)).join(', ');
          sqliteDb.exec(
            `CREATE ${uniqueKw}INDEX IF NOT EXISTS ${quoteIdent(idx.name)} ON ${quoteIdent(meta.tableName)} (${colList});`,
          );
        }
      }
    },
    setBeforeWriteHook(fn) {
      beforeWriteHook = fn;
    },
    setAfterWriteHook(fn) {
      afterWriteHook = fn;
    },
  };
}

let activeContext = null;
globalThis.__ATOMIC_STARS_SDK_DB__ = {
  table,
  integer: (name) => createColumnBuilder(name, 'INTEGER'),
  text: (name) => createColumnBuilder(name, 'TEXT'),
  index,
  uniqueIndex,
  sql,
  eq,
  ne,
  lt,
  lte,
  gt,
  gte,
  isNull,
  isNotNull,
  inArray,
  and,
  or,
  desc,
  asc,
};
globalThis.__ATOMIC_STARS_GET_CTX__ = () => {
  if (!activeContext) throw new Error('No active atomic stars test context');
  return activeContext;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'sdk') return { url: 'atomic-stars://sdk', shortCircuit: true };
    if (specifier === 'sdk/db') return { url: 'atomic-stars://sdk/db', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'atomic-stars://sdk') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const db = new Proxy({}, {
            get(_t, prop) {
              const target = globalThis.__ATOMIC_STARS_GET_CTX__().db;
              const val = target[prop];
              return typeof val === 'function' ? val.bind(target) : val;
            }
          });
          export const api = new Proxy({}, {
            get(_t, prop) {
              const target = globalThis.__ATOMIC_STARS_GET_CTX__().api;
              const val = target[prop];
              return typeof val === 'function' ? val.bind(target) : val;
            }
          });
        `,
      };
    }
    if (url === 'atomic-stars://sdk/db') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const m = globalThis.__ATOMIC_STARS_SDK_DB__;
          export const {
            table, integer, text, index, uniqueIndex, sql,
            eq, ne, lt, lte, gt, gte,
            isNull, isNotNull, inArray, and, or, desc, asc
          } = m;
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const assembledRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gramblocks-stars-usage-atomic-'));
test.after(async () => {
  await fs.rm(assembledRoot, { recursive: true, force: true });
});

async function copyDirRecursive(srcDir, dstDir) {
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) await copyDirRecursive(srcPath, dstPath);
    else if (entry.isFile()) await fs.copyFile(srcPath, dstPath);
  }
}

for (const blockId of [
  'stars-catalog-orders',
  'stars-settlement-ledger',
  'stars-entitlements',
  'stars-refunds',
  'stars-usage-metering',
]) {
  await copyDirRecursive(path.join(REGISTRY_DIR, blockId, 'files'), assembledRoot);
}

const importAssembled = (relPath) => import(pathToFileURL(path.join(assembledRoot, relPath)).href);

const ordersSchema = await importAssembled('tgcloud/lib/gramblocks/stars_orders_schema.js');
const ordersMod = await importAssembled('tgcloud/lib/gramblocks/stars_orders.js');
const settlementSchema = await importAssembled('tgcloud/lib/gramblocks/stars_settlement_schema.js');
const settlementMod = await importAssembled('tgcloud/lib/gramblocks/stars_settlement.js');
const entitlementsSchema = await importAssembled('tgcloud/lib/gramblocks/stars_entitlements_schema.js');
const refundsSchema = await importAssembled('tgcloud/lib/gramblocks/stars_refunds_schema.js');
const refundsMod = await importAssembled('tgcloud/lib/gramblocks/stars_refunds.js');
const usageSchema = await importAssembled('tgcloud/lib/gramblocks/stars_usage_schema.js');
const usageMod = await importAssembled('tgcloud/lib/gramblocks/stars_usage.js');

const TABLES = [
  ordersSchema.gbStarsOrders,
  settlementSchema.gbStarsLedger,
  entitlementsSchema.gbStarsEntitlements,
  refundsSchema.gbStarsRefunds,
  usageSchema.gbStarsCreditEntries,
];

function setupAtomicHarness(t) {
  const sqliteDb = new DatabaseSync(':memory:');
  const harness = createAtomicSqliteHarness(sqliteDb);
  harness.ensureTables(TABLES);
  const bot = createFakeBotApi();

  let nowSec = 1765000000;
  const now = () => nowSec;
  const advanceTime = (deltaSec) => {
    nowSec += deltaSec;
    return nowSec;
  };

  activeContext = { db: harness.db, api: bot.api };

  const catalog = ordersMod.defineStarsCatalog([
    {
      sku: 'credits_100',
      title: '100 AI Credits',
      description: 'Metered account credit pack',
      amountStars: 100,
      kind: 'metered_pack',
      units: 100,
    },
    {
      sku: 'credits_50',
      title: '50 AI Credits',
      description: 'Smaller metered credit pack',
      amountStars: 50,
      kind: 'metered_pack',
      units: 50,
    },
  ]);

  t.after(() => {
    activeContext = null;
    sqliteDb.close();
  });

  return { sqliteDb, harness, bot, catalog, now, advanceTime };
}

test('schema uses single append-only table with monotonic id and user/id index', async (t) => {
  const { sqliteDb } = setupAtomicHarness(t);

  assert.equal(usageSchema.gbStarsCreditAccounts, undefined);
  assert.ok(usageSchema.gbStarsCreditEntries);

  const tables = sqliteDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'gb_stars_credit_%'")
    .all();
  assert.deepEqual(
    tables.map((r) => r.name),
    ['gb_stars_credit_entries'],
  );

  const indexes = sqliteDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'gb_stars_credit_entries'")
    .all()
    .map((r) => r.name);
  assert.ok(indexes.includes('idx_gb_stars_credit_entries_user_id'));

  const plan = sqliteDb
    .prepare(
      'EXPLAIN QUERY PLAN SELECT balance_units FROM gb_stars_credit_entries WHERE telegram_user_id = ? ORDER BY id DESC LIMIT 1',
    )
    .all(909);
  assert.ok(
    plan.some((step) => String(step.detail).includes('idx_gb_stars_credit_entries_user_id')),
    `Expected query plan to use idx_gb_stars_credit_entries_user_id, got: ${JSON.stringify(plan)}`,
  );
});

test('topup validation: rejects unsettled, mismatched, rejected order settlements, wrong user, and refunded charges', async (t) => {
  const { sqliteDb, catalog, now } = setupAtomicHarness(t);

  // 1. Unsettled charge
  await assert.rejects(
    () =>
      usageMod.creditUsageFromSettlement({
        telegramUserId: 101,
        sourceChargeId: 'chg_missing',
        units: 100,
        now,
      }),
    { code: 'UNSETTLED_GRANT_FORBIDDEN' },
  );

  // 2. Rejected mismatch payment in handleSuccessfulPayment (order remains invoice_issued, ledger has mismatch_rejected)
  const { order: badOrder } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'credits_100',
    catalog,
    now,
  });
  const mismatch = await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 101 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 10,
        invoice_payload: badOrder.payload,
        telegram_payment_charge_id: 'chg_mismatch_1',
      },
    },
    { now },
  );
  assert.equal(mismatch.status, 'rejected');

  await assert.rejects(
    () =>
      usageMod.creditUsageFromSettlement({
        telegramUserId: 101,
        sourceChargeId: 'chg_mismatch_1',
        units: 100,
        now,
      }),
    { code: 'UNSETTLED_GRANT_FORBIDDEN' },
  );

  // 3. Synthetic settlement with grant_state = 'rejected' or non-settled order status
  sqliteDb
    .prepare(
      `INSERT INTO gb_stars_ledger (
        event_key, event_type, telegram_payment_charge_id, order_id, telegram_user_id,
        sku, currency, amount_stars, is_recurring, is_first_recurring, grant_state, occurred_at, updated_at
      ) VALUES (?, 'settlement', ?, ?, ?, 'credits_100', 'XTR', 100, 0, 0, 'rejected', ?, ?)`,
    )
    .run('settlement:chg_rej_state', 'chg_rej_state', badOrder.orderId, 101, now(), now());

  await assert.rejects(
    () =>
      usageMod.creditUsageFromSettlement({
        telegramUserId: 101,
        sourceChargeId: 'chg_rej_state',
        units: 100,
        now,
      }),
    { code: 'UNSETTLED_GRANT_FORBIDDEN' },
  );

  // Even if grant_state is 'applied', an unsettled/cancelled order in gb_stars_orders must block credits.
  sqliteDb
    .prepare(
      `INSERT INTO gb_stars_ledger (
        event_key, event_type, telegram_payment_charge_id, order_id, telegram_user_id,
        sku, currency, amount_stars, is_recurring, is_first_recurring, grant_state, occurred_at, updated_at
      ) VALUES (?, 'settlement', ?, ?, ?, 'credits_100', 'XTR', 100, 0, 0, 'applied', ?, ?)`,
    )
    .run('settlement:chg_unsettled_ord', 'chg_unsettled_ord', badOrder.orderId, 101, now(), now());

  await assert.rejects(
    () =>
      usageMod.creditUsageFromSettlement({
        telegramUserId: 101,
        sourceChargeId: 'chg_unsettled_ord',
        units: 100,
        now,
      }),
    { code: 'UNSETTLED_GRANT_FORBIDDEN' },
  );

  // 4. Out-of-order refund recorded before settlement -> REFUNDED_CHARGE_CANNOT_GRANT
  const { order: refundedFirstOrder } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'credits_100',
    catalog,
    now,
  });
  await refundsMod.handleRefundedPayment(
    {
      from: { id: 101 },
      refunded_payment: {
        currency: 'XTR',
        total_amount: 100,
        invoice_payload: refundedFirstOrder.payload,
        telegram_payment_charge_id: 'chg_refunded_early',
      },
    },
    { now },
  );
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 101 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 100,
        invoice_payload: refundedFirstOrder.payload,
        telegram_payment_charge_id: 'chg_refunded_early',
      },
    },
    { now },
  );
  await assert.rejects(
    () =>
      usageMod.creditUsageFromSettlement({
        telegramUserId: 101,
        sourceChargeId: 'chg_refunded_early',
        units: 100,
        now,
      }),
    { code: 'REFUNDED_CHARGE_CANNOT_GRANT' },
  );

  // 5. Cross-user credit attempt on a genuinely settled charge
  const { order: goodOrder } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 101,
    sku: 'credits_100',
    catalog,
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 101 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 100,
        invoice_payload: goodOrder.payload,
        telegram_payment_charge_id: 'chg_good_101',
      },
    },
    { now },
  );
  await assert.rejects(
    () =>
      usageMod.creditUsageFromSettlement({
        telegramUserId: 202,
        sourceChargeId: 'chg_good_101',
        units: 100,
        now,
      }),
    { code: 'UNSETTLED_GRANT_FORBIDDEN' },
  );

  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 101 })).balanceUnits, 0);
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 202 })).balanceUnits, 0);
});

test('duplicate topups, amount mismatch rejection, and failure before/after statement', async (t) => {
  const { sqliteDb, harness, catalog, now } = setupAtomicHarness(t);

  const { order } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 909,
    sku: 'credits_100',
    catalog,
    now,
  });

  // Simulate failure BEFORE the atomic INSERT statement executes
  let failBefore = true;
  harness.setBeforeWriteHook((sqlText) => {
    if (failBefore && sqlText.includes('INSERT INTO gb_stars_credit_entries')) {
      failBefore = false;
      throw new Error('Simulated pre-statement failure');
    }
  });

  await assert.rejects(
    () =>
      settlementMod.handleSuccessfulPayment(
        {
          from: { id: 909 },
          successful_payment: {
            currency: 'XTR',
            total_amount: 100,
            invoice_payload: order.payload,
            telegram_payment_charge_id: 'chg_fail_before_after',
          },
        },
        {
          now,
          onSettle: async (ctx) => {
            await usageMod.creditUsageFromSettlement({
              telegramUserId: ctx.telegramUserId,
              sourceChargeId: ctx.telegramPaymentChargeId,
              units: 100,
              now,
            });
          },
        },
      ),
    /Simulated pre-statement failure/,
  );

  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 909 })).balanceUnits, 0);

  // Now simulate failure AFTER the atomic INSERT statement commits!
  let failAfter = true;
  harness.setAfterWriteHook((sqlText) => {
    if (failAfter && sqlText.includes('INSERT INTO gb_stars_credit_entries')) {
      failAfter = false;
      throw new Error('Simulated crash after statement commit');
    }
  });

  const crashSummary = await settlementMod.reconcilePendingSettlements({
    now,
    onSettle: async (ctx) => {
      await usageMod.creditUsageFromSettlement({
        telegramUserId: ctx.telegramUserId,
        sourceChargeId: ctx.telegramPaymentChargeId,
        units: 100,
        now,
      });
    },
  });
  assert.equal(crashSummary.repaired, 0);
  assert.equal(crashSummary.failed.length, 1);
  assert.match(crashSummary.failed[0].error, /Simulated crash after statement commit/);

  // Canonical row was committed by that statement; balance is already 100.
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 909 })).balanceUnits, 100);

  // Replaying settlement repair must NOT double-credit!
  const repair = await settlementMod.reconcilePendingSettlements({
    now,
    onSettle: async (ctx) => {
      const res = await usageMod.creditUsageFromSettlement({
        telegramUserId: ctx.telegramUserId,
        sourceChargeId: ctx.telegramPaymentChargeId,
        units: 100,
        now,
      });
      assert.equal(res.applied, false);
      assert.equal(res.duplicate, true);
      assert.equal(res.balanceUnits, 100);
    },
  });
  assert.equal(repair.repaired, 1);

  // Concurrent duplicate topups -> all duplicates, balance stays 100
  const dups = await Promise.all([
    usageMod.creditUsageFromSettlement({
      telegramUserId: 909,
      sourceChargeId: 'chg_fail_before_after',
      units: 100,
      now,
    }),
    usageMod.creditUsageFromSettlement({
      telegramUserId: 909,
      sourceChargeId: 'chg_fail_before_after',
      units: 100,
      now,
    }),
  ]);
  for (const r of dups) {
    assert.equal(r.applied, false);
    assert.equal(r.duplicate, true);
    assert.equal(r.balanceUnits, 100);
  }

  // Replaying same chargeId with mismatched units rejects with IDEMPOTENCY_CONFLICT
  await assert.rejects(
    () =>
      usageMod.creditUsageFromSettlement({
        telegramUserId: 909,
        sourceChargeId: 'chg_fail_before_after',
        units: 250,
        now,
      }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );

  const count = sqliteDb
    .prepare('SELECT COUNT(*) AS c FROM gb_stars_credit_entries WHERE telegram_user_id = 909')
    .get().c;
  assert.equal(count, 1);
});

test('debits: no overspend, rejected debit idempotency, mismatch rejection, and failure before/after', async (t) => {
  const { harness, catalog, now, advanceTime } = setupAtomicHarness(t);

  // Brand-new user with 0 balance gets rejected debit idempotency
  const zeroFail = await usageMod.consumeUsageUnits({
    telegramUserId: 777,
    units: 10,
    requestId: 'req-zero-1',
    now,
  });
  assert.deepEqual(zeroFail, {
    ok: false,
    duplicate: false,
    reason: 'insufficient_balance',
    remainingUnits: 0,
  });

  // Top up 100 units for user 777
  const { order } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 777,
    sku: 'credits_100',
    catalog,
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 777 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 100,
        invoice_payload: order.payload,
        telegram_payment_charge_id: 'chg_debit_777',
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await usageMod.creditUsageFromSettlement({
          telegramUserId: ctx.telegramUserId,
          sourceChargeId: ctx.telegramPaymentChargeId,
          units: 100,
          now,
        });
      },
    },
  );

  // Replaying previously rejected req-zero-1 AFTER topup must STAY rejected (idempotent rejection)!
  const zeroFailReplay = await usageMod.consumeUsageUnits({
    telegramUserId: 777,
    units: 10,
    requestId: 'req-zero-1',
    now,
  });
  assert.deepEqual(zeroFailReplay, {
    ok: false,
    duplicate: true,
    reason: 'insufficient_balance',
    remainingUnits: 100,
  });

  // Replaying previously rejected requestId with different units throws IDEMPOTENCY_CONFLICT
  await assert.rejects(
    () =>
      usageMod.consumeUsageUnits({
        telegramUserId: 777,
        units: 25,
        requestId: 'req-zero-1',
        now,
      }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );

  // Simulate failure BEFORE debit statement -> retry applies once
  let failBefore = true;
  harness.setBeforeWriteHook((sqlText) => {
    if (failBefore && sqlText.includes('INSERT INTO gb_stars_credit_entries')) {
      failBefore = false;
      throw new Error('Debit pre-statement failure');
    }
  });
  await assert.rejects(
    () => usageMod.consumeUsageUnits({ telegramUserId: 777, units: 30, requestId: 'req-1', now }),
    /Debit pre-statement failure/,
  );
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 777 })).balanceUnits, 100);

  // Simulate failure AFTER debit statement commits -> retry returns duplicate without double-debiting
  let failAfter = true;
  harness.setAfterWriteHook((sqlText) => {
    if (failAfter && sqlText.includes('INSERT INTO gb_stars_credit_entries')) {
      failAfter = false;
      throw new Error('Debit post-statement crash');
    }
  });
  await assert.rejects(
    () => usageMod.consumeUsageUnits({ telegramUserId: 777, units: 30, requestId: 'req-1', now }),
    /Debit post-statement crash/,
  );
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 777 })).balanceUnits, 70);

  const req1Replay = await usageMod.consumeUsageUnits({
    telegramUserId: 777,
    units: 30,
    requestId: 'req-1',
    now,
  });
  assert.deepEqual(req1Replay, { ok: true, duplicate: true, remainingUnits: 70 });

  // Mismatched units on applied requestId throws IDEMPOTENCY_CONFLICT
  await assert.rejects(
    () => usageMod.consumeUsageUnits({ telegramUserId: 777, units: 35, requestId: 'req-1', now }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );

  // Concurrent overspend race: 2 x 40 units against 70 balance -> strictly 1 ok, 1 insufficient_balance
  advanceTime(1);
  const [raceA, raceB] = await Promise.all([
    usageMod.consumeUsageUnits({ telegramUserId: 777, units: 40, requestId: 'race-a', now }),
    usageMod.consumeUsageUnits({ telegramUserId: 777, units: 40, requestId: 'race-b', now }),
  ]);
  const oks = [raceA, raceB].filter((r) => r.ok);
  const fails = [raceA, raceB].filter((r) => !r.ok);
  assert.equal(oks.length, 1);
  assert.equal(fails.length, 1);
  assert.equal(fails[0].reason, 'insufficient_balance');
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 777 })).balanceUnits, 30);

  const acct = await usageMod.getUsageAccount({ telegramUserId: 777 });
  assert.equal(acct.lifetimeCreditedUnits, 100);
  assert.equal(acct.lifetimeConsumedUnits, 70);
  assert.equal(acct.balanceUnits, 30);
});

test('refund reversals: atomic refund/scope validation, clamping, unrecovered units, duplicates, and failure before/after', async (t) => {
  const { sqliteDb, harness, catalog, now, advanceTime } = setupAtomicHarness(t);

  // Topup #1: 100 units, Topup #2: 50 units -> total 150 units
  const { order: o1 } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 808,
    sku: 'credits_100',
    catalog,
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 808 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 100,
        invoice_payload: o1.payload,
        telegram_payment_charge_id: 'chg_rev_1',
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await usageMod.creditUsageFromSettlement({
          telegramUserId: ctx.telegramUserId,
          sourceChargeId: ctx.telegramPaymentChargeId,
          units: 100,
          now,
        });
      },
    },
  );

  advanceTime(1);
  const { order: o2 } = await ordersMod.createStarsOrderAndInvoice({
    telegramUserId: 808,
    sku: 'credits_50',
    catalog,
    now,
  });
  await settlementMod.handleSuccessfulPayment(
    {
      from: { id: 808 },
      successful_payment: {
        currency: 'XTR',
        total_amount: 50,
        invoice_payload: o2.payload,
        telegram_payment_charge_id: 'chg_rev_2',
      },
    },
    {
      now,
      onSettle: async (ctx) => {
        await usageMod.creditUsageFromSettlement({
          telegramUserId: ctx.telegramUserId,
          sourceChargeId: ctx.telegramPaymentChargeId,
          units: 50,
          now,
        });
      },
    },
  );

  // Consume 80 units -> 70 remaining
  await usageMod.consumeUsageUnits({ telegramUserId: 808, units: 80, requestId: 'use-80', now });
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 808 })).balanceUnits, 70);

  // Unrefunded reversal attempt must fail (no refund:<chargeId> in gb_stars_ledger)
  await assert.rejects(
    () =>
      usageMod.reverseUsageForRefund({
        telegramUserId: 808,
        sourceChargeId: 'chg_rev_1',
        now,
      }),
    { code: 'REFUND_NOT_RECORDED' },
  );
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 808 })).balanceUnits, 70);

  // Cross-user reversal attempt must fail
  await assert.rejects(
    () =>
      usageMod.reverseUsageForRefund({
        telegramUserId: 999,
        sourceChargeId: 'chg_rev_1',
        now,
      }),
    { code: 'USER_MISMATCH' },
  );

  // Reversal for non-metered / unknown charge returns non-reversed no-op
  const noopRev = await usageMod.reverseUsageForRefund({
    telegramUserId: 808,
    sourceChargeId: 'chg_non_metered',
    now,
  });
  assert.deepEqual(noopRev, {
    reversed: false,
    duplicate: false,
    clawedBackUnits: 0,
    unrecoveredUnits: 0,
    balanceUnits: 70,
  });

  // Issue refund for chg_rev_1 (100 units) against 70 remaining -> clawback 70, unrecovered 30, balance 0.
  // First simulate failure BEFORE statement inside onRevoke:
  let failBefore = true;
  harness.setBeforeWriteHook((sqlText) => {
    if (failBefore && sqlText.includes('INSERT INTO gb_stars_credit_entries')) {
      failBefore = false;
      throw new Error('Reversal pre-statement failure');
    }
  });
  await assert.rejects(
    () =>
      refundsMod.issueStarRefund({
        telegramUserId: 808,
        telegramPaymentChargeId: 'chg_rev_1',
        now,
        onRevoke: async (ctx) => {
          await usageMod.reverseUsageForRefund({
            telegramUserId: ctx.telegramUserId,
            sourceChargeId: ctx.telegramPaymentChargeId,
            now,
          });
        },
      }),
    /Reversal pre-statement failure/,
  );
  // Balance is still 70 because reversal never wrote!
  assert.equal((await usageMod.getUsageAccount({ telegramUserId: 808 })).balanceUnits, 70);

  // Now simulate failure AFTER reversal statement commits (refund ledger row already exists from issueStarRefund)
  let failAfter = true;
  harness.setAfterWriteHook((sqlText) => {
    if (failAfter && sqlText.includes('INSERT INTO gb_stars_credit_entries')) {
      failAfter = false;
      throw new Error('Reversal post-statement crash');
    }
  });
  await assert.rejects(
    () =>
      usageMod.reverseUsageForRefund({
        telegramUserId: 808,
        sourceChargeId: 'chg_rev_1',
        now,
      }),
    /Reversal post-statement crash/,
  );

  // Balance was clamped to 0 by that statement; replay returns duplicate without double-reversing
  const dupRev = await usageMod.reverseUsageForRefund({
    telegramUserId: 808,
    sourceChargeId: 'chg_rev_1',
    now,
  });
  assert.deepEqual(dupRev, {
    reversed: false,
    duplicate: true,
    clawedBackUnits: 0,
    unrecoveredUnits: 0,
    balanceUnits: 0,
  });

  // Verify stored reversal row has exact clawedBack (-70) and unrecoveredUnits (30)
  const revRow = sqliteDb
    .prepare("SELECT delta_units, requested_units, unrecovered_units, balance_units FROM gb_stars_credit_entries WHERE entry_key = 'refund:chg_rev_1'")
    .get();
  assert.equal(revRow.delta_units, -70);
  assert.equal(revRow.requested_units, 100);
  assert.equal(revRow.unrecovered_units, 30);
  assert.equal(revRow.balance_units, 0);

  // Second refund (chg_rev_2, 50 units) when balance is 0, tested concurrently -> strictly 1 reversal, 1 duplicate
  await refundsMod.issueStarRefund({
    telegramUserId: 808,
    telegramPaymentChargeId: 'chg_rev_2',
    now,
    onRevoke: async (ctx) => {
      const [r2a, r2b] = await Promise.all([
        usageMod.reverseUsageForRefund({
          telegramUserId: ctx.telegramUserId,
          sourceChargeId: ctx.telegramPaymentChargeId,
          now,
        }),
        usageMod.reverseUsageForRefund({
          telegramUserId: ctx.telegramUserId,
          sourceChargeId: ctx.telegramPaymentChargeId,
          now,
        }),
      ]);
      const reversedOnes = [r2a, r2b].filter((r) => r.reversed);
      const duplicateOnes = [r2a, r2b].filter((r) => r.duplicate);
      assert.equal(reversedOnes.length, 1);
      assert.equal(duplicateOnes.length, 1);
      assert.deepEqual(reversedOnes[0], {
        reversed: true,
        duplicate: false,
        clawedBackUnits: 0,
        unrecoveredUnits: 50,
        balanceUnits: 0,
      });
      assert.deepEqual(duplicateOnes[0], {
        reversed: false,
        duplicate: true,
        clawedBackUnits: 0,
        unrecoveredUnits: 0,
        balanceUnits: 0,
      });
    },
  });

  // Late duplicate topup replay after refund returns idempotent duplicate without crediting
  const lateDupTopup = await usageMod.creditUsageFromSettlement({
    telegramUserId: 808,
    sourceChargeId: 'chg_rev_2',
    units: 50,
    now,
  });
  assert.deepEqual(lateDupTopup, {
    applied: false,
    duplicate: true,
    repaired: false,
    balanceUnits: 0,
  });

  // Accounting invariants across entire ledger for user 808:
  const acct = await usageMod.getUsageAccount({ telegramUserId: 808 });
  assert.equal(acct.lifetimeCreditedUnits, 150);
  assert.equal(acct.lifetimeConsumedUnits, 80);
  assert.equal(acct.lifetimeReversedUnits, 70);
  assert.equal(acct.balanceUnits, 0);
  assert.equal(
    acct.lifetimeCreditedUnits - acct.lifetimeConsumedUnits - acct.lifetimeReversedUnits,
    acct.balanceUnits,
  );

  const deltaSum = sqliteDb
    .prepare('SELECT COALESCE(SUM(delta_units), 0) AS s FROM gb_stars_credit_entries WHERE telegram_user_id = 808')
    .get().s;
  assert.equal(deltaSum, acct.balanceUnits);

  // listUsageEntries returns entries in reverse monotonic id order
  const entries = await usageMod.listUsageEntries({ telegramUserId: 808, limit: 10 });
  assert.equal(entries.length, 5);
  for (let i = 1; i < entries.length; i += 1) {
    assert.ok(entries[i - 1].id > entries[i].id);
  }
});

test('input validation rejects invalid user ids, units, request ids, charge ids, and limits', async (t) => {
  const { now } = setupAtomicHarness(t);

  await assert.rejects(
    () => usageMod.creditUsageFromSettlement({ telegramUserId: 0, sourceChargeId: 'c1', units: 10, now }),
    { code: 'INVALID_USER_ID' },
  );
  await assert.rejects(
    () => usageMod.creditUsageFromSettlement({ telegramUserId: 10, sourceChargeId: '', units: 10, now }),
    { code: 'UNSETTLED_GRANT_FORBIDDEN' },
  );
  await assert.rejects(
    () => usageMod.creditUsageFromSettlement({ telegramUserId: 10, sourceChargeId: 'c1', units: 0, now }),
    { code: 'INVALID_UNITS' },
  );
  await assert.rejects(
    () => usageMod.consumeUsageUnits({ telegramUserId: 10, units: 1.5, requestId: 'r1', now }),
    { code: 'INVALID_UNITS' },
  );
  await assert.rejects(
    () => usageMod.consumeUsageUnits({ telegramUserId: 10, units: 5, requestId: '', now }),
    { code: 'INVALID_REQUEST_ID' },
  );
  await assert.rejects(
    () => usageMod.reverseUsageForRefund({ telegramUserId: 10, sourceChargeId: '', now }),
    { code: 'INVALID_CHARGE_ID' },
  );
  await assert.rejects(
    () => usageMod.listUsageEntries({ telegramUserId: 10, limit: 0 }),
    { code: 'INVALID_LIMIT' },
  );
});
