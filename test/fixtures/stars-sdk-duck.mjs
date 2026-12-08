import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { statementReturnsRows } from '../helpers/data-sqlite.mjs';

const TABLE_META = Symbol('tgcloud.table');
const COLUMN_META = Symbol('tgcloud.column');
const SQL_EXPR = Symbol('tgcloud.sql');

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

export function integer(name) {
  return createColumnBuilder(name, 'INTEGER');
}

export function text(name) {
  return createColumnBuilder(name, 'TEXT');
}

export function index(name) {
  return { name, columns: [], unique: false, on(...columns) { this.columns = columns; return this; } };
}

export function table(tableName, shape, getIndexes) {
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

  tableObj[TABLE_META] = {
    tableName,
    columns,
    keyToCol,
    colNameToKey,
    indexes: Object.values(getIndexes?.(tableObj) ?? {}),
  };

  return tableObj;
}

export function sql(strings, ...values) {
  return { [SQL_EXPR]: true, strings, values };
}

export function eq(col, val) {
  return { op: 'eq', col, val };
}

export function ne(col, val) {
  return { op: 'ne', col, val };
}

export function lt(col, val) {
  return { op: 'lt', col, val };
}

export function lte(col, val) {
  return { op: 'lte', col, val };
}

export function gt(col, val) {
  return { op: 'gt', col, val };
}

export function gte(col, val) {
  return { op: 'gte', col, val };
}

export function isNull(col) {
  return { op: 'isNull', col };
}

export function isNotNull(col) {
  return { op: 'isNotNull', col };
}

export function inArray(col, vals) {
  return { op: 'inArray', col, vals };
}

export function and(...conds) {
  const filtered = conds.filter(Boolean);
  return { op: 'and', conds: filtered };
}

export function or(...conds) {
  const filtered = conds.filter(Boolean);
  return { op: 'or', conds: filtered };
}

export function desc(col) {
  return { dir: 'DESC', col };
}

export function asc(col) {
  return { dir: 'ASC', col };
}

function quoteIdent(ident) {
  return `"${String(ident).replaceAll('"', '""')}"`;
}

function getColumnMeta(col) {
  if (!col || !col[COLUMN_META]) {
    throw new Error('Expected a sdk/db column reference');
  }
  return col[COLUMN_META];
}

