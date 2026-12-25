/**
 * The few Python behaviours the backend's answers depend on: ISO timestamps with
 * microseconds, float formatting, half-even rounding, compensated sums and the
 * canonical JSON that payload hashes are taken from. Values match Python 3.12.
 */

// ---------- time (whole microseconds since the epoch, UTC) ----------

const US_PER_DAY = 86400e6;
export const US_PER_HOUR = 3600e6;
const pad = (n, width) => String(n).padStart(width, "0");

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y, m) {
  return m === 2 && isLeap(y) ? 29 : [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}

/** Days since 1970-01-01. Not Date.UTC, which reads years 0-99 as 19xx. */
function daysFromCivil(y, m, d) {
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return Math.round(date.getTime() / 86400000);
}

/** datetime.isoformat() for a UTC datetime: the fraction is left out when it is zero. */
export function isoFromUs(us) {
  const seconds = Math.floor(us / 1e6);
  const micros = us - seconds * 1e6;
  const d = new Date(seconds * 1000);
  const date = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
  const time = `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}`;
  return `${date}T${time}${micros ? `.${pad(micros, 6)}` : ""}+00:00`;
}

const isDigit = (c) => c !== undefined && c >= "0" && c <= "9";

function digits(chars, pos, count) {
  let value = 0;
  for (let i = pos; i < pos + count; i++) {
    if (!isDigit(chars[i])) return null;
    value = value * 10 + Number(chars[i]);
  }
  return value;
}

/** Where the date ends: 2026-12-25, 20261225, 2026-W52, 2026-W52-5, 2026W52 and 2026W525 are all valid. */
function dateLength(chars) {
  const len = chars.length;
  if (len === 7) return 7;
  if (chars[4] === "-") {
    if (chars[5] !== "W") return 10;
    if (len > 8 && chars[8] === "-") {
      if (len === 9) return -1;
      return len > 10 && isDigit(chars[10]) ? 8 : 10;
    }
    return 8;
  }
  if (chars[4] === "W") {
    let i = 7;
    while (i < len && isDigit(chars[i])) i++;
    if (i < 9) return i;
    return i % 2 === 0 ? 7 : 8;
  }
  return 8;
}

function parseDate(chars) {
  const year = digits(chars, 0, 4);
  if (year === null || year < 1) return null;
  const sep = chars[4] === "-";
  let pos = sep ? 5 : 4;

  if (chars[pos] === "W") {
    const week = digits(chars, pos + 1, 2);
    if (week === null) return null;
    pos += 3;
    let day = 1;
    if (pos < chars.length) {
      if ((chars[pos] === "-") !== sep) return null;
      if (sep) pos++;
      day = digits(chars, pos, 1);
      if (day === null || pos + 1 !== chars.length) return null;
    }
    const jan1 = daysFromCivil(year, 1, 1);
    const weekday = (((jan1 + 3) % 7) + 7) % 7; // 0 = Monday
    const longYear = weekday === 3 || (weekday === 2 && isLeap(year));
    if (week < 1 || week > (longYear ? 53 : 52) || day < 1 || day > 7) return null;
    const firstMonday = jan1 - weekday + (weekday > 3 ? 7 : 0);
    return firstMonday + (week - 1) * 7 + (day - 1);
  }

  const month = digits(chars, pos, 2);
  pos += 2;
  if (sep && chars[pos++] !== "-") return null;
  const day = digits(chars, pos, 2);
  if (month === null || day === null || pos + 2 !== chars.length) return null;
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return daysFromCivil(year, month, day);
}

/** HH[:MM[:SS[.ffffff]]], with or without colons. `rest` is true when characters were left over. */
function parseClock(chars, start, end) {
  const parts = [0, 0, 0];
  let pos = start;
  let sep = true;
  for (let i = 0; i < 3; i++) {
    const value = digits(chars, pos, 2);
    if (value === null) return null;
    parts[i] = value;
    const next = chars[pos + 2];
    pos += 3;
    if (i === 0) sep = next === ":";
    if (pos >= end) return { parts, micros: 0, rest: next !== undefined };
    if (sep && next === ":") continue;
    if (next === "." || next === ",") break;
    if (sep) return null;
    pos--;
  }
  const count = Math.min(6, end - pos);
  let micros = digits(chars, pos, count);
  if (micros === null) return null;
  micros *= 10 ** (6 - count);
  pos += count;
  while (isDigit(chars[pos])) pos++;
  return { parts, micros, rest: pos < chars.length };
}

/** datetime.fromisoformat(), naive values read as UTC. Returns microseconds, or null when invalid. */
export function parseIsoUs(text) {
  const chars = Array.from(text);
  if (chars.length < 7) return null;
  const split = dateLength(chars);
  if (split < 0) return null;
  const days = parseDate(chars.slice(0, split));
  if (days === null) return null;
  if (chars.length <= split) return days * US_PER_DAY;
  const time = chars.slice(split + 1);

  const zone = time.findIndex((c) => c === "+" || c === "-");
  const clock = parseClock(time, 0, zone < 0 ? time.length : zone);
  if (!clock || (zone < 0 && clock.rest)) return null;
  const [h, m, s] = clock.parts;
  if (h > 23 || m > 59 || s > 59) return null;

  let offset = 0;
  if (zone >= 0) {
    const tz = parseClock(time, zone + 1, time.length);
    if (!tz || tz.rest) return null;
    const seconds = tz.parts[0] * 3600 + tz.parts[1] * 60 + tz.parts[2];
    offset = seconds ? seconds * 1e6 + tz.micros : 0; // Python ignores a lone fraction
    if (offset >= US_PER_DAY) return null;
    if (time[zone] === "-") offset = -offset;
  }
  return days * US_PER_DAY + (h * 3600 + m * 60 + s) * 1e6 + clock.micros - offset;
}

// ---------- numbers ----------

/** bool is an int subclass in Python, so true and false count as numbers. */
export const isNumber = (v) => typeof v === "number" || typeof v === "boolean";

const FLOAT_TEXT = /^[+-]?(?:(?:\d+(?:_\d+)*)?\.?(?:\d+(?:_\d+)*)?(?:e[+-]?\d+(?:_\d+)*)?|inf|infinity|nan)$/i;

/** float(value): numbers, booleans and numeric strings; anything else raises. */
export function toFloat(v) {
  if (isNumber(v)) return Number(v);
  if (typeof v === "string") {
    const text = v.trim();
    if (FLOAT_TEXT.test(text) && /\d|inf|nan/i.test(text)) {
      if (/nan/i.test(text)) return NaN;
      if (/inf/i.test(text)) return text[0] === "-" ? -Infinity : Infinity;
      const n = Number(text.replace(/_/g, ""));
      if (!Number.isNaN(n)) return n;
    }
  }
  throw new TypeError(`could not convert to float: ${JSON.stringify(v)}`);
}

/** int(text) for the parts of a YYYY-MM period. */
export function toInt(text) {
  if (!/^\s*[+-]?\d+(?:_\d+)*\s*$/.test(text)) {
    throw new TypeError(`invalid literal for int(): ${JSON.stringify(text)}`);
  }
  return Number(text.replace(/_/g, ""));
}

/** str(int(value)): truncates, and never switches to exponent form. */
export function intText(v) {
  return BigInt(Math.trunc(v)).toString();
}

/** repr(float): 2.0 keeps its ".0", exponents start at 1e+16 and 1e-05. */
export function floatText(v) {
  if (Number.isNaN(v)) return "nan";
  if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
  if (Object.is(v, -0)) return "-0.0";
  if (v === 0) return "0.0";
  const [mantissa, exp] = v.toExponential().split("e");
  const exponent = Number(exp);
  if (exponent >= 16 || exponent < -4) {
    return `${mantissa}e${exponent < 0 ? "-" : "+"}${pad(Math.abs(exponent), 2)}`;
  }
  const text = String(v);
  return text.includes(".") ? text : `${text}.0`;
}

/** round(value, places): like toFixed, except that exact ties go to the even digit. */
export function round(v, places) {
  if (!Number.isFinite(v)) return v;
  const abs = Math.abs(v);
  let text = abs.toFixed(places);
  const isTie = Number.isInteger(abs * 2 ** (places + 1)) && abs.toFixed(places + 1).endsWith("5");
  if (isTie && abs < 1e21) {
    const down = abs.toFixed(places + 1).slice(0, -1);
    if (Number(down[down.length - 1]) % 2 === 0) text = down;
  }
  return v < 0 ? -Number(text) : Number(text);
}

/** sum() of floats, which since Python 3.12 carries the rounding error along. */
export function sum(values) {
  let total = 0;
  let carry = 0;
  for (const x of values) {
    const t = total + x;
    carry += Math.abs(total) >= Math.abs(x) ? total - t + x : x - t + total;
    total = t;
  }
  return carry && Number.isFinite(carry) ? total + carry : total;
}

// ---------- canonical JSON and its hash ----------

const SURROGATE = /[\ud800-\udfff]/;

/** Python sorts by code point, JavaScript by UTF-16 unit; they differ only beyond U+FFFF. */
function byCodePoint(a, b) {
  if (!SURROGATE.test(a + b)) return a < b ? -1 : 1;
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    if (x[i] !== y[i]) return x[i].codePointAt(0) - y[i].codePointAt(0);
  }
  return x.length - y.length;
}

