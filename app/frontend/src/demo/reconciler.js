/** Port of backend/reconciler.py: raw events against metered usage against charges. */
import { aggregateMeter, calculateCharge, periodBounds } from "./aggregator.js";
import { round } from "./python.js";

export function runReconciliation(store, period) {
  const [start, end] = periodBounds(period);
  const customerIds = new Set(store.customers.map((c) => c.external_id));
  const meterTypes = new Set(store.meter_definitions.map((m) => m.event_type));
  const rawEvents = store.usage_events.filter((e) =>
    e.processing_status === "accepted" && e.occurred_at >= start && e.occurred_at < end);

  const rawCounts = new Map();
  const countKey = (customer, type) => JSON.stringify([customer, type]);
  const unknownCustomers = new Set();
  const unknownMeters = new Set();
  for (const ev of rawEvents) {
    const key = countKey(ev.customer_id, ev.event_type);
    rawCounts.set(key, (rawCounts.get(key) || 0) + 1);
    if (!customerIds.has(ev.customer_id)) unknownCustomers.add(ev.customer_id);
    if (!meterTypes.has(ev.event_type)) unknownMeters.add(ev.event_type);
  }

  const issues = [];
  let totalUnits = 0;
  let totalCharge = 0;
  for (const { external_id: customer } of store.customers) {
    for (const meter of store.meter_definitions) {
      const result = aggregateMeter(store, customer, meter, period);
      const metered = result.event_count;
      const raw = rawCounts.get(countKey(customer, meter.event_type)) || 0;
      if (metered !== raw) {
        issues.push({
          customer_id: customer,
          meter_slug: meter.slug,
          code: "EVENT_COUNT_MISMATCH",
          raw_value: raw,
          metered_value: metered,
          difference: raw - metered,
          message: `Raw event count ${raw} != metered count ${metered}`,
        });
      }
      totalUnits += result.value;
      // The first plan for the meter, assigned or not. Customer usage takes the last one.
      const plan = store.pricing_plans.find((p) => p.meter_slug === meter.slug);
      if (plan) {
        totalCharge += calculateCharge(plan, result.value).charge;
      } else if (result.value > 0) {
        issues.push({
          customer_id: customer,
          meter_slug: meter.slug,
          code: "UNPRICED_USAGE",
          raw_value: result.value,
          metered_value: result.value,
          difference: 0,
          message: `No pricing plan for meter ${meter.slug}`,
        });
      }
    }
  }
  for (const customer of unknownCustomers) {
    issues.push({
      customer_id: customer, meter_slug: null, code: "UNKNOWN_CUSTOMER",
      raw_value: 0, metered_value: 0, difference: 0,
      message: `Customer ${customer} not registered`,
    });
  }
  for (const type of unknownMeters) {
    issues.push({
      customer_id: "*", meter_slug: type, code: "UNKNOWN_METER",
      raw_value: 0, metered_value: 0, difference: 0,
      message: `Event type '${type}' has no meter definition`,
    });
  }

  const duplicates = store.usage_events.filter((e) =>
    e.processing_status === "duplicate" && e.received_at >= start && e.received_at < end).length;

  const run = {
    workspace_id: store.workspaces[0].id,
    period,
    started_at: store.nowIso(),
    completed_at: store.nowIso(),
    status: issues.length ? "mismatch" : "match",
    summary: {
      total_raw_events: rawEvents.length,
      duplicates_blocked: duplicates,
      total_metered_units: round(totalUnits, 4),
      total_estimated_charge: round(totalCharge, 4),
      unknown_customers: unknownCustomers.size,
      unknown_meters: unknownMeters.size,
      issue_count: issues.length,
    },
    issues,
    id: store.id("rec"),
  };
  store.reconciliation_runs.push(run);
  return run;
}
