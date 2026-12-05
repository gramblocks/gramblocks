/**
 * Promisified Telegram.WebApp.Serverless.call with plain-object input checks
 * and structured error mapping for EndpointError / platform failures.
 */

/**
 * @typedef {object} RpcPlatformError
 * @property {string} message
 * @property {string} [type]
 * @property {number} [status]
 * @property {object} [parameters]
 */

export class RpcCallError extends Error {
  /**
   * @param {string} message
   * @param {{ type?: string, status?: number, parameters?: object, cause?: unknown }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = "RpcCallError";
    this.type = details.type;
    this.status = details.status;
    this.parameters = details.parameters;
    if (details.cause !== undefined) {
      this.cause = details.cause;
    }
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * @param {string} name
 * @returns {boolean}
 */
export function isEndpointName(name) {
  return typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

/**
 * Call a Telegram Serverless endpoint by name.
 *
 * @param {object} webApp Telegram.WebApp (or a test fake)
 * @param {string} name Endpoint module name (e.g. getProfile)
 * @param {Record<string, unknown>} [input] Optional plain JSON object
 * @returns {Promise<unknown>}
 */
export function callEndpoint(webApp, name, input) {
  if (!webApp?.Serverless || typeof webApp.Serverless.call !== "function") {
    return Promise.reject(
      new RpcCallError("Telegram.WebApp.Serverless.call is unavailable", {
        type: "UNAVAILABLE",
        status: 0,
      }),
    );
  }
  if (!isEndpointName(name)) {
    return Promise.reject(
      new RpcCallError("invalid endpoint name", {
        type: "INVALID_NAME",
        status: 0,
      }),
    );
  }
  if (input !== undefined && !isPlainObject(input)) {
    return Promise.reject(
      new RpcCallError("input must be a plain object when provided", {
        type: "INVALID_INPUT",
        status: 0,
      }),
    );
  }

  return new Promise((resolve, reject) => {
    const callback = (error, result) => {
      if (error) {
        reject(
          new RpcCallError(error.message || "Serverless.call failed", {
            type: error.type,
            status: typeof error.status === "number" ? error.status : 0,
            parameters:
              error.parameters && typeof error.parameters === "object"
                ? error.parameters
                : undefined,
            cause: error,
          }),
        );
        return;
      }
      resolve(result);
    };

    try {
      if (input === undefined) {
        webApp.Serverless.call(name, callback);
      } else {
        webApp.Serverless.call(name, input, callback);
      }
    } catch (cause) {
      reject(
        new RpcCallError(
          cause instanceof Error ? cause.message : String(cause),
          { type: "THROW", status: 0, cause },
        ),
      );
    }
  });
}
