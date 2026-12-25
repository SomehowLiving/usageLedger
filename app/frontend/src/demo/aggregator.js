/** Port of backend/aggregator.py: metering and pricing. */
import { floatText, intText, isNumber, isoFromUs, parseIsoUs, round, sum, toFloat, toInt } from "./python.js";

function getDotted(obj, path) {
  let cur = obj;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, part)) return null;
    cur = cur[part];
  }
  return cur;
}

/** "YYYY-MM" -> [start, end) as ISO strings. */
export function periodBounds(period) {
  const parts = period.split("-");
  if (parts.length !== 2) throw new TypeError("period must be YYYY-MM");
  const [y, m] = parts.map(toInt);
  const start = (year, month) => {
    if (year < 1 || year > 9999 || month < 1 || month > 12) throw new RangeError("period out of range");
    const text = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
    return isoFromUs(parseIsoUs(text));
  };
  return [start(y, m), m === 12 ? start(y + 1, 1) : start(y, m + 1)];
}

/** Dict keys and set members must be hashable, and True == 1 there. */
function hashable(v) {
  if (v !== null && typeof v === "object") throw new TypeError("unhashable value");
  return typeof v === "boolean" ? Number(v) : v;
}

const maxOf = (values) => values.reduce((a, b) => (b > a ? b : a));
const minOf = (values) => values.reduce((a, b) => (b < a ? b : a));

function groupValue(agg, bucket) {
  switch (agg) {
    case "COUNT": return bucket.count;
    case "SUM": return sum(bucket.values);
    case "MAX": return bucket.values.length ? maxOf(bucket.values) : 0;
    case "MIN": return bucket.values.length ? minOf(bucket.values) : 0;
    case "UNIQUE_COUNT": return bucket.uniques.size;
    case "LATEST": return bucket.latestVal || 0;
    default: return 0;
  }
}

export function aggregateMeter(store, customerId, meter, period) {
  const [start, end] = periodBounds(period);
  const events = store.usage_events.filter((e) =>
    e.customer_id === customerId && e.event_type === meter.event_type &&
    e.processing_status === "accepted" && e.occurred_at >= start && e.occurred_at < end);

  const { aggregation: agg, value_field: valueField } = meter;
  const groupBy = meter.group_by || [];
  const groups = new Map();
  let latestTs = null;
  let latest = 0;

  for (const ev of events) {
    const groupValues = groupBy.map((g) => getDotted(ev, `properties.${g}`));
    const key = JSON.stringify(groupValues.map(hashable));
    if (!groups.has(key)) {
      groups.set(key, {
        group: Object.fromEntries(groupBy.map((g, i) => [g, groupValues[i]])),
        values: [], count: 0, uniques: new Set(), latestTs: null, latestVal: null,
      });
    }
    const bucket = groups.get(key);
    bucket.count += 1;
    if (!valueField) continue;

    const v = getDotted(ev, valueField);
    if (v !== null) bucket.uniques.add(hashable(v));
    if (!isNumber(v)) continue;
    bucket.values.push(Number(v));
    if (bucket.latestTs === null || ev.occurred_at > bucket.latestTs) {
      bucket.latestTs = ev.occurred_at;
      bucket.latestVal = Number(v);
    }
    if (latestTs === null || ev.occurred_at > latestTs) {
      latestTs = ev.occurred_at;
      latest = Number(v);
    }
  }

  const breakdown = [...groups.values()].map((b) => ({
    group: b.group, value: groupValue(agg, b), event_count: b.count,
  }));
  const values = breakdown.map((b) => b.value);

  let value = 0;
  if (agg === "MAX") value = values.length ? maxOf(values) : 0;
  else if (agg === "MIN") value = values.length ? minOf(values) : 0;
  else if (agg === "LATEST") value = latest;
  else value = values.reduce((a, b) => a + b, 0);

  return { value, event_count: events.length, breakdown };
}

/** cfg[key]: a missing key raises. */
function required(cfg, key) {
  if (cfg === null || typeof cfg !== "object" || !Object.hasOwn(cfg, key)) throw new TypeError(`missing ${key}`);
  return cfg[key];
}

