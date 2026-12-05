/**
 * Serial queue over Telegram DeviceStorage / SecureStorage callback APIs.
 *
 * One in-process FIFO orders native calls. A missing callback is an unknown
 * outcome and pauses further native operations until that callback arrives.
 */

/**
 * @typedef {object} StorageBackend
 * @property {(key: string, value: string, callback?: Function) => unknown} [setItem]
 * @property {(key: string, callback: Function) => unknown} [getItem]
 * @property {(key: string, callback?: Function) => unknown} [removeItem]
 * @property {(callback?: Function) => unknown} [clear]
 * @property {(key: string, callback?: Function) => unknown} [restoreItem]
 */

const NON_RETRYABLE = new Set([
  "WebAppMethodUnsupported", "RESTORE_REQUIRED", "KEY_INVALID",
  "STORAGE_FULL", "VALUE_INVALID", "QUOTA_EXCEEDED",
]);

function asError(error) {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * @param {StorageBackend} backend
 * @param {object} [options]
 * @param {number} [options.retries=1] Extra attempts after callback errors
 * @param {number} [options.timeoutMs=5000] Maximum callback wait per attempt
 * @param {number} [options.maxKeyLength=128]
 * @param {number} [options.maxValueLength=4096]
 * @returns {{
 *   setItem: (key: string, value: string) => Promise<boolean>,
 *   getItem: (key: string) => Promise<{ value: string | null, canRestore?: boolean }>,
 *   removeItem: (key: string) => Promise<boolean>,
 *   clear: () => Promise<boolean>,
 *   restoreItem: (key: string) => Promise<string | null>,
 *   pending: () => number,
 * }}
 */
export function createStorageQueue(backend, options = {}) {
  if (!backend || typeof backend !== "object") {
    throw new Error("createStorageQueue requires a storage backend object");
  }

  const retries = options.retries ?? 1;
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxKeyLength = options.maxKeyLength ?? 128;
  const maxValueLength = options.maxValueLength ?? 4096;

  /** @type {Promise<void>} */
  let chain = Promise.resolve();
  let pending = 0;
  let awaitingCallback = false;

  if (!Number.isSafeInteger(retries) || retries < 0) throw new Error("retries must be a nonnegative integer");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("timeoutMs must be a positive timer duration");
  }

  async function call(method, args) {
    if (awaitingCallback) {
      throw new Error("Previous native storage outcome is still unknown", { cause: "STORAGE_OUTCOME_UNKNOWN" });
    }
    const fn = backend[method];
    if (typeof fn !== "function") throw new Error(`storage method unavailable: ${method}`);

    for (let attempt = 0; ; attempt += 1) {
      const outcome = await new Promise((resolve, reject) => {
        let expired = false;
        let finished = false;
        const timer = setTimeout(() => {
          expired = true;
          awaitingCallback = true;
          reject(new Error("Native storage callback timed out", { cause: "STORAGE_TIMEOUT" }));
        }, timeoutMs);
        try {
          fn.call(backend, ...args, (error, ...values) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (expired) awaitingCallback = false;
            resolve({ error, values });
          });
        } catch (error) {
          finished = true;
          clearTimeout(timer);
          reject(asError(error));
        }
      });
      if (!outcome.error) return outcome.values;
      const error = asError(outcome.error);
      if (attempt === retries || NON_RETRYABLE.has(error.message)) throw error;
    }
  }

  /**
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function enqueue(task) {
    pending += 1;
    const run = chain.then(task);
    chain = run.then(
      () => {
        pending -= 1;
      },
      () => {
        pending -= 1;
      },
    );
    return run;
  }

  /**
   * @param {string} key
   */
  function assertKey(key) {
    if (typeof key !== "string" || key.length < 1 || key.length > maxKeyLength) {
      throw new Error(`storage key must be 1..${maxKeyLength} chars`);
    }
  }

  return {
    pending() {
      return pending;
    },

    setItem(key, value) {
      try {
        assertKey(key);
      } catch (error) {
        return Promise.reject(error);
      }
      if (typeof value !== "string") {
        return Promise.reject(new Error("storage value must be a string"));
      }
      if (value.length > maxValueLength) {
        return Promise.reject(
          new Error(`storage value exceeds ${maxValueLength} chars`),
        );
      }
      return enqueue(async () => {
        const [stored] = await call("setItem", [key, value]);
        return stored === true;
      });
    },

    getItem(key) {
      try {
        assertKey(key);
      } catch (error) {
        return Promise.reject(error);
      }
      return enqueue(async () => {
        const rest = await call("getItem", [key]);
        const value = rest[0] == null ? null : String(rest[0]);
        const canRestore = typeof rest[1] === "boolean" ? rest[1] : undefined;
        return { value, canRestore };
      });
    },

    removeItem(key) {
      try {
        assertKey(key);
      } catch (error) {
        return Promise.reject(error);
      }
      return enqueue(async () => {
        const [removed] = await call("removeItem", [key]);
        return removed === true;
      });
    },

    clear() {
      return enqueue(async () => {
        const [cleared] = await call("clear", []);
        return cleared === true;
      });
    },

    restoreItem(key) {
      try {
        assertKey(key);
      } catch (error) {
        return Promise.reject(error);
      }
      return enqueue(async () => {
        const [value] = await call("restoreItem", [key]);
        return value == null ? null : String(value);
      });
    },
  };
}
