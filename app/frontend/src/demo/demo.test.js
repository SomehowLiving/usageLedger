/**
 * @jest-environment node
 *
 * recorded.json holds requests and the answers the real Python backend gave them
 * (MONGO_URL=mongomock://, so its smaller seed), with ids and clock times normalised.
 */
import { createNormaliser } from "./normalise.js";
import recorded from "./recorded.json";
import { seed } from "./seed.js";
import { handle } from "./server.js";
import { STATE_KEY, openState, saveState } from "./storage.js";
import { createStore } from "./store.js";

const KEY = "ulk_demo_secret_key_xyz";
const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

test("answers like the Python backend", () => {
  const store = createStore({ clock: () => recorded.recordedAt });
  seed(store, { compact: true });
  const normalise = createNormaliser();
  const saved = {};
  const fill = (text) => text && text.replace(/\{\{(.+?)\}\}/g, (_, path) =>
    path.split(".").reduce((o, k) => o[k], saved));

  for (const { method, path, key = KEY, body, csv, as, status, answer } of recorded.requests) {
    const url = new URL(`http://demo${fill(path)}`);
    const response = handle(store, {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      apiKey: fill(key),
      body: csv === undefined ? body : new TextEncoder().encode(csv),
    });
    const data = parse(response.text);
    if (as) saved[as] = data;
    expect({ method, path, status: response.status, answer: normalise(data) })
      .toEqual({ method, path, status, answer });
  }
});

function memoryStorage() {
  const items = new Map();
  return {
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => items.set(k, v),
  };
}

const get = (state, path) => parse(handle(state.store, { method: "GET", path, apiKey: KEY }).text);
const NOW = Date.UTC(2026, 11, 25);

test("a reload keeps the workspace, including what was added", () => {
  const storage = memoryStorage();
  const state = openState(storage, NOW);
  const event = {
    event_id: "evt_kept", customer_id: "cust_123", event_type: "api_request",
    timestamp: new Date().toISOString(), properties: {},
  };
  const answer = handle(state.store, { method: "POST", path: "/v1/events", apiKey: KEY, body: event });
  expect(parse(answer.text).accepted).toBe(1);
  saveState(storage, state);
  expect(storage.getItem(STATE_KEY).length).toBeLessThan(50000);

  const reloaded = openState(storage, NOW);
  expect(reloaded.isNew).toBeUndefined();
  for (const path of ["/v1/events", "/v1/workspace", "/v1/meters", "/v1/dead-letter-events"]) {
    expect(get(reloaded, path)).toEqual(get(state, path));
  }
});

test("starts again when the saved month is over or the data is from an old version", () => {
  const storage = memoryStorage();
  const first = openState(storage, NOW);
  expect(openState(storage, Date.UTC(2027, 0, 1)).isNew).toBe(true);

  saveState(storage, first);
  storage.setItem(STATE_KEY, storage.getItem(STATE_KEY).replace('"version":1', '"version":0'));
  expect(openState(storage, NOW).isNew).toBe(true);
});

test("works without storage, and early in a month", () => {
  const blocked = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("full"); },
  };
  for (const storage of [blocked, null]) {
    const state = openState(storage, Date.UTC(2026, 11, 1, 0, 5));
    expect(state.store.usage_events.length).toBeGreaterThan(7000);
    expect(state.store.dead_letter_events.length).toBe(5);
  }
});
