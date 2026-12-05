/**
 * Serial queue over Telegram DeviceStorage / SecureStorage callback APIs.
 *
 * Justified because the native APIs are callback-based, undocumented for
 * concurrent overlapping calls, and commonly drop or reorder writes under load.
 * One in-process FIFO plus optional retries makes read/write sequences reliable.
 */

/**
 * @typedef {object} StorageBackend
 * @property {(key: string, value: string, callback?: Function) => unknown} [setItem]
 * @property {(key: string, callback: Function) => unknown} [getItem]
 * @property {(key: string, callback?: Function) => unknown} [removeItem]
 * @property {(callback?: Function) => unknown} [clear]
 * @property {(key: string, callback?: Function) => unknown} [restoreItem]
 */

/**
 * @param {StorageBackend} backend
 * @param {string} method
 * @param {unknown[]} args prefix args before the callback
 * @returns {Promise<unknown[]>} callback arguments after err (err is thrown)
 */
function callCallbackApi(backend, method, args) {
  const fn = backend?.[method];
  if (typeof fn !== "function") {
    return Promise.reject(new Error(`storage method unavailable: ${method}`));
  }
  return new Promise((resolve, reject) => {
    try {
      fn.call(backend, ...args, (error, ...rest) => {
        if (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        resolve(rest);
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * @param {() => Promise<unknown>} task
 * @param {number} retries
 * @returns {Promise<unknown>}
 */
async function withRetries(task, retries) {
  let attempt = 0;
  for (;;) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= retries) throw error;
      attempt += 1;
    }
  }
}

/**
 * @param {StorageBackend} backend
 * @param {object} [options]
 * @param {number} [options.retries=1] Extra attempts after the first failure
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
  const maxKeyLength = options.maxKeyLength ?? 128;
  const maxValueLength = options.maxValueLength ?? 4096;

  /** @type {Promise<void>} */
  let chain = Promise.resolve();
  let pending = 0;

  /**
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function enqueue(task) {
    pending += 1;
    const run = chain.then(() => withRetries(task, retries));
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
        const [stored] = await callCallbackApi(backend, "setItem", [key, value]);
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
        const rest = await callCallbackApi(backend, "getItem", [key]);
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
        const [removed] = await callCallbackApi(backend, "removeItem", [key]);
        return removed === true;
      });
    },

    clear() {
      return enqueue(async () => {
        const [cleared] = await callCallbackApi(backend, "clear", []);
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
        const [value] = await callCallbackApi(backend, "restoreItem", [key]);
        return value == null ? null : String(value);
      });
    },
  };
}
