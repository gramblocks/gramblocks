/**
 * Resolve bare `sdk/db` imports to the local mock during schema verification.
 */
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mockUrl = pathToFileURL(join(here, "sdk-db-mock.mjs")).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "sdk/db") {
    return { shortCircuit: true, url: mockUrl };
  }
  return nextResolve(specifier, context);
}