function getTableMeta(tableDef) {
  if (!tableDef || !tableDef[TABLE_META]) {
    throw new Error('Expected a sdk/db table definition');
  }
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
  if (cond[SQL_EXPR]) {
    return compileSqlExpr(cond, params, { qualifyTable });
  }
  const colRef = (c) => {
    const meta = getColumnMeta(c);
    return qualifyTable && meta.tableName
      ? `${quoteIdent(meta.tableName)}.${quoteIdent(meta.name)}`
      : quoteIdent(meta.name);
  };

  switch (cond.op) {
    case 'eq': {
      if (cond.val === null) return `${colRef(cond.col)} IS NULL`;
      params.push(cond.val);
      return `${colRef(cond.col)} = ?`;
    }
    case 'ne': {
      if (cond.val === null) return `${colRef(cond.col)} IS NOT NULL`;
      params.push(cond.val);
      return `${colRef(cond.col)} != ?`;
    }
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
    case 'and': {
      if (cond.conds.length === 0) return '1 = 1';
      return `(${cond.conds.map((c) => compileCondition(c, params, { qualifyTable })).join(' AND ')})`;
    }
    case 'or': {
      if (cond.conds.length === 0) return '1 = 0';
      return `(${cond.conds.map((c) => compileCondition(c, params, { qualifyTable })).join(' OR ')})`;
    }
    default:
      throw new Error(`Unsupported condition operator: ${String(cond.op)}`);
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

export function buildCreateTableSql(tableDef) {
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
  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(meta.tableName)} (${defs.join(', ')});`;
}

/**
 * Compile a raw query for Telegram Serverless-style `db.run` / `db.get` / `db.all`.
 * Accepts either a `sql\`...\`` tagged template or a SQL string with optional named `:param` object.
 * @param {string | { [key: symbol]: true, strings: string[], values: unknown[] }} query
 * @param {Record<string, unknown>} [params]
 * @returns {{ text: string, params: unknown[] | [Record<string, unknown>] }}
 */
export function compileRawSdkQuery(query, params) {
  if (query && query[SQL_EXPR]) {
    const outParams = [];
    const text = compileSqlExpr(query, outParams);
    return { text, params: outParams };
  }
  if (typeof query !== 'string') {
    throw new TypeError('db.run/get/all expects a SQL string or sql`...` tagged template');
  }
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    return { text: query, params: [params] };
  }
  return { text: query, params: Array.isArray(params) ? params : [] };
}

export function createSqliteDuckDb(sqliteDb = new DatabaseSync(':memory:')) {
  let writeHook = null;
  let afterWriteHook = null;

  function checkWriteHook(sqlText, params) {
    if (typeof writeHook === 'function') {
      writeHook(sqlText, params);
    }
  }

  function executeRaw(query, params, mode) {
    const compiled = compileRawSdkQuery(query, params);
    if (mode === 'run') checkWriteHook(compiled.text, compiled.params);
    const stmt = sqliteDb.prepare(compiled.text);
    const bind = compiled.params;

    if (mode === 'get') {
      const row = stmt.get(...bind);
      return row ? { ...row } : null;
    }
    if (mode === 'all') {
      return stmt.all(...bind).map((r) => ({ ...r }));
    }

    // run — match platform { rows, rowsAffected, lastInsertRowid }
    if (statementReturnsRows(stmt, compiled.text)) {
      const rows = stmt.all(...bind).map((r) => ({ ...r }));
      afterWriteHook?.(compiled.text, bind);
      return {
        rowsAffected: rows.length,
        lastInsertRowid: Number(rows[0]?.rowid ?? rows[0]?.id ?? 0),
        rows,
      };
    }
    const info = stmt.run(...bind);
    afterWriteHook?.(compiled.text, bind);
    return {
      rowsAffected: Number(info.changes ?? 0),
      lastInsertRowid: Number(info.lastInsertRowid ?? 0),
      rows: [],
    };
  }

  const db = {
    /**
     * Raw SDK run. Returns `{ rows, rowsAffected, lastInsertRowid }` like
     * core.telegram.org/bots/serverless / @grammyjs/tgcloud.
     * @param {string | object} query
     * @param {Record<string, unknown>} [params]
     */
    async run(query, params) {
      return executeRaw(query, params, 'run');
    },
    async get(query, params) {
      return executeRaw(query, params, 'get');
    },
    async all(query, params) {
      return executeRaw(query, params, 'all');
    },

    select() {
      let fromMeta = null;
      let whereCond = null;
      let orderList = [];
      let limitVal = null;
      let offsetVal = null;

      function compileSelect() {
        if (!fromMeta) throw new Error('select().from(table) requires a table');
        const params = [];
        let query = `SELECT * FROM ${quoteIdent(fromMeta.tableName)}`;
        if (whereCond) {
          query += ` WHERE ${compileCondition(whereCond, params)}`;
        }
        if (orderList.length > 0) {
          const clauses = orderList.map((o) => {
            const col = getColumnMeta(o.col);
            return `${quoteIdent(col.name)} ${o.dir}`;
          });
          query += ` ORDER BY ${clauses.join(', ')}`;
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
          const rows = sqliteDb.prepare(query).all(...params);
          return rows.map((r) => mapRowFromDb(fromMeta, r));
        },
        async get() {
          const { query, params } = compileSelect();
          const row = sqliteDb.prepare(query).get(...params);
          return mapRowFromDb(fromMeta, row);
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
          if (!rowValues) throw new Error('insert().values() requires values');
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
              if (!colMeta) throw new Error(`Unknown column key ${k} on ${meta.tableName}`);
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
            checkWriteHook(query, params);
            const rows = sqliteDb.prepare(query).all(...params);
            return rows.map((r) => mapRowFromDb(meta, r));
          }

          checkWriteHook(query, params);
          return sqliteDb.prepare(query).run(...params);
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
          if (!setValues) throw new Error('update().set() requires values');
          const params = [];
          const setParts = [];

          for (const [k, v] of Object.entries(setValues)) {
            if (v === undefined) continue;
            const colMeta = meta.keyToCol.get(k);
            if (!colMeta) throw new Error(`Unknown column key ${k} on ${meta.tableName}`);
            if (v && v[SQL_EXPR]) {
              setParts.push(`${quoteIdent(colMeta.name)} = ${compileSqlExpr(v, params)}`);
            } else {
              setParts.push(`${quoteIdent(colMeta.name)} = ?`);
              params.push(v);
            }
          }

          let query = `UPDATE ${quoteIdent(meta.tableName)} SET ${setParts.join(', ')}`;
          if (whereCond) {
            query += ` WHERE ${compileCondition(whereCond, params)}`;
          }

          if (wantReturning) {
            query += ' RETURNING *';
            checkWriteHook(query, params);
            const rows = sqliteDb.prepare(query).all(...params);
            return rows.map((r) => mapRowFromDb(meta, r));
          }

          checkWriteHook(query, params);
          return sqliteDb.prepare(query).run(...params);
        },
      };

      return builder;
    },
  };

  return {
    sqliteDb,
    db,
    ensureTables(tables) {
      for (const t of tables) {
        sqliteDb.exec(buildCreateTableSql(t));
        const { tableName, indexes } = getTableMeta(t);
        for (const idx of indexes) {
          const columns = idx.columns.map((column) => quoteIdent(getColumnMeta(column).name));
          sqliteDb.exec(`CREATE INDEX IF NOT EXISTS ${quoteIdent(idx.name)} ON ${quoteIdent(tableName)} (${columns.join(', ')})`);
        }
      }
    },
    setWriteHook(fn) {
      writeHook = fn;
    },
    setAfterWriteHook(fn) {
      afterWriteHook = fn;
    },
  };
}

