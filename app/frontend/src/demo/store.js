/**
 * The demo's stand-in for MongoDB: one array per collection. There is only ever
 * one workspace here, so the backend's workspace_id filters have nothing to do.
 */
import { isoFromUs } from "./python.js";

export const EMPTY = {
  workspaces: [],
  api_keys: [],
  customers: [],
  meter_definitions: [],
  pricing_plans: [],
  customer_plan_assignments: [],
  usage_events: [],
  dead_letter_events: [],
  reconciliation_runs: [],
};

function randomBytes(count) {
  const bytes = new Uint8Array(count);
  if (globalThis.crypto?.getRandomValues) return globalThis.crypto.getRandomValues(bytes);
  return bytes.map(() => Math.random() * 256);
}

/** `clock` returns milliseconds and `random(n)` returns n bytes; both can be fixed for seeding and tests. */
export function createStore({ data = EMPTY, clock = Date.now, random = randomBytes } = {}) {
  const tables = Object.fromEntries(Object.keys(EMPTY).map((k) => [k, [...(data[k] || [])]]));
  const eventsById = new Map(tables.usage_events.map((e) => [e.external_event_id, e]));
  let lastUs = 0;

  return {
    ...tables,
    clock,
    random,

    /** Every call moves on by at least a microsecond, so newest-first lists keep their order. */
    nowUs() {
      lastUs = Math.max(Math.floor(this.clock() * 1000), lastUs + 1);
      return lastUs;
    },
    nowIso() {
      return isoFromUs(this.nowUs());
    },
    id(prefix) {
      const hex = Array.from(this.random(8), (b) => b.toString(16).padStart(2, "0")).join("");
      return `${prefix}_${hex}`;
    },
    /** secrets.token_urlsafe(24): 32 URL-safe characters. */
    apiKey() {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      return `ulk_${Array.from(this.random(32), (b) => alphabet[b % 64]).join("")}`;
    },
    findEvent(externalId) {
      return eventsById.get(externalId);
    },
    addEvent(event) {
      this.usage_events.push(event);
      eventsById.set(event.external_event_id, event);
    },
    /** delete_one / delete_many; returns how many rows went. */
    remove(table, matches) {
      const kept = this[table].filter((row) => !matches(row));
      const removed = this[table].length - kept.length;
      this[table] = kept;
      return removed;
    },
  };
}
