// One image, three roles. ROLE=gateway|checkout|payments. Zero dependencies except pg (checkout/payments).
// Faults are toggled at runtime via POST /admin/fault {"name":"...","on":true}.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const ROLE = process.env.ROLE || "gateway";
const PORT = Number(process.env.PORT || 8080);
const VERSION = process.env.VERSION || "1.0.0";
const LOG_DIR = process.env.LOG_DIR || "/logs";
const UPSTREAM = process.env.UPSTREAM || ""; // e.g. http://checkout:8080

fs.mkdirSync(LOG_DIR, { recursive: true });
const logFile = fs.createWriteStream(path.join(LOG_DIR, `${ROLE}.log`), { flags: "a" });

// ---- faults ------------------------------------------------------------------
// name -> description. Which service they bite on is decided by ROLE below.
const FAULTS = {
  pool_exhausted: "DB connection pool exhausted (max 5 connections, none released)",
  bad_deploy: "New version reads config.payments.timeoutMs on an undefined object",
  upstream_latency: "Upstream responds after 2.5s, past the 2s client timeout",
  disk_full: "Log volume full, writes fail with ENOSPC",
  cache_stale: "Price cache returns stale entries, totals mismatch upstream",
};
const active = new Set();
let logWriteErrors = 0; // emulated node-exporter style counters; disk_used_pct is 100 while disk_full is active

// ---- metrics ----------------------------------------------------------------
const metrics = { requests: 0, errors: 0, latencies: [], since: Date.now() };
function recordLatency(ms) {
  metrics.latencies.push(ms);
  if (metrics.latencies.length > 2000) metrics.latencies.shift();
}
function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

function log(level, msg, extra = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), service: ROLE, version: VERSION, level, msg, ...extra });
  if (active.has("disk_full") && level !== "fatal") {
    // writes fail; emulate ENOSPC by writing an error line to stderr only
    logWriteErrors++;
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), service: ROLE, level: "error", msg: "write failed: ENOSPC: no space left on device, write", path: path.join(LOG_DIR, `${ROLE}.log`) }) + "\n");
    return;
  }
  logFile.write(line + "\n");
  process.stdout.write(line + "\n");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callUpstream(pathname) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(UPSTREAM + pathname, { signal: ctrl.signal });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`upstream ${res.status}: ${body.error || "error"}`), { status: res.status });
    return body;
  } finally {
    clearTimeout(t);
  }
}

// Pool simulation: 5 slots. pool_exhausted leaks every acquired slot.
let poolInUse = 0;
const POOL_MAX = 5;
async function withDb(fn) {
  if (poolInUse >= POOL_MAX) {
    const err = new Error("timeout exceeded when trying to connect: connection pool exhausted (5/5 in use)");
    err.code = "POOL_TIMEOUT";
    throw err;
  }
  poolInUse++;
  try {
    await sleep(5 + Math.random() * 10);
    return await fn();
  } finally {
    if (!active.has("pool_exhausted")) poolInUse--; // leak on purpose when the fault is on
  }
}

// Price cache simulation for cache_stale
const PRICES = { "sku-1": 1999, "sku-2": 4999 };
const cache = new Map();

