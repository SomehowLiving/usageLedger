/** Port of backend/ingest.py: validation, idempotency and the dead letter queue. */
import { US_PER_HOUR, canonicalJson, isNumber, isoFromUs, parseIsoUs, sha256 } from "./python.js";

function checkTimestamp(store, text) {
  // Same as the backend: only a "Z" suffix is expected, but every "Z" is replaced.
  const us = parseIsoUs(text.replaceAll("Z", "+00:00"));
  if (us === null) return { code: "INVALID_TIMESTAMP" };
  const now = store.nowUs();
  if (us > now + 24 * US_PER_HOUR) return { code: "FUTURE_TIMESTAMP" };
  if (us < now - 365 * 2 * 24 * US_PER_HOUR) return { code: "ANCIENT_TIMESTAMP" };
  return { occurredAt: isoFromUs(us) };
}

/** Python's truthiness, for the "or {}" and "if not x" checks. */
export function truthy(v) {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === "object") return Object.keys(v).length > 0;
  return Boolean(v);
}

function checkProperties(properties) {
  if (typeof properties !== "object" || Array.isArray(properties)) {
    // A CSV row can hold any JSON here. The backend fails with a 500 on it too.
    throw new TypeError("properties has no items()");
  }
  return Object.entries(properties)
    .filter(([, v]) => isNumber(v) && v < 0)
    .map(([k]) => ({ field: `properties.${k}`, code: "INVALID_NUMBER", message: `${k} cannot be negative` }));
}

function addDeadLetter(store, payload, reason, errors) {
  store.dead_letter_events.push({
    id: store.id("dlq"),
    workspace_id: store.workspaces[0].id,
    raw_payload: payload,
    reason,
    errors,
    status: "pending",
    created_at: store.nowIso(),
    retried_at: null,
  });
}

export function ingestOne(store, payload) {
  const errors = [];
  const eventId = payload.event_id ?? null;
  const { customer_id: customerId, event_type: eventType, timestamp } = payload;
  const properties = truthy(payload.properties) ? payload.properties : {};

  for (const field of ["event_id", "customer_id", "event_type", "timestamp"]) {
    if (!payload[field]) errors.push({ field, code: "REQUIRED", message: `${field} is required` });
  }

  let occurredAt = null;
  if (timestamp) {
    const checked = checkTimestamp(store, timestamp);
    if (checked.code) {
      errors.push({ field: "timestamp", code: checked.code, message: `timestamp ${checked.code}` });
    } else {
      occurredAt = checked.occurredAt;
    }
  }
  errors.push(...checkProperties(properties));

  if (errors.length) {
    addDeadLetter(store, payload, "FAILED_SCHEMA", errors);
    return { event_id: eventId, status: "rejected", errors };
  }

  let unknown = null;
  if (!store.customers.some((c) => c.external_id === customerId)) unknown = "UNKNOWN_CUSTOMER";
  else if (!store.meter_definitions.some((m) => m.event_type === eventType)) unknown = "UNKNOWN_METER";
  if (unknown) {
    const field = unknown === "UNKNOWN_CUSTOMER" ? "customer_id" : "event_type";
    addDeadLetter(store, payload, unknown, [{ field, code: unknown, message: unknown }]);
    return { event_id: eventId, status: "rejected", errors: [{ code: unknown, message: unknown }] };
  }

  const hash = sha256(canonicalJson(payload));
  const existing = store.findEvent(eventId);
  if (existing) {
    if (existing.payload_hash === hash) return { event_id: eventId, status: "duplicate" };
    addDeadLetter(store, payload, "IDEMPOTENCY_CONFLICT", [{
      field: "event_id",
      code: "IDEMPOTENCY_CONFLICT",
      message: "Same event_id with a different payload was already ingested",
    }]);
    return { event_id: eventId, status: "rejected", errors: [{ code: "IDEMPOTENCY_CONFLICT" }] };
  }

  store.addEvent({
    id: store.id("ue"),
    workspace_id: store.workspaces[0].id,
    external_event_id: eventId,
    customer_id: customerId,
    event_type: eventType,
    occurred_at: occurredAt,
    received_at: store.nowIso(),
    properties,
    payload_hash: hash,
    processing_status: "accepted",
  });
  return { event_id: eventId, status: "accepted" };
}

export function ingestBatch(store, events) {
  const details = events.map((e) => ingestOne(store, e));
  const count = (status) => details.filter((d) => d.status === status).length;
  return {
    accepted: count("accepted"),
    duplicates: count("duplicate"),
    rejected: count("rejected"),
    details,
  };
}
