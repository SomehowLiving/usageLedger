import axios from "axios";

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL;

/** Built without a backend: src/demo answers the API calls in the browser. */
export const IS_DEMO = BACKEND_URL === undefined;

// The demo has no address of its own, so it shows the local one from the README.
export const API = IS_DEMO ? "http://localhost:8000/api" : `${BACKEND_URL}/api`;

const DEMO_KEY = "ulk_demo_secret_key_xyz";

// Demo only: holds the key when the browser blocks storage.
let sessionKey = null;

export function getApiKey() {
  if (sessionKey) return sessionKey;
  try {
    return localStorage.getItem("ul_api_key") || DEMO_KEY;
  } catch (e) {
    if (!IS_DEMO) throw e;
    return DEMO_KEY;
  }
}

export function setApiKey(k) {
  try {
    localStorage.setItem("ul_api_key", k || DEMO_KEY);
    sessionKey = null;
  } catch (e) {
    if (!IS_DEMO) throw e;
    sessionKey = k || DEMO_KEY;
  }
}

export const http = axios.create({ baseURL: API });
if (process.env.REACT_APP_BACKEND_URL === undefined) {
  http.defaults.adapter = async (cfg) => (await import("@/demo/adapter")).default(cfg);
}
http.interceptors.request.use((cfg) => {
  cfg.headers["X-API-Key"] = getApiKey();
  return cfg;
});

export const inr = (v) =>
  "₹" +
  Number(v || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const num = (v) =>
  Number(v || 0).toLocaleString("en-IN");

export function fmtTs(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  return d.toLocaleString("en-IN", {
    year: "numeric", month: "short", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

