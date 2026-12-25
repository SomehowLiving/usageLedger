/** Axios adapter that answers from the in-browser demo backend instead of the network. */
import axios, { AxiosError, AxiosHeaders } from "axios";
import { handle } from "./server.js";
import { STATE_KEY, openState, saveState } from "./storage.js";

const API_KEY_ITEM = "ul_api_key";

let state = null;
let forgottenKey = null;

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null; // blocked; openState and saveState cope with it
  }
}

function currentState() {
  if (state) return state;
  state = openState(storage());
  if (state.isNew) {
    // A key saved for an earlier workspace no longer exists and would lock the visitor out.
    try {
      const saved = storage().getItem(API_KEY_ITEM);
      if (saved && !state.store.api_keys.some((k) => k.key === saved)) {
        forgottenKey = saved;
        storage().removeItem(API_KEY_ITEM);
      }
    } catch {
      // No storage, so no saved key either.
    }
  }
  return state;
}

// Another tab changed the workspace: read it again on the next request.
window.addEventListener("storage", (e) => {
  if (e.key === STATE_KEY || e.key === null) state = null;
});

function decode(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

async function readBody(data) {
  if (data instanceof FormData) return data.get("file")?.arrayBuffer();
  return data ? JSON.parse(data) : undefined;
}

export default async function demoAdapter(config) {
  const url = new URL(axios.getUri(config));
  const method = config.method.toUpperCase();
  const body = await readBody(config.data);

  const current = currentState();
  let apiKey = config.headers.get("X-API-Key");
  if (forgottenKey && apiKey === forgottenKey) apiKey = current.store.api_keys[0].key;

  const { status, text } = handle(current.store, {
    method,
    path: decode(url.pathname).replace(/^\/api/, ""),
    query: Object.fromEntries(url.searchParams),
    apiKey,
    body,
  });
  if (method !== "GET") saveState(storage(), current);

  const response = {
    data: text,
    status,
    statusText: "",
    headers: new AxiosHeaders({ "content-type": status === 500 ? "text/plain" : "application/json" }),
    config,
    request: null,
  };
  if (!config.validateStatus || config.validateStatus(status)) return response;
  throw new AxiosError(
    `Request failed with status code ${status}`,
    status < 500 ? AxiosError.ERR_BAD_REQUEST : AxiosError.ERR_BAD_RESPONSE,
    config,
    null,
    response,
  );
}
