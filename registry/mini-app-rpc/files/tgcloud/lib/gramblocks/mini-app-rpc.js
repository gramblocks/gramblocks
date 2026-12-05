/**
 * Server-side helpers for Mini App endpoints: bound input and structured refusals.
 *
 * Platform already authenticates callers via initData before the endpoint runs.
 * These helpers still enforce input shape and keep EndpointError parameters typed.
 */

/**
 * @typedef {object} BoundInputRules
 * @property {string[]} [allowKeys] When set, reject any other own enumerable key
 * @property {number} [maxKeys=32]
 * @property {number} [maxValues=256] Total values across the input, including containers
 * @property {number} [maxDepth=3]
 * @property {number} [maxStringLength=1024]
 * @property {number} [maxKeyLength=128]
 * @property {number} [maxArrayLength=32]
 * @property {boolean} [allowArrays=false]
 */

/**
 * @typedef {object} BoundInputFailure
 * @property {false} ok
 * @property {string} code
 * @property {string} message
 */

/**
 * @param {unknown} value
 * @param {number} depth
 * @param {BoundInputRules} rules
 * @param {string} path
 * @param {{ remaining: number }} budget
 * @returns {BoundInputFailure | null}
 */
function validateValue(value, depth, rules, path, budget) {
  if (budget.remaining-- <= 0) {
    return { ok: false, code: "INPUT_TOO_LARGE", message: "input exceeds maxValues" };
  }
  if (depth > (rules.maxDepth ?? 3)) {
    return {
      ok: false,
      code: "MAX_DEPTH",
      message: `input exceeds maxDepth at ${path || "root"}`,
    };
  }

  if (value === null || typeof value === "boolean" || typeof value === "number") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      return {
        ok: false,
        code: "NON_FINITE",
        message: `non-finite number at ${path || "root"}`,
      };
    }
    return null;
  }

  if (typeof value === "string") {
    if (value.length > (rules.maxStringLength ?? 1024)) {
      return {
        ok: false,
        code: "STRING_TOO_LONG",
        message: `string too long at ${path || "root"}`,
      };
    }
    return null;
  }

  if (Array.isArray(value)) {
    if (rules.allowArrays === false || rules.allowArrays == null) {
      return {
        ok: false,
        code: "ARRAY_FORBIDDEN",
        message: `arrays are not allowed at ${path || "root"}`,
      };
    }
    if (value.length > (rules.maxArrayLength ?? 32)) {
      return {
        ok: false,
        code: "ARRAY_TOO_LONG",
        message: `array too long at ${path || "root"}`,
      };
    }
    for (let i = 0; i < value.length; i++) {
      const nested = validateValue(value[i], depth + 1, rules, `${path}[${i}]`, budget);
      if (nested) return nested;
    }
    return null;
  }

  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return {
        ok: false,
        code: "NON_PLAIN",
        message: `non-plain object at ${path || "root"}`,
      };
    }
    const keys = Object.keys(/** @type {object} */ (value));
    if (keys.length > (rules.maxKeys ?? 32)) {
      return {
        ok: false,
        code: "TOO_MANY_KEYS",
        message: `too many keys at ${path || "root"}`,
      };
    }
    const allowed = depth === 0 ? rules.allowKeys : undefined;
    for (const key of keys) {
      if (key.length > (rules.maxKeyLength ?? 128)
          || key === "__proto__" || key === "constructor" || key === "prototype") {
        return { ok: false, code: "BAD_KEY", message: "input contains an unsupported key" };
      }
      if (allowed && !allowed.includes(key)) {
        return { ok: false, code: "UNEXPECTED_KEY", message: `unexpected key "${key}"` };
      }
      const nested = validateValue(
        /** @type {Record<string, unknown>} */ (value)[key],
        depth + 1,
        rules,
        path ? `${path}.${key}` : key,
        budget,
      );
      if (nested) return nested;
    }
    return null;
  }

  return {
    ok: false,
    code: "UNSUPPORTED_TYPE",
    message: `unsupported type at ${path || "root"}`,
  };
}

/**
 * Validate endpoint input against size/shape bounds.
 *
 * @param {unknown} input
 * @param {BoundInputRules} [rules]
 * @returns {{ ok: true, value: Record<string, unknown> } | BoundInputFailure}
 */
export function boundInput(input, rules = {}) {
  if (input === undefined || input === null) {
    return { ok: true, value: {} };
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      code: "NOT_OBJECT",
      message: "input must be a plain object",
    };
  }
  const failure = validateValue(input, 0, rules, "", { remaining: rules.maxValues ?? 256 });
  if (failure) return failure;
  return { ok: true, value: /** @type {Record<string, unknown>} */ (input) };
}

/**
 * Wrap an endpoint handler with input bounds. Inject EndpointError from `sdk`.
 *
 * @param {object} options
 * @param {new (message: string, parameters?: object) => Error} options.EndpointError
 * @param {(input: Record<string, unknown>, ctx: object) => Promise<unknown> | unknown} options.handler
 * @param {BoundInputRules} [options.rules]
 * @returns {(input: unknown, ctx: object) => Promise<unknown>}
 */
export function createRpcHandler(options) {
  const { EndpointError, handler, rules = {} } = options || {};
  if (typeof EndpointError !== "function") {
    throw new Error("createRpcHandler requires options.EndpointError from sdk");
  }
  if (typeof handler !== "function") {
    throw new Error("createRpcHandler requires options.handler");
  }

  return async function rpcEndpoint(input, ctx) {
    const checked = boundInput(input, rules);
    if (!checked.ok) {
      throw new EndpointError(checked.message, { code: checked.code });
    }
    return handler(checked.value, ctx);
  };
}
