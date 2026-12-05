import { createHash } from "node:crypto";

/**
 * @param {string | Buffer | Uint8Array} data
 * @returns {string}
 */
export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}