export function createFakeBotApi() {
  const calls = [];
  const failures = new Map();
  let invoiceSeq = 1;
  let linkSeq = 1;
  let transactions = [];

  function maybeFail(method, params) {
    const handler = failures.get(method);
    if (!handler) return;
    if (typeof handler === 'function') {
      handler(params);
      return;
    }
    throw handler;
  }

  const api = {
    async createInvoiceLink(params) {
      calls.push({ method: 'createInvoiceLink', params });
      maybeFail('createInvoiceLink', params);
      if (params.currency !== 'XTR') {
        throw new Error(`Bot API reject: expected XTR currency, got ${params.currency}`);
      }
      if (params.provider_token !== '') {
        throw new Error('Bot API reject: provider_token must be empty string for XTR');
      }
      if (Buffer.byteLength(params.payload || '', 'utf8') > 128 || Buffer.byteLength(params.payload || '', 'utf8') < 1) {
        throw new Error('Bot API reject: invoice payload must be 1..128 bytes');
      }
      const seq = invoiceSeq++;
      return `https://t.me/$fake_invoice_${seq}`;
    },

    async sendInvoice(params) {
      calls.push({ method: 'sendInvoice', params });
      maybeFail('sendInvoice', params);
      if (params.currency !== 'XTR') {
        throw new Error(`Bot API reject: expected XTR currency, got ${params.currency}`);
      }
      if (params.provider_token !== '') {
        throw new Error('Bot API reject: provider_token must be empty string for XTR');
      }
      if (Buffer.byteLength(params.payload || '', 'utf8') > 128 || Buffer.byteLength(params.payload || '', 'utf8') < 1) {
        throw new Error('Bot API reject: invoice payload must be 1..128 bytes');
      }
      return { message_id: invoiceSeq++, chat: { id: params.chat_id } };
    },

    async answerPreCheckoutQuery(params) {
      calls.push({ method: 'answerPreCheckoutQuery', params });
      maybeFail('answerPreCheckoutQuery', params);
      return true;
    },

    async refundStarPayment(params) {
      calls.push({ method: 'refundStarPayment', params });
      maybeFail('refundStarPayment', params);
      if (!params.user_id || !params.telegram_payment_charge_id) {
        throw new Error('Bot API reject: user_id and telegram_payment_charge_id required');
      }
      return true;
    },

    async editUserStarSubscription(params) {
      calls.push({ method: 'editUserStarSubscription', params });
      maybeFail('editUserStarSubscription', params);
      if (!params.user_id || !params.telegram_payment_charge_id || typeof params.is_canceled !== 'boolean') {
        throw new Error('Bot API reject: user_id, telegram_payment_charge_id, is_canceled required');
      }
      return true;
    },

    async getStarTransactions(params = {}) {
      calls.push({ method: 'getStarTransactions', params });
      maybeFail('getStarTransactions', params);
      const offset = params.offset ?? 0;
      const limit = params.limit ?? 100;
      return {
        transactions: transactions.slice(offset, offset + limit),
      };
    },

    async createChatSubscriptionInviteLink(params) {
      calls.push({ method: 'createChatSubscriptionInviteLink', params });
      maybeFail('createChatSubscriptionInviteLink', params);
      if (params.subscription_period !== 2592000) {
        throw new Error('Bot API reject: subscription_period must be 2592000');
      }
      if (!Number.isInteger(params.subscription_price) || params.subscription_price < 1 || params.subscription_price > 10000) {
        throw new Error('Bot API reject: subscription_price must be 1..10000');
      }
      const seq = linkSeq++;
      return {
        invite_link: `https://t.me/+fake_sub_${seq}`,
        creator: { id: 999999, is_bot: true },
        creates_join_request: false,
        is_primary: false,
        is_revoked: false,
        name: params.name,
        subscription_period: params.subscription_period,
        subscription_price: params.subscription_price,
      };
    },

    async editChatSubscriptionInviteLink(params) {
      calls.push({ method: 'editChatSubscriptionInviteLink', params });
      maybeFail('editChatSubscriptionInviteLink', params);
      return {
        invite_link: params.invite_link,
        name: params.name,
        is_revoked: false,
        subscription_period: 2592000,
      };
    },

    async revokeChatInviteLink(params) {
      calls.push({ method: 'revokeChatInviteLink', params });
      maybeFail('revokeChatInviteLink', params);
      return {
        invite_link: params.invite_link,
        is_revoked: true,
      };
    },
  };

  return {
    api,
    calls,
    setFailure(method, errOrFn) {
      if (errOrFn == null) failures.delete(method);
      else failures.set(method, errOrFn);
    },
    setTransactions(list) {
      transactions = [...list];
    },
  };
}

