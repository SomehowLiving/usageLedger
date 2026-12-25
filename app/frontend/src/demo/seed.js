/** Port of backend/seed.py: the "AI API Co" demo workspace, dated to the current month. */
import { ingestOne } from "./ingest.js";
import { US_PER_HOUR, isoFromUs, parseIsoUs } from "./python.js";

export const DEMO_API_KEY = "ulk_demo_secret_key_xyz";

const US_PER_DAY = 24 * US_PER_HOUR;
/** Days into the month of the last fixture event (4 + 19 * 0.3, rounded up). */
const FIXTURE_SPAN = 9.75;

const CUSTOMERS = [
  { external_id: "cust_123", name: "Acme Inc.", email: "billing@acme.test" },
  { external_id: "cust_456", name: "Beta Labs", email: "ops@beta.test" },
  { external_id: "cust_789", name: "Gamma Corp", email: "fin@gamma.test" },
];

const METERS = [
  { slug: "input_tokens", name: "Input Tokens", event_type: "llm_tokens", aggregation: "SUM",
    value_field: "properties.input_tokens", group_by: ["model"], unit_label: "tokens" },
  { slug: "output_tokens", name: "Output Tokens", event_type: "llm_tokens", aggregation: "SUM",
    value_field: "properties.output_tokens", group_by: ["model"], unit_label: "tokens" },
  { slug: "images", name: "Image Generations", event_type: "image_generation", aggregation: "COUNT",
    value_field: null, group_by: ["size"], unit_label: "images" },
  { slug: "api_requests", name: "API Requests", event_type: "api_request", aggregation: "COUNT",
    value_field: null, group_by: ["endpoint"], unit_label: "requests" },
];

const PLANS = [
  { name: "Input Tokens — Flat", meter_slug: "input_tokens", model: "flat",
    config: { rate: 0.001, per_units: 1000 } },
  { name: "Output Tokens — Flat", meter_slug: "output_tokens", model: "flat",
    config: { rate: 0.003, per_units: 1000 } },
  { name: "Images — Flat ₹2 each", meter_slug: "images", model: "flat",
    config: { rate: 2.0, per_units: 1 } },
  { name: "API Requests — 5k included + ₹0.01", meter_slug: "api_requests", model: "allowance",
    config: { included: 5000, rate: 0.01, per_units: 1 } },
];

function fixtures(nowUs, compact) {
  const now = isoFromUs(nowUs);
  const monthStart = parseIsoUs(`${now.slice(0, 7)}-01`);
  // The backend rejects events more than a day ahead, which early in a month is most of
  // these. Then they are squeezed into the days so far; after ten days nothing changes.
  const scale = Math.min(1, (nowUs - monthStart) / (FIXTURE_SPAN * US_PER_DAY));
  const ts = (days) => isoFromUs(monthStart + Math.round(days * scale * US_PER_DAY));
  const many = (count, make) => Array.from({ length: count }, (_, i) => make(i));
  const num = (i, width = 3) => String(i).padStart(width, "0");

  const acme = many(40, (i) => ({
    event_id: `evt_acme_tok_${num(i)}`,
    customer_id: "cust_123",
    event_type: "llm_tokens",
    timestamp: ts(0.1 + i * 0.2),
    properties: {
      model: i % 3 !== 0 ? "gpt-5" : "gpt-4",
      input_tokens: 2000 + i * 50,
      output_tokens: 700 + i * 20,
    },
  }));

  return [
    ...acme,
    // The same event sent twice, then the same id with a different payload
    acme[0],
    acme[1],
    { ...acme[2], properties: { ...acme[2].properties, input_tokens: 99999 } },
    ...many(12, (i) => ({
      event_id: `evt_beta_img_${num(i)}`,
      customer_id: "cust_456",
      event_type: "image_generation",
      timestamp: ts(1 + i * 0.5),
      properties: { size: i % 2 === 0 ? "1024x1024" : "512x512" },
    })),
    ...many(compact ? 200 : 5200, (i) => ({
      event_id: `evt_beta_api_${num(i, 5)}`,
      customer_id: "cust_456",
      event_type: "api_request",
      timestamp: ts(2 + i / 5000),
      properties: { endpoint: i % 2 ? "/generate" : "/embed", region: "ap-south-1" },
    })),
    ...many(compact ? 100 : 2400, (i) => ({
      event_id: `evt_gamma_api_${num(i, 5)}`,
      customer_id: "cust_789",
      event_type: "api_request",
      timestamp: ts(3 + i / 2500),
      properties: { endpoint: "/chat" },
    })),
    ...many(20, (i) => ({
      event_id: `evt_gamma_tok_${num(i)}`,
      customer_id: "cust_789",
      event_type: "llm_tokens",
      timestamp: ts(4 + i * 0.3),
      properties: { model: "gpt-5", input_tokens: 1200, output_tokens: 450 },
    })),
    // Late arrival: happened two days ago, sent now
    {
      event_id: "evt_late_001",
      customer_id: "cust_123",
      event_type: "llm_tokens",
      timestamp: isoFromUs(nowUs - 2 * US_PER_DAY),
      properties: { model: "gpt-5", input_tokens: 5000, output_tokens: 1500 },
    },
    // These four end up in the dead letter queue
    {
      event_id: "evt_invalid_neg",
      customer_id: "cust_123",
      event_type: "llm_tokens",
      timestamp: ts(5),
      properties: { model: "gpt-5", input_tokens: -100, output_tokens: 200 },
    },
    { event_id: "evt_invalid_missing", event_type: "llm_tokens", timestamp: ts(5), properties: {} },
    {
      event_id: "evt_unknown_cust",
      customer_id: "cust_NOTREAL",
      event_type: "llm_tokens",
      timestamp: ts(5.5),
      properties: { model: "gpt-5", input_tokens: 100, output_tokens: 50 },
    },
    {
      event_id: "evt_unknown_meter",
      customer_id: "cust_123",
      event_type: "weird_unknown_event",
      timestamp: ts(5.6),
      properties: { data: 1 },
    },
  ];
}

/** Fills an empty store. `compact` is the backend's smaller seed for its in-memory database. */
export function seed(store, { compact = false } = {}) {
  const wsId = store.id("ws");
  store.workspaces.push({ id: wsId, name: "AI API Co", currency: "INR", created_at: store.nowIso() });
  store.api_keys.push({
    id: store.id("ak"), workspace_id: wsId, key: DEMO_API_KEY, label: "primary", created_at: store.nowIso(),
  });
  for (const c of CUSTOMERS) {
    store.customers.push({
      id: store.id("cus"), workspace_id: wsId, ...c,
      contract_start: null, contract_end: null, created_at: store.nowIso(),
    });
  }
  for (const m of METERS) {
    store.meter_definitions.push({ id: store.id("mtr"), workspace_id: wsId, ...m, created_at: store.nowIso() });
  }
  for (const p of PLANS) {
    store.pricing_plans.push({
      id: store.id("plan"), workspace_id: wsId, currency: "INR", created_at: store.nowIso(), ...p,
    });
  }
  for (const c of CUSTOMERS) {
    for (const p of store.pricing_plans) {
      store.customer_plan_assignments.push({
        id: store.id("cpa"), workspace_id: wsId, customer_id: c.external_id, plan_id: p.id,
        starts_at: store.nowIso(), ends_at: null,
      });
    }
  }
  for (const event of fixtures(store.nowUs(), compact)) ingestOne(store, event);
}
