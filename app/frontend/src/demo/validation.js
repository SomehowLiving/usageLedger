/** The request checks FastAPI and Pydantic do before a handler runs, with the same 422 bodies. */

export class HttpError extends Error {
  constructor(status, detail) {
    super(typeof detail === "string" ? detail : "Validation error");
    this.status = status;
    this.detail = detail;
  }
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const problem = (type, loc, msg, input) => ({ type, loc, msg, input });

const TYPES = {
  string: (v, loc) => (typeof v === "string" ? [] : [problem("string_type", loc, "Input should be a valid string", v)]),
  object: (v, loc) => (isObject(v) ? [] : [problem("dict_type", loc, "Input should be a valid dictionary", v)]),
  strings: (v, loc) => (Array.isArray(v)
    ? v.flatMap((item, i) => TYPES.string(item, [...loc, i]))
    : [problem("list_type", loc, "Input should be a valid list", v)]),
};

/** Field spec: { type, required, nullable, fallback }. Unknown fields are dropped, as Pydantic does. */
const text = { type: "string", required: true };
const optionalText = { type: "string", nullable: true, fallback: () => null };

export const EVENT = {
  event_id: text, customer_id: text, event_type: text, timestamp: text,
  properties: { type: "object", fallback: () => ({}) },
};
export const CUSTOMER = {
  external_id: text, name: text, email: optionalText, contract_start: optionalText, contract_end: optionalText,
};
export const METER = {
  slug: text, name: text, event_type: text, aggregation: text, value_field: optionalText,
  group_by: { type: "strings", fallback: () => [] },
  unit_label: { type: "string", fallback: () => "units" },
};
export const PLAN = {
  name: text, meter_slug: text, model: text,
  config: { type: "object", fallback: () => ({}) },
  currency: { type: "string", fallback: () => "INR" },
};

function check(body, fields, loc, errors) {
  if (!isObject(body)) {
    errors.push(problem("model_attributes_type", loc,
      "Input should be a valid dictionary or object to extract fields from", body));
    return null;
  }
  const out = {};
  for (const [name, field] of Object.entries(fields)) {
    if (!Object.hasOwn(body, name)) {
      if (field.required) errors.push(problem("missing", [...loc, name], "Field required", body));
      else out[name] = field.fallback();
      continue;
    }
    const value = body[name];
    if (!(value === null && field.nullable)) errors.push(...TYPES[field.type](value, [...loc, name]));
    out[name] = value;
  }
  return out;
}

function finish(errors, value) {
  if (errors.length) throw new HttpError(422, errors);
  return value;
}

const missing = (loc) => new HttpError(422, [problem("missing", loc, "Field required", null)]);

export function readModel(body, fields) {
  if (body === undefined || body === null) throw missing(["body"]);
  const errors = [];
  return finish(errors, check(body, fields, ["body"], errors));
}

export function readModels(body, fields) {
  if (body === undefined || body === null) throw missing(["body"]);
  if (!Array.isArray(body)) {
    throw new HttpError(422, [problem("list_type", ["body"], "Input should be a valid list", body)]);
  }
  const errors = [];
  return finish(errors, body.map((item, i) => check(item, fields, ["body", i], errors)));
}

/** An optional JSON object body. */
export function readOptionalObject(body) {
  if (body === undefined || body === null) return {};
  return finish(TYPES.object(body, ["body"]), body);
}

/** The uploaded bytes as text. A byte order mark is kept and bad UTF-8 throws, as in Python. */
export function readFile(body) {
  if (body === undefined || body === null) throw missing(["body", "file"]);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
}

export function readLimit(query, fallback) {
  if (query.limit === undefined) return fallback;
  if (!/^\s*[+-]?\d+\s*$/.test(query.limit)) {
    throw new HttpError(422, [problem("int_parsing", ["query", "limit"],
      "Input should be a valid integer, unable to parse string as an integer", query.limit)]);
  }
  return Number(query.limit);
}
