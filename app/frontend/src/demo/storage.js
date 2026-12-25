/**
 * Keeps the demo workspace in localStorage. The seeded events are thousands of rows
 * that never change, so only what they were generated from is saved, along with the
 * events added since and the other collections.
 */
import { isoFromUs } from "./python.js";
import { seed } from "./seed.js";
import { createStore } from "./store.js";

export const STATE_KEY = "ul_demo_state";
/** Raise this when the seed or the shape of the saved data changes. */
const VERSION = 1;

const month = (ms) => isoFromUs(ms * 1000).slice(0, 7);

/** Repeatable bytes (mulberry32), so the seeded rows get the same ids on every load. */
function seededBytes(number) {
  let a = number;
  return (count) => Uint8Array.from({ length: count }, () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) & 255;
  });
}

function build({ seededAt, seedNumber, tables = {}, events = [] }) {
  const store = createStore();
  const { clock, random } = store;
  store.clock = () => seededAt;
  store.random = seededBytes(seedNumber);
  seed(store);
  const origin = { seededAt, seedNumber, eventCount: store.usage_events.length };
  Object.assign(store, tables);
  events.forEach((e) => store.addEvent(e));
  Object.assign(store, { clock, random });
  return { store, origin };
}

/** The saved workspace, or a new one when there is none, it is outdated or it cannot be read. */
export function openState(storage, now = Date.now()) {
  try {
    const saved = JSON.parse(storage.getItem(STATE_KEY));
    if (saved?.version === VERSION && month(saved.seededAt) === month(now)) return build(saved);
  } catch {
    // Storage is blocked or the data is damaged: start again below.
  }
  const state = { ...build({ seededAt: now, seedNumber: Math.floor(Math.random() * 2 ** 32) }), isNew: true };
  saveState(storage, state);
  return state;
}

/** When the browser blocks storage or it is full, changes last until the page is reloaded. */
export function saveState(storage, { store, origin }) {
  const { eventCount, ...seededFrom } = origin;
  const {
    workspaces, api_keys, customers, meter_definitions, pricing_plans,
    customer_plan_assignments, dead_letter_events, reconciliation_runs,
  } = store;
  try {
    storage.setItem(STATE_KEY, JSON.stringify({
      version: VERSION,
      ...seededFrom,
      tables: {
        workspaces, api_keys, customers, meter_definitions, pricing_plans,
        customer_plan_assignments, dead_letter_events, reconciliation_runs,
      },
      events: store.usage_events.slice(eventCount),
    }));
  } catch {
    // Keep going in memory.
  }
}
