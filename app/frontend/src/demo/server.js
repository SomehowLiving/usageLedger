/** Port of backend/server.py: the /api routes, answering plain request objects from a store. */
import { customerUsage, periodBounds } from "./aggregator.js";
import { readCsv } from "./csv.js";
import { ingestBatch, ingestOne } from "./ingest.js";
import { round } from "./python.js";
import { runReconciliation } from "./reconciler.js";
import {
  CUSTOMER, EVENT, HttpError, METER, PLAN,
  readFile, readLimit, readModel, readModels, readOptionalObject,
} from "./validation.js";

const AGGREGATIONS = ["COUNT", "SUM", "MAX", "MIN", "UNIQUE_COUNT", "LATEST"];
const PRICING_MODELS = ["flat", "tiered", "volume", "allowance", "credit"];

const currentPeriod = (store) => store.nowIso().slice(0, 7);

/** .sort(field, -1).limit(limit); rows with the same value stay in insertion order. */
function newest(rows, field, limit) {
  const sorted = [...rows].sort((a, b) => (a[field] < b[field] ? 1 : a[field] > b[field] ? -1 : 0));
  return sorted.slice(0, Math.abs(limit) || undefined); // 0 means no limit
}

function csvEvents(text) {
  return readCsv(text).map((row) => {
    let properties;
    try {
      properties = JSON.parse(row.properties_json || "{}");
    } catch {
      properties = {};
    }
    const { event_id = null, customer_id = null, event_type = null, timestamp = null } = row;
    return { event_id, customer_id, event_type, timestamp, properties };
  });
}

function retry(store, letter) {
  const result = ingestOne(store, letter.raw_payload);
  letter.status = result.status === "rejected" ? "retried" : "resolved";
  letter.retried_at = store.nowIso();
  letter.last_result = result;
  return result;
}

function create(store, table, prefix, fields) {
  const doc = {
    id: store.id(prefix), workspace_id: store.workspaces[0].id, ...fields, created_at: store.nowIso(),
  };
  store[table].push(doc);
  return doc;
}