const withDefault = (cfg, key, fallback) => (Object.hasOwn(cfg, key) ? cfg[key] : fallback);

function divide(a, b) {
  if (b === 0) throw new RangeError("float division by zero");
  return a / b;
}

function tierList(cfg) {
  const tiers = required(cfg, "tiers");
  if (tiers === "" || (tiers && typeof tiers === "object" && !Object.keys(tiers).length)) return [];
  if (!Array.isArray(tiers)) throw new TypeError("tiers must be a list");
  return tiers;
}

/** t.get("up_to"): null or missing means no upper limit. */
function upTo(tier) {
  if (tier === null || typeof tier !== "object" || Array.isArray(tier)) throw new TypeError("tier must be an object");
  return withDefault(tier, "up_to", null);
}

export function calculateCharge(plan, usage) {
  const cfg = plan.config;
  const result = (charge, detail, billable = usage, included = 0) => ({
    charge: round(charge, 4), billable_units: billable, included_units: included, detail,
  });

  if (plan.model === "flat") {
    const per = toFloat(withDefault(cfg, "per_units", 1));
    const rate = toFloat(required(cfg, "rate"));
    return result(divide(usage, per) * rate, `₹${floatText(rate)} per ${intText(per)} units`);
  }

  if (plan.model === "tiered") {
    let remaining = usage;
    let prev = 0;
    let charge = 0;
    const lines = [];
    for (const tier of tierList(cfg)) {
      const limit = upTo(tier);
      const cap = limit === null ? Infinity : toFloat(limit);
      const applied = minOf([remaining, cap - prev]);
      if (applied > 0) {
        const line = applied * toFloat(required(tier, "rate"));
        charge += line;
        lines.push({ up_to: limit, rate: tier.rate, units: applied, amount: round(line, 4) });
        remaining -= applied;
        prev = cap;
      }
      if (remaining <= 0) break;
    }
    return result(charge, lines);
  }

  if (plan.model === "volume") {
    const tiers = tierList(cfg);
    let rate = toFloat(required(tiers[tiers.length - 1] ?? null, "rate"));
    for (const tier of tiers) {
      const limit = upTo(tier);
      if (limit === null || usage <= toFloat(limit)) {
        rate = toFloat(required(tier, "rate"));
        break;
      }
    }
    return result(usage * rate, `All units at ₹${floatText(rate)}`);
  }

  if (plan.model === "allowance") {
    const included = toFloat(withDefault(cfg, "included", 0));
    const rate = toFloat(required(cfg, "rate"));
    const per = toFloat(withDefault(cfg, "per_units", 1));
    const billable = maxOf([0, usage - included]);
    return result(
      divide(billable, per) * rate,
      `${intText(included)} included; ₹${floatText(rate)} per ${intText(per)} thereafter`,
      billable,
      minOf([included, usage]),
    );
  }

  // credit: the only other model a plan can be saved with
  const perUnit = toFloat(withDefault(cfg, "credits_per_unit", 1));
  const rate = toFloat(withDefault(cfg, "credit_rate", 0));
  return result(usage * perUnit * rate, `${floatText(perUnit)} credit(s)/unit @ ₹${floatText(rate)}/credit`);
}

export function customerUsage(store, customerId, period) {
  const planByMeter = new Map(store.pricing_plans.map((p) => [p.meter_slug, p]));
  const assigned = new Set(
    store.customer_plan_assignments.filter((a) => a.customer_id === customerId).map((a) => a.plan_id));

  let total = 0;
  const meters = store.meter_definitions.map((meter) => {
    const usage = aggregateMeter(store, customerId, meter, period);
    const plan = planByMeter.get(meter.slug) ?? null;
    let charge = { charge: 0, billable_units: 0, included_units: 0, detail: "no plan" };
    if (plan && (!assigned.size || assigned.has(plan.id))) {
      charge = calculateCharge(plan, usage.value);
      total += charge.charge;
    }
    return { meter, usage, plan, charge };
  });
  return { customer_id: customerId, period, meters, total_charge: round(total, 4) };
}
