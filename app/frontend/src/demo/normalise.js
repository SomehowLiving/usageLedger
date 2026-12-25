/** Test helper: replaces random ids, keys and clock times so that two runs can be compared. */

const TIME_FIELDS = ["created_at", "received_at", "started_at", "completed_at", "retried_at"];
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/;
const ID = /\b(ws|ak|cus|mtr|plan|cpa|ue|dlq|rec)_[0-9a-f]{16}\b|\bulk_[\w-]{32}(?![\w-])/g;

/** Ids become "<mtr 3>", numbered in the order they appear, so references between records still show. */
export function createNormaliser() {
  const names = new Map();
  const counts = {};
  const rename = (text) => text.replace(ID, (id) => {
    if (!names.has(id)) {
      const kind = id.split("_")[0];
      counts[kind] = (counts[kind] || 0) + 1;
      names.set(id, `<${kind} ${counts[kind]}>`);
    }
    return names.get(id);
  });

  return function normalise(value, field) {
    if (typeof value === "string") {
      return TIME_FIELDS.includes(field) && TIME.test(value) ? "<time>" : rename(value);
    }
    if (Array.isArray(value)) return value.map((v) => normalise(v));
    if (value === null || typeof value !== "object") return value;
    const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v, k)]));
    // Seeded as "two days before now", to the microsecond
    if (out.external_event_id === "evt_late_001") return { ...out, occurred_at: "<late>", payload_hash: "<late>" };
    // Pydantic links its version's documentation in validation errors
    if (out.type && out.loc) delete out.url;
    return out;
  };
}