const PLAIN = /^[ !#-[\]-~]*$/;

function jsonString(s) {
  if (PLAIN.test(s)) return `"${s}"`;
  return JSON.stringify(s).replace(/[^ -~]/g, (c) => `\\u${pad(c.charCodeAt(0).toString(16), 4)}`);
}

/** json.dumps(value, sort_keys=True) */
export function canonicalJson(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return jsonString(v);
  if (typeof v === "number") {
    // The number reaches the backend as JSON text, where "." or "e" makes it a float.
    const text = JSON.stringify(v);
    return /[.e]/.test(text) ? floatText(v) : text;
  }
  if (typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(", ")}]`;
  const keys = Object.keys(v).sort(byCodePoint);
  return `{${keys.map((k) => `${jsonString(k)}: ${canonicalJson(v[k])}`).join(", ")}}`;
}

const K = [];
const H0 = [];
for (let n = 2; K.length < 64; n++) {
  let prime = true;
  for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false;
  if (!prime) continue;
  const frac = (x) => Math.floor((x - Math.floor(x)) * 2 ** 32) | 0;
  if (H0.length < 8) H0.push(frac(Math.sqrt(n)));
  K.push(frac(Math.cbrt(n)));
}

const rotr = (x, n) => (x >>> n) | (x << (32 - n));
const W = new Int32Array(64);

/** Hex SHA-256 of ASCII text. Written out because crypto.subtle is async and missing on plain http. */
export function sha256(ascii) {
  const length = ascii.length;
  const words = new Int32Array((((length + 8) >> 6) + 1) * 16);
  for (let i = 0; i < length; i++) words[i >> 2] |= ascii.charCodeAt(i) << (24 - (i % 4) * 8);
  words[length >> 2] |= 0x80 << (24 - (length % 4) * 8);
  words[words.length - 2] = Math.floor(length / 2 ** 29);
  words[words.length - 1] = length << 3;

  const hash = Int32Array.from(H0);
  for (let block = 0; block < words.length; block += 16) {
    for (let i = 0; i < 16; i++) W[i] = words[block + i];
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = W[i - 16] + s0 + W[i - 7] + s1;
    }
    let a = hash[0], b = hash[1], c = hash[2], d = hash[3];
    let e = hash[4], f = hash[5], g = hash[6], h = hash[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    hash[0] += a; hash[1] += b; hash[2] += c; hash[3] += d;
    hash[4] += e; hash[5] += f; hash[6] += g; hash[7] += h;
  }
  let hex = "";
  for (const v of hash) hex += (v >>> 0).toString(16).padStart(8, "0");
  return hex;
}
