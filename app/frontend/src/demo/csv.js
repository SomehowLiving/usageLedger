/** csv.DictReader with Python's default dialect. */

const FIELD_LIMIT = 131072;

function parseRows(text) {
  const rows = [];
  let row = [];
  let field = "";
  // start: at the beginning of a field, ended: just after a closing quote
  let state = "start";
  const add = (c) => {
    if (field.length >= FIELD_LIMIT) throw new RangeError("field larger than field limit");
    field += c;
  };
  const endField = () => { row.push(field); field = ""; state = "start"; };
  const endRow = () => { rows.push(row); row = []; };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (state === "quoted") {
      if (c === '"') state = "ended";
      else add(c);
    } else if (c === '"' && state === "ended") {
      add(c); // a doubled quote
      state = "quoted";
    } else if (c === '"' && state === "start") {
      state = "quoted";
    } else if (c === ",") {
      endField();
    } else if (c === "\n" || c === "\r") {
      const blank = state === "start" && !row.length;
      if (!blank) endField();
      endRow();
      if (c === "\r") {
        while (text[i + 1] === "\r") i++;
        // Python reads line by line, so a carriage return on its own is an error.
        if (i + 1 < text.length && text[++i] !== "\n") throw new TypeError("new-line character seen in unquoted field");
      }
    } else {
      add(c);
      state = "plain";
    }
  }
  if (state !== "start" || row.length) {
    endField();
    endRow();
  }
  return rows;
}

/** Rows as objects keyed by the header; short rows are filled with null and extra cells are ignored. */
export function readCsv(text) {
  const [header = [], ...rows] = parseRows(text);
  return rows
    .filter((row) => row.length)
    .map((row) => Object.fromEntries(header.map((name, i) => [name, row[i] ?? null])));
}