let hooksRegistered = false;
let activeContextGetter = () => {
  throw new Error('SDK duck context not initialized');
};

export function registerSdkDuckModuleHooks(getContext) {
  activeContextGetter = getContext;
  if (hooksRegistered) return;
  hooksRegistered = true;

  const selfUrl = import.meta.url;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'sdk') {
        return { url: 'tgcloud-duck:sdk', shortCircuit: true };
      }
      if (specifier === 'sdk/db') {
        return { url: 'tgcloud-duck:sdk/db', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'tgcloud-duck:sdk') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            import { getActiveSdkDuck } from ${JSON.stringify(selfUrl)};
            export class EndpointError extends Error {
              constructor(message, parameters) {
                super(message);
                this.parameters = parameters;
              }
            }
            export const db = new Proxy({}, {
              get(_t, prop) {
                const target = getActiveSdkDuck().db;
                const val = target[prop];
                return typeof val === 'function' ? val.bind(target) : val;
              }
            });
            export const api = new Proxy({}, {
              get(_t, prop) {
                const target = getActiveSdkDuck().api;
                const val = target[prop];
                return typeof val === 'function' ? val.bind(target) : val;
              }
            });
          `,
        };
      }
      if (url === 'tgcloud-duck:sdk/db') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export {
              table, integer, text, sql, index,
              eq, ne, lt, lte, gt, gte,
              isNull, isNotNull, inArray, and, or, desc, asc
            } from ${JSON.stringify(selfUrl)};
          `,
        };
      }
      return nextLoad(url, context);
    },
  });
}

export function getActiveSdkDuck() {
  return activeContextGetter();
}