const ROUTES = [
  ["POST", "/v1/events", ({ store, body }) => {
    const r = ingestOne(store, readModel(body, EVENT));
    return {
      accepted: Number(r.status === "accepted"),
      duplicates: Number(r.status === "duplicate"),
      rejected: Number(r.status === "rejected"),
      result: r,
    };
  }],
  ["POST", "/v1/events/batch", ({ store, body }) => ingestBatch(store, readModels(body, EVENT))],
  ["POST", "/v1/events/csv", ({ store, body }) => ingestBatch(store, csvEvents(readFile(body)))],
  ["GET", "/v1/events", ({ store, query }) => {
    const limit = readLimit(query, 50);
    const events = store.usage_events.filter((e) =>
      (!query.status || e.processing_status === query.status) &&
      (!query.customer_id || e.customer_id === query.customer_id) &&
      (!query.event_type || e.event_type === query.event_type));
    return { events: newest(events, "received_at", limit) };
  }],

  ["POST", "/v1/customers", ({ store, body }) => {
    const fields = readModel(body, CUSTOMER);
    if (store.customers.some((c) => c.external_id === fields.external_id)) {
      throw new HttpError(409, "Customer already exists");
    }
    return create(store, "customers", "cus", fields);
  }],
  ["GET", "/v1/customers", ({ store }) => ({ customers: store.customers.slice(0, 1000) })],

  ["POST", "/v1/meters", ({ store, body }) => {
    const fields = readModel(body, METER);
    if (store.meter_definitions.some((m) => m.slug === fields.slug)) {
      throw new HttpError(409, "Meter slug already exists");
    }
    if (!AGGREGATIONS.includes(fields.aggregation)) throw new HttpError(400, "Invalid aggregation type");
    return create(store, "meter_definitions", "mtr", fields);
  }],
  ["GET", "/v1/meters", ({ store }) => ({ meters: store.meter_definitions.slice(0, 500) })],
  ["DELETE", "/v1/meters/:id", ({ store, id }) => {
    if (!store.remove("meter_definitions", (m) => m.id === id)) throw new HttpError(404, "Meter not found");
    return { deleted: true };
  }],

  ["POST", "/v1/pricing-plans", ({ store, body }) => {
    const fields = readModel(body, PLAN);
    if (!PRICING_MODELS.includes(fields.model)) throw new HttpError(400, "Invalid pricing model");
    return create(store, "pricing_plans", "plan", fields);
  }],
  ["GET", "/v1/pricing-plans", ({ store }) => ({ plans: store.pricing_plans.slice(0, 500) })],
  ["DELETE", "/v1/pricing-plans/:id", ({ store, id }) => {
    const removed = store.remove("pricing_plans", (p) => p.id === id);
    store.remove("customer_plan_assignments", (a) => a.plan_id === id);
    if (!removed) throw new HttpError(404, "Plan not found");
    return { deleted: true };
  }],

  ["GET", "/v1/usage/:id", ({ store, query, id }) =>
    customerUsage(store, id, query.period || currentPeriod(store))],

  ["POST", "/v1/reconciliation/run", ({ store, body }) =>
    runReconciliation(store, readOptionalObject(body).period || currentPeriod(store))],
  ["GET", "/v1/reconciliation", ({ store, query }) =>
    ({ runs: newest(store.reconciliation_runs, "started_at", readLimit(query, 20)) })],
  ["GET", "/v1/reconciliation/:id", ({ store, id }) => {
    const run = store.reconciliation_runs.find((r) => r.id === id);
    if (!run) throw new HttpError(404, "Run not found");
    return run;
  }],

  ["GET", "/v1/dead-letter-events", ({ store, query }) => {
    const limit = readLimit(query, 100);
    const letters = store.dead_letter_events.filter((d) => !query.status || d.status === query.status);
    return { events: newest(letters, "created_at", limit) };
  }],
  ["POST", "/v1/dead-letter-events/:id/retry", ({ store, id }) => {
    const letter = store.dead_letter_events.find((d) => d.id === id);
    if (!letter) throw new HttpError(404, "DLQ event not found");
    if (letter.status !== "pending") throw new HttpError(400, `DLQ event status is ${letter.status}`);
    const result = retry(store, letter);
    return { id, new_status: letter.status, result };
  }],
  ["POST", "/v1/dead-letter-events/bulk-retry", ({ store }) => {
    const pending = store.dead_letter_events.filter((d) => d.status === "pending").slice(0, 5000);
    pending.forEach((letter) => retry(store, letter));
    const resolved = pending.filter((letter) => letter.status === "resolved").length;
    return { processed: pending.length, resolved, still_failing: pending.length - resolved };
  }],

  ["GET", "/v1/workspace", ({ store }) =>
    ({ workspace: store.workspaces[0], api_keys: store.api_keys.slice(0, 50) })],
  ["POST", "/v1/workspace/keys", ({ store, body }) => {
    const { label = "additional" } = readOptionalObject(body);
    return create(store, "api_keys", "ak", { key: store.apiKey(), label });
  }],

  ["GET", "/v1/overview", ({ store, query }) => {
    const period = query.period || currentPeriod(store);
    const [start, end] = periodBounds(period);
    const accepted = store.usage_events.filter((e) =>
      e.processing_status === "accepted" && e.occurred_at >= start && e.occurred_at < end);
    const daily = new Map();
    for (const e of accepted) {
      const day = e.occurred_at.slice(0, 10);
      daily.set(day, (daily.get(day) || 0) + 1);
    }
    const mrr = store.customers.slice(0, 1000)
      .reduce((total, c) => total + customerUsage(store, c.external_id, period).total_charge, 0);
    return {
      period,
      accepted_events: accepted.length,
      duplicates_blocked: store.usage_events.filter((e) => e.processing_status === "duplicate").length,
      dlq_total: store.dead_letter_events.length,
      dlq_pending: store.dead_letter_events.filter((d) => d.status === "pending").length,
      customers: store.customers.length,
      meters: store.meter_definitions.length,
      plans: store.pricing_plans.length,
      mrr_estimate: round(mrr, 2),
      daily_events: [...daily].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, count]) => ({ day, count })),
    };
  }],
].map(([method, path, handler]) => ({
  method, handler, pattern: new RegExp(`^${path.replace(":id", "(?<id>[^/]+)")}$`),
}));

function checkApiKey(store, apiKey) {
  if (!apiKey) throw new HttpError(401, "Missing X-API-Key header");
  if (!store.api_keys.some((k) => k.key === apiKey)) throw new HttpError(401, "Invalid API key");
}

/**
 * Answers one request. `path` starts after /api and is percent-decoded, `query` holds
 * strings, `body` is parsed JSON (or the file's bytes for the CSV route).
 * Returns { status, text }, the text being JSON except for a crash, as with FastAPI.
 */
export function handle(store, { method, path, query = {}, apiKey, body }) {
  try {
    if (path === "/" && method === "GET") return json(200, { service: "UsageLedger", status: "ok" });
    const matches = ROUTES.filter((r) => r.pattern.test(path));
    if (!matches.length) throw new HttpError(404, "Not Found");
    const route = matches.find((r) => r.method === method);
    if (!route) throw new HttpError(405, "Method Not Allowed");
    checkApiKey(store, apiKey);
    const { id } = path.match(route.pattern).groups || {};
    return json(200, route.handler({ store, query, body, id }));
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { detail: e.detail });
    return { status: 500, text: "Internal Server Error" };
  }
}

function json(status, value) {
  const text = JSON.stringify(value, (key, v) => {
    if (typeof v === "number" && !Number.isFinite(v)) throw new RangeError("not JSON compliant");
    return v;
  });
  return { status, text };
}
