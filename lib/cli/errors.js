/**
 * Typed CLI failure with a stable exit code and machine-readable code.
 */
export class CliError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, exitCode?: number, details?: unknown }} [opts]
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = "CliError";
    this.code = opts.code ?? "CLI_ERROR";
    this.exitCode = opts.exitCode ?? 1;
    this.details = opts.details;
  }
}
