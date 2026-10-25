// providers/index.js — Provider registry
//
// To add a new source:
//   1. Create providers/<name>.js that exports async lookup(phone)
//   2. Import it below and add it to the registry object.
//
// The lookup(phone) function must return:
//   { status, data: { name, carrier, address, email }, evidence, message }

import * as truecaller  from "./truecaller/truecaller.js";
import * as getcontact  from "./getcontact/getcontact.js";
import * as justdial    from "./justdial.js";

const registry = {
  truecaller,
  getcontact,
  justdial,
  // ← add future providers here
};

/**
 * Returns the provider object for a given source name, or null if unknown.
 * @param {string} source
 * @returns {{ lookup: (phone: string) => Promise<object> } | null}
 */
export function getProvider(source) {
  return registry[source] ?? null;
}

/**
 * Returns all registered provider names.
 * @returns {string[]}
 */
export function getAllProviderNames() {
  return Object.keys(registry);
}

/**
 * Returns the full registry (name → provider).
 * @returns {Record<string, { lookup: (phone: string) => Promise<object> }>}
 */
export function getAllProviders() {
  return { ...registry };
}
