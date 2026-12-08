/**
 * Minimal Telegram Serverless-style raw SQL adapter on node:sqlite.
 * Mirrors platform db.run / db.get / db.all with named `:param` bindings.
 * Run results use { rowsAffected, lastInsertRowid, rows } like core.telegram.org/bots/serverless.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

export function statementReturnsRows(statement, sql) {
  // The SQLite API in Node 22.15 has no statement column metadata.
  return statement.columns ? statement.columns().length > 0 : /\breturning\b/i.test(sql);
}

/**
 * @param {string} [filename=':memory:']
 */
export function createSdkStyleDb(filename = ":memory:") {
  const sqlite = new DatabaseSync(filename);
  sqlite.exec("PRAGMA foreign_keys = OFF");

  /**
   * @param {string} query
   * @param {Record<string, unknown>} [params]
   */
  function bindArgs(query, params) {
    if (!params) return [];
    // node:sqlite accepts a named-parameter object as the sole bind argument.
    return [params];
  }

  return {
    /**
     * @param {string} sqlText
     */
    exec(sqlText) {
      sqlite.exec(sqlText);
    },

    /**
     * @param {string} query
     * @param {Record<string, unknown>} [params]
     */
    async run(query, params) {
      const stmt = sqlite.prepare(query);
      const args = bindArgs(query, params);
      if (statementReturnsRows(stmt, query)) {
        const rows = stmt.all(...args).map((r) => ({ ...r }));
        return {
          rowsAffected: rows.length,
          lastInsertRowid: Number(rows[0]?.id ?? 0),
          rows,
        };
      }
      const result = stmt.run(...args);
      return {
        rowsAffected: Number(result.changes ?? 0),
        lastInsertRowid: Number(result.lastInsertRowid ?? 0),
        rows: [],
      };
    },

    /**
     * @param {string} query
     * @param {Record<string, unknown>} [params]
     */
    async get(query, params) {
      const row = sqlite.prepare(query).get(...bindArgs(query, params));
      return row ? { ...row } : null;
    },

    /**
     * @param {string} query
     * @param {Record<string, unknown>} [params]
     */
    async all(query, params) {
      return sqlite.prepare(query).all(...bindArgs(query, params)).map((r) => ({ ...r }));
    },
  };
}

const mockSdkDb = new URL("./sdk-db-mock.mjs", import.meta.url).href;

/** Install tables directly from the shipped block schema declarations. */
export async function installBlockSchemas(db, ...blockIds) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "sdk/db") return { shortCircuit: true, url: mockSdkDb };
      return nextResolve(specifier, context);
    },
  });
  try {
    const modules = await Promise.all(blockIds.map((id) =>
      import(`../../registry/${id}/files/tgcloud/lib/gramblocks/${id}-schema.js`)));
    for (const module of modules) {
      const tables = Object.values(module).filter((value) => value?.__table);
      assert.ok(tables.length, "Schema module must declare at least one table");
      for (const table of tables) applyDeclaredSchema(db, table);
    }
  } finally {
    hooks.deregister();
  }
}

// Execute the declarations on local SQLite to catch duplicate names, illegal
// column combinations and malformed indexes. Telegram's migrator is exercised separately.
export function applyDeclaredSchema(db, table) {
  const quote = (identifier) => {
    assert.match(identifier, /^[a-z][a-z0-9_]*$/i)
    return `"${identifier}"`
  }
  const types = { integer: 'INTEGER', text: 'TEXT', real: 'REAL', blob: 'BLOB', boolean: 'INTEGER', json: 'TEXT' }
  const fields = Object.values(table.__columns).map((column) => {
    const type = types[column.type]
    assert.ok(type)
    const parts = [quote(column.name), type]
    if (column.pk) parts.push('PRIMARY KEY')
    if (column.pk?.autoIncrement) parts.push('AUTOINCREMENT')
    if (column.notNullable) parts.push('NOT NULL')
    if (column.isUnique) parts.push('UNIQUE')
    if (column.defaultValue !== undefined) {
      const value = column.defaultValue
      assert.ok(typeof value === 'string' || Number.isSafeInteger(value), `unsupported default on ${column.name}`)
      parts.push('DEFAULT', typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : String(value))
    }
    return parts.join(' ')
  })
  const indexes = []
  for (const extra of Object.values(table.__extras)) {
    if (extra.primaryKey) fields.push(`PRIMARY KEY (${extra.primaryKey.map(({ name }) => quote(name)).join(', ')})`)
    else {
      assert.ok(extra.name && extra.columns?.length, `unsupported extra on ${table.__table}`)
      indexes.push(extra)
    }
  }
  const name = quote(table.__table)
  db.exec(`CREATE TABLE ${name} (${fields.join(', ')})`)
  for (const index of indexes) {
    const columns = index.columns.map(({ name }) => quote(name)).join(', ')
    db.exec(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(index.name)} ON ${name} (${columns})`)
  }
}
