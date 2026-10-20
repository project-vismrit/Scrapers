// providers/index.js — Provider registry
//
// To add a new source:
//   1. Create providers/<name>.js that exports async lookup(phone)
//   2. Import it below and add it to the registry object.
//
// The lookup(phone) function must return:
//   { status, data: { name, carrier, address, email }, evidence, message }

import * as truecaller from "./truecaller.js";

const registry = {
  truecaller,
  // ← add future providers here, e.g.:
  // eyecon: await import("./eyecon.js"),
};

/**
 * Returns the provider object for a given source name, or null if unknown.
 * @param {string} source
 * @returns {{ lookup: (phone: string) => Promise<object> } | null}
 */
export function getProvider(source) {
  return registry[source] ?? null;
}