async function handle(req, res) {
  const started = Date.now();
  const url = new URL(req.url, "http://x");
  const reply = (code, obj) => {
    const ms = Date.now() - started;
    metrics.requests++;
    if (code >= 500) metrics.errors++;
    recordLatency(ms);
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
    log(code >= 500 ? "error" : "info", `${req.method} ${url.pathname} ${code} ${ms}ms`, { status: code, latency_ms: ms, ...(obj.error ? { error: obj.error } : {}) });
  };

  // ---- admin / observability endpoints (not counted in metrics) --------------
  if (url.pathname === "/admin/fault" && req.method === "POST") {
    let body = "";
    for await (const c of req) body += c;
    const { name, on } = JSON.parse(body || "{}");
    if (!FAULTS[name]) { res.writeHead(400); return res.end(JSON.stringify({ error: `unknown fault ${name}`, known: Object.keys(FAULTS) })); }
    on ? active.add(name) : active.delete(name);
    if (name === "pool_exhausted" && !on) poolInUse = 0;
    if (name === "cache_stale" && !on) cache.clear();
    // Never write the toggle to the service log: the agent must find the fault from symptoms, not from a line that names it.
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), service: ROLE, admin: `fault ${name} ${on ? "on" : "off"}` }) + "\n");
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ role: ROLE, active: [...active] }));
  }
  if (url.pathname === "/metrics.json") {
    const l = metrics.latencies;
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({
      service: ROLE, version: VERSION, uptime_s: Math.round((Date.now() - metrics.since) / 1000),
      requests_total: metrics.requests, errors_total: metrics.errors,
      error_rate: metrics.requests ? +(metrics.errors / metrics.requests).toFixed(3) : 0,
      latency_p50_ms: pct(l, 0.5), latency_p95_ms: pct(l, 0.95), latency_p99_ms: pct(l, 0.99),
      pool_in_use: poolInUse, pool_max: POOL_MAX,
      disk_used_pct: active.has("disk_full") ? 100 : 41, log_write_errors_total: logWriteErrors,
      active_faults: [...active],
    }));
  }
  if (url.pathname === "/healthz") { res.writeHead(200); return res.end("ok"); }

  // ---- business endpoints -----------------------------------------------------
  try {
    if (ROLE === "gateway") {
      if (url.pathname === "/checkout") {
        const r = await callUpstream("/checkout" + url.search);
        return reply(200, { ok: true, ...r });
      }
    }
    if (ROLE === "checkout") {
      if (url.pathname === "/checkout") {
        if (active.has("bad_deploy")) {
          const config = undefined; // the "new deploy" dereferences missing config
          // eslint-disable-next-line no-unused-vars
          const timeout = config.payments.timeoutMs;
        }
        const sku = url.searchParams.get("sku") || "sku-1";
        let price;
        if (active.has("cache_stale")) {
          if (!cache.has(sku)) cache.set(sku, PRICES[sku] - 500); // wrong, stale price
          price = cache.get(sku);
        } else {
          price = PRICES[sku];
        }
        const order = await withDb(async () => ({ order_id: `ord_${Math.random().toString(36).slice(2, 8)}`, sku, price }));
        const pay = await callUpstream(`/charge?amount=${price}&sku=${sku}`);
        if (pay.amount !== PRICES[sku]) {
          return reply(500, { error: `total mismatch: charged ${pay.amount} for ${sku}, catalog says ${PRICES[sku]}` });
        }
        return reply(200, { ...order, payment: pay });
      }
    }
    if (ROLE === "payments") {
      if (url.pathname === "/charge") {
        if (active.has("upstream_latency")) await sleep(2500);
        const amount = Number(url.searchParams.get("amount"));
        const sku = url.searchParams.get("sku");
        const r = await withDb(async () => ({ charge_id: `ch_${Math.random().toString(36).slice(2, 8)}`, amount: active.has("cache_stale") ? PRICES[sku] : amount, sku }));
        return reply(200, r);
      }
    }
    return reply(404, { error: "not found" });
  } catch (e) {
    if (e.name === "AbortError") return reply(504, { error: `upstream timeout after 2000ms calling ${UPSTREAM}` });
    if (e.code === "POOL_TIMEOUT") return reply(503, { error: e.message });
    if (e instanceof TypeError) return reply(500, { error: `TypeError: ${e.message}`, stack: e.stack.split("\n").slice(0, 3).join(" | ") });
    return reply(e.status === 503 ? 502 : 502, { error: e.message });
  }
}

http.createServer((req, res) => handle(req, res).catch((e) => { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); }))
  .listen(PORT, () => log("info", `${ROLE} v${VERSION} listening on ${PORT}`, { upstream: UPSTREAM || null }));
