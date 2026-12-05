/**
 * Platform-shaped sdk/db stub for verifying schema fragments load.
 * Mirrors the documented table()/column builders; .references() throws.
 */

class Column {
  constructor(type, name, opts = {}) {
    this.type = type;
    this.name = name;
    this.mode = opts.mode;
  }
  primaryKey(opts = {}) {
    this.pk = opts;
    return this;
  }
  notNull() {
    this.notNullable = true;
    return this;
  }
  unique() {
    this.isUnique = true;
    return this;
  }
  default(value) {
    this.defaultValue = value;
    return this;
  }
  references() {
    throw new Error("Foreign keys are not supported (.references())");
  }
}

const column = (type) => (name, opts) => new Column(type, name, opts);
export const integer = column("integer");
export const text = column("text");
export const real = column("real");
export const float = real;
export const blob = column("blob");
export const boolean = column("boolean");
export const json = column("json");

export function index(name) {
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

export function uniqueIndex(name) {
  const idx = index(name);
  idx.unique = true;
  return idx;
}

export const primaryKey = ({ columns }) => ({ primaryKey: columns });
export function foreignKey() {
  throw new Error("Foreign keys are not supported (foreignKey())");
}

export function sql(strings, ...values) {
  return { isSql: true, strings: [...strings], values };
}
sql.raw = (s) => ({ isSql: true, strings: [String(s)], values: [] });

export function table(name, columns, extras) {
  if (typeof name !== "string" || !name) throw new Error("table name required");
  if (!columns || typeof columns !== "object") throw new Error("columns required");
  const t = { __table: name, __columns: columns };
  for (const [key, col] of Object.entries(columns)) {
    col.name ??= key;
    col.key = key;
    t[key] = col;
  }
  t.__extras = extras ? extras(t) : {};
  if (!t.__extras || typeof t.__extras !== "object" || Array.isArray(t.__extras)) {
    throw new TypeError(`${name} extras must be a named record`);
  }
  return t;
}
