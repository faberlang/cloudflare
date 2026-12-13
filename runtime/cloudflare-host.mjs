// Reusable Cloudflare Workers host runtime for pure-Faber WebAssembly 1.0 apps.
//
// Bridges Cloudflare's `export default { async fetch(request, env, ctx) }` onto
// Faber's `call 'runtime:cf_*'` / `@ answer` protocol via `./wasm-core.mjs`.
// Zero dependencies; compatible with Cloudflare Workers, Wrangler, and Node 20+.

import { instantiateFaber } from "./wasm-core.mjs";

const BLOCKED_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64ToBytes(b64) {
  const normalized = String(b64 ?? "").replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  if (!normalized || !/^[A-Za-z0-9+/=]+$/.test(normalized)) return null;
  const padLen = (4 - (normalized.length % 4)) % 4;
  try {
    const binary = atob(normalized + "=".repeat(padLen));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function pemToDerBytes(pem) {
  const body = String(pem ?? "")
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  return base64ToBytes(body);
}

function timingSafeEqualStr(a, b) {
  const ab = UTF8_ENCODER.encode(String(a ?? ""));
  const bb = UTF8_ENCODER.encode(String(b ?? ""));
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function canonicalizeValue(value, omitTopKey = "") {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined && (!omitTopKey || k !== omitTopKey))
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(value[k])}`).join(",")}}`;
}

function parseD1ParamsJson(paramsJson) {
  if (!paramsJson) return { ok: true, params: [] };
  try {
    const parsed = JSON.parse(String(paramsJson));
    if (!Array.isArray(parsed)) {
      return { ok: false, error: "D1 params_json must be a JSON array" };
    }
    const params = parsed.map((v) => {
      if (v === undefined || v === null) return null;
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v === "number" || typeof v === "string") return v;
      return JSON.stringify(v);
    });
    return { ok: true, params };
  } catch (err) {
    return { ok: false, error: `invalid D1 params_json: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function resolveJsonPath(jsonStr, dotPath) {
  let current;
  try {
    current = JSON.parse(String(jsonStr));
  } catch {
    return { found: false, value: undefined };
  }
  const pathStr = String(dotPath ?? "");
  if (!pathStr) return { found: true, value: current };
  for (const segment of pathStr.split(".")) {
    if (current === null || current === undefined) {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return { found: false, value: undefined };
      const idx = Number(segment);
      if (idx < 0 || idx >= current.length) return { found: false, value: undefined };
      current = current[idx];
    } else if (typeof current === "object") {
      if (BLOCKED_JSON_KEYS.has(segment) || !Object.hasOwn(current, segment)) {
        return { found: false, value: undefined };
      }
      current = current[segment];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: current };
}

function parseHeadersJson(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const key of Object.keys(parsed)) {
      if (BLOCKED_JSON_KEYS.has(key)) continue;
      out[key] = String(parsed[key]);
    }
    return out;
  } catch {
    return {};
  }
}

function unpackArgList(arg) {
  if (Array.isArray(arg)) return arg.map((v) => String(v ?? ""));
  if (arg === null || arg === undefined) return [];
  return [String(arg)];
}

/**
 * Wraps a pre-compiled `WebAssembly.Module` (imported statically as
 * `import wasmModule from "./app.wasm"`) in a Cloudflare Worker module export.
 *
 * @param {WebAssembly.Module | ArrayBuffer | Uint8Array} wasmModule
 * @param {{ entryRoute?: string, fetchImpl?: typeof fetch, onDiagnostic?: (line: string) => void }} [options]
 */
export function createCloudflareWorker(wasmModule, options = {}) {
  const entryRoute = options.entryRoute ?? "http:request";
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const onDiagnostic = options.onDiagnostic ?? ((line) => console.log(line));
  const emitServerTiming = options.serverTiming !== false;
  let sharedHost = null;

  return {
    async fetch(request, env = {}, ctx = undefined) {
      const reqStart = performance.now();
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const bodyText = method === "GET" || method === "HEAD" ? "" : await request.text();
      const responseHeaders = new Headers();
      const state = new Map();

      let settled = false;
      let pendingAsync = 0;
      let wasmInitMs = 0;
      let handlerMs = 0;
      let activeHandlerStart = 0;
      const ioStats = {
        fetch: { count: 0, ms: 0 },
        d1: { count: 0, ms: 0 },
        crypto: { count: 0, ms: 0 },
      };

      const buildServerTiming = () => {
        const totalMs = Math.max(0, performance.now() - reqStart);
        const liveHandlerMs =
          handlerMs + (activeHandlerStart > 0 ? Math.max(0, performance.now() - activeHandlerStart) : 0);
        const parts = [
          `wasm_init;dur=${wasmInitMs.toFixed(1)}`,
          `handler;dur=${liveHandlerMs.toFixed(1)}`,
        ];
        if (ioStats.fetch.count > 0) {
          parts.push(`fetch;dur=${ioStats.fetch.ms.toFixed(1)};desc="${ioStats.fetch.count} subreq"`);
        }
        if (ioStats.d1.count > 0) {
          parts.push(`d1;dur=${ioStats.d1.ms.toFixed(1)};desc="${ioStats.d1.count} queries"`);
        }
        if (ioStats.crypto.count > 0) {
          parts.push(`crypto;dur=${ioStats.crypto.ms.toFixed(1)};desc="${ioStats.crypto.count} ops"`);
        }
        parts.push(`total;dur=${totalMs.toFixed(1)}`);
        return parts.join(", ");
      };

      return new Promise((resolve, reject) => {
        const settleResponse = (response) => {
          if (settled) return;
          settled = true;
          resolve(response);
        };

        const checkUnresolved = () => {
          if (!settled && pendingAsync === 0) {
            settleResponse(
              new Response("Worker handler completed without sending a response", {
                status: 500,
                headers: { "content-type": "text/plain; charset=utf-8" },
              }),
            );
          }
        };

        const runAsyncOp = (work, doneRoute, category = "") => {
          pendingAsync += 1;
          const opStart = performance.now();
          Promise.resolve()
            .then(work)
            .then((payload) => {
              if (category && ioStats[category]) {
                ioStats[category].count += 1;
                ioStats[category].ms += Math.max(0, performance.now() - opStart);
              }
              if (!settled && doneRoute) {
                activeHandlerStart = performance.now();
                try {
                  inst.answer(doneRoute, payload);
                } finally {
                  handlerMs += Math.max(0, performance.now() - activeHandlerStart);
                  activeHandlerStart = 0;
                }
              }
            })
            .catch((err) => {
              if (!settled) {
                settled = true;
                reject(err);
              }
            })
            .finally(() => {
              pendingAsync -= 1;
              checkUnresolved();
            });
        };

        let inst;
        try {
          if (!sharedHost) {
            const initStart = performance.now();
            sharedHost = instantiateFaber(wasmModule, { onDiagnostic });
            wasmInitMs = Math.max(0, performance.now() - initStart);
          }
          inst = sharedHost.createSession({
            onDiagnostic,
            routes: () => ({
              // --- Request inspection ---
              "runtime:cf_req_method": () => method,
              "runtime:cf_req_url": () => request.url,
              "runtime:cf_req_origin": () => url.origin,
              "runtime:cf_req_path": () => url.pathname,
              "runtime:cf_req_query": () => (url.search.startsWith("?") ? url.search.slice(1) : url.search),
              "runtime:cf_req_query_param": (name) => url.searchParams.get(String(name ?? "")) ?? "",
              "runtime:cf_req_header": (name) => request.headers.get(String(name ?? "")) ?? "",
              "runtime:cf_req_body": () => bodyText,

              // --- Environment ---
              "runtime:cf_env_get": (name) => {
                const key = String(name ?? "");
                if (!env || BLOCKED_JSON_KEYS.has(key) || !(key in env)) return "";
                const val = env[key];
                return typeof val === "string" || typeof val === "number" || typeof val === "boolean"
                  ? String(val)
                  : "";
              },
              "runtime:cf_env_has": (name) => {
                const key = String(name ?? "");
                return Boolean(env && !BLOCKED_JSON_KEYS.has(key) && key in env && env[key] !== undefined);
              },

              // --- Response headers & completion ---
              "runtime:cf_res_header": (rawArgs) => {
                const [name = "", value = ""] = unpackArgList(rawArgs);
                if (name) responseHeaders.append(name, value);
              },
              "runtime:cf_respond": (rawArgs) => {
                const [statusStr = "200", contentType = "text/plain; charset=utf-8", body = ""] =
                  unpackArgList(rawArgs);
                const status = Number.parseInt(statusStr, 10) || 200;
                if (contentType && !responseHeaders.has("content-type")) {
                  responseHeaders.set("content-type", contentType);
                }
                if (emitServerTiming) {
                  responseHeaders.append("server-timing", buildServerTiming());
                }
                const noBody = status === 204 || status === 304 || method === "HEAD";
                settleResponse(new Response(noBody ? null : body, { status, headers: responseHeaders }));
              },
              "runtime:cf_pass_assets": () => {
                if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== "function") {
                  settleResponse(
                    new Response("Static assets binding (ASSETS) is not configured", {
                      status: 404,
                      headers: { "content-type": "text/plain; charset=utf-8" },
                    }),
                  );
                  return;
                }
                pendingAsync += 1;
                Promise.resolve(env.ASSETS.fetch(request))
                  .then((res) => settleResponse(res))
                  .catch((err) => {
                    if (!settled) {
                      settled = true;
                      reject(err);
                    }
                  })
                  .finally(() => {
                    pendingAsync -= 1;
                  });
              },

              // --- Async outbound fetch ---
              "runtime:cf_fetch": (rawArgs) => {
                const [fMethod = "GET", targetUrl = "", headersJson = "", fBody = "", doneRoute = ""] =
                  unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  try {
                    const init = {
                      method: fMethod.toUpperCase() || "GET",
                      headers: parseHeadersJson(headersJson),
                    };
                    if (init.method !== "GET" && init.method !== "HEAD" && fBody) {
                      init.body = fBody;
                    }
                    const res = await fetchImpl(targetUrl, init);
                    const text = await res.text();
                    return JSON.stringify({ ok: res.ok, status: res.status, body: text, error: "" });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      status: 0,
                      body: "",
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "fetch");
              },
              "runtime:cf_fetch_cached": (rawArgs) => {
                const [targetUrl = "", headersJson = "", ttlStr = "30", doneRoute = ""] = unpackArgList(rawArgs);
                const ttl = Math.max(0, Number.parseInt(ttlStr, 10) || 0);
                runAsyncOp(async () => {
                  try {
                    const init = {
                      method: "GET",
                      headers: parseHeadersJson(headersJson),
                    };
                    if (ttl > 0) {
                      init.cf = { cacheTtl: ttl, cacheEverything: true };
                    }
                    const res = await fetchImpl(targetUrl, init);
                    const text = await res.text();
                    return JSON.stringify({ ok: res.ok, status: res.status, body: text, error: "" });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      status: 0,
                      body: "",
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "fetch");
              },

              // --- Cloudflare D1 ---
              "runtime:cf_d1_query": (rawArgs) => {
                const [binding = "DB", sql = "", doneRoute = "", ...params] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
                  if (!db || typeof db.prepare !== "function") {
                    return JSON.stringify({
                      ok: false,
                      rows: [],
                      count: 0,
                      error: `D1 binding '${binding}' is not configured`,
                    });
                  }
                  try {
                    const stmt = params.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
                    const res = await stmt.all();
                    const rows = Array.isArray(res?.results) ? res.results : [];
                    return JSON.stringify({ ok: true, rows, count: rows.length, error: "" });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      rows: [],
                      count: 0,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "d1");
              },
              "runtime:cf_d1_first": (rawArgs) => {
                const [binding = "DB", sql = "", doneRoute = "", ...params] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
                  if (!db || typeof db.prepare !== "function") {
                    return JSON.stringify({
                      ok: false,
                      found: false,
                      row: null,
                      error: `D1 binding '${binding}' is not configured`,
                    });
                  }
                  try {
                    const stmt = params.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
                    const row = await stmt.first();
                    return JSON.stringify({
                      ok: true,
                      found: row !== null && row !== undefined,
                      row: row ?? null,
                      error: "",
                    });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      found: false,
                      row: null,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "d1");
              },
              "runtime:cf_d1_exec": (rawArgs) => {
                const [binding = "DB", sql = "", doneRoute = "", ...params] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
                  if (!db || typeof db.prepare !== "function") {
                    return JSON.stringify({
                      ok: false,
                      changes: 0,
                      last_row_id: 0,
                      error: `D1 binding '${binding}' is not configured`,
                    });
                  }
                  try {
                    const stmt = params.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
                    const res = await stmt.run();
                    const meta = res?.meta ?? {};
                    return JSON.stringify({
                      ok: res?.success !== false,
                      changes: Number(meta.changes ?? 0),
                      last_row_id: Number(meta.last_row_id ?? 0),
                      error: "",
                    });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      changes: 0,
                      last_row_id: 0,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "d1");
              },
              "runtime:cf_d1_query_json": (rawArgs) => {
                const [binding = "DB", sql = "", paramsJson = "[]", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
                  if (!db || typeof db.prepare !== "function") {
                    return JSON.stringify({
                      ok: false,
                      rows: [],
                      count: 0,
                      error: `D1 binding '${binding}' is not configured`,
                    });
                  }
                  const parsed = parseD1ParamsJson(paramsJson);
                  if (!parsed.ok) {
                    return JSON.stringify({ ok: false, rows: [], count: 0, error: parsed.error });
                  }
                  try {
                    const stmt = parsed.params.length ? db.prepare(sql).bind(...parsed.params) : db.prepare(sql);
                    const res = await stmt.all();
                    const rows = Array.isArray(res?.results) ? res.results : [];
                    return JSON.stringify({ ok: true, rows, count: rows.length, error: "" });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      rows: [],
                      count: 0,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "d1");
              },
              "runtime:cf_d1_first_json": (rawArgs) => {
                const [binding = "DB", sql = "", paramsJson = "[]", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
                  if (!db || typeof db.prepare !== "function") {
                    return JSON.stringify({
                      ok: false,
                      found: false,
                      row: null,
                      error: `D1 binding '${binding}' is not configured`,
                    });
                  }
                  const parsed = parseD1ParamsJson(paramsJson);
                  if (!parsed.ok) {
                    return JSON.stringify({ ok: false, found: false, row: null, error: parsed.error });
                  }
                  try {
                    const stmt = parsed.params.length ? db.prepare(sql).bind(...parsed.params) : db.prepare(sql);
                    const row = await stmt.first();
                    return JSON.stringify({
                      ok: true,
                      found: row !== null && row !== undefined,
                      row: row ?? null,
                      error: "",
                    });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      found: false,
                      row: null,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "d1");
              },
              "runtime:cf_d1_exec_json": (rawArgs) => {
                const [binding = "DB", sql = "", paramsJson = "[]", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
                  if (!db || typeof db.prepare !== "function") {
                    return JSON.stringify({
                      ok: false,
                      changes: 0,
                      last_row_id: 0,
                      error: `D1 binding '${binding}' is not configured`,
                    });
                  }
                  const parsed = parseD1ParamsJson(paramsJson);
                  if (!parsed.ok) {
                    return JSON.stringify({ ok: false, changes: 0, last_row_id: 0, error: parsed.error });
                  }
                  try {
                    const stmt = parsed.params.length ? db.prepare(sql).bind(...parsed.params) : db.prepare(sql);
                    const res = await stmt.run();
                    const meta = res?.meta ?? {};
                    return JSON.stringify({
                      ok: res?.success !== false,
                      changes: Number(meta.changes ?? 0),
                      last_row_id: Number(meta.last_row_id ?? 0),
                      error: "",
                    });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      changes: 0,
                      last_row_id: 0,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "d1");
              },
              "runtime:cf_d1_batch_json": (rawArgs) => {
                const [binding = "DB", statementsJson = "[]", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
                  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
                    return JSON.stringify({
                      ok: false,
                      results: [],
                      error: `D1 binding '${binding}' with batch() is not configured`,
                    });
                  }
                  let specs;
                  try {
                    specs = JSON.parse(String(statementsJson));
                    if (!Array.isArray(specs)) throw new Error("statements_json must be a JSON array");
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      results: [],
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                  try {
                    const stmts = [];
                    for (const item of specs) {
                      const sql = String(item?.sql ?? "");
                      const p = parseD1ParamsJson(item?.params ? JSON.stringify(item.params) : "[]");
                      if (!p.ok) return JSON.stringify({ ok: false, results: [], error: p.error });
                      stmts.push(p.params.length ? db.prepare(sql).bind(...p.params) : db.prepare(sql));
                    }
                    const batchRes = await db.batch(stmts);
                    const results = Array.isArray(batchRes)
                      ? batchRes.map((r) => ({
                          ok: r?.success !== false,
                          rows: Array.isArray(r?.results) ? r.results : [],
                          changes: Number(r?.meta?.changes ?? 0),
                          last_row_id: Number(r?.meta?.last_row_id ?? 0),
                        }))
                      : [];
                    return JSON.stringify({ ok: true, results, error: "" });
                  } catch (err) {
                    return JSON.stringify({
                      ok: false,
                      results: [],
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }, doneRoute, "d1");
              },

              // --- Host clock, CSPRNG, encoding & timing-safe eq ---
              "runtime:cf_now_ms": () => Date.now(),
              "runtime:cf_now_s": () => Math.floor(Date.now() / 1000),
              "runtime:cf_now_iso": () => new Date().toISOString(),
              "runtime:cf_random_hex": (byteLen) => {
                const n = Math.max(0, Math.min(1024, Number(byteLen) || 0));
                const buf = new Uint8Array(n);
                if (n > 0) crypto.getRandomValues(buf);
                return bytesToHex(buf);
              },
              "runtime:cf_url_encode": (s) => encodeURIComponent(String(s ?? "")),
              "runtime:cf_url_decode": (s) => {
                try {
                  return decodeURIComponent(String(s ?? ""));
                } catch {
                  return "";
                }
              },
              "runtime:cf_b64url_encode": (s) => bytesToBase64Url(UTF8_ENCODER.encode(String(s ?? ""))),
              "runtime:cf_b64url_decode": (s) => {
                const bytes = base64ToBytes(s);
                return bytes ? UTF8_DECODER.decode(bytes) : "";
              },
              "runtime:cf_timing_safe_eq": (rawArgs) => {
                const [a = "", b = ""] = unpackArgList(rawArgs);
                return timingSafeEqualStr(a, b);
              },

              // --- Web Crypto (`crypto.subtle`) ---
              "runtime:cf_crypto_sha256": (rawArgs) => {
                const [data = "", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const digest = await crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(data));
                  return bytesToHex(new Uint8Array(digest));
                }, doneRoute, "crypto");
              },
              "runtime:cf_crypto_hmac_hex": (rawArgs) => {
                const [secret = "", data = "", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const key = await crypto.subtle.importKey(
                    "raw",
                    UTF8_ENCODER.encode(secret),
                    { name: "HMAC", hash: "SHA-256" },
                    false,
                    ["sign"],
                  );
                  const mac = await crypto.subtle.sign("HMAC", key, UTF8_ENCODER.encode(data));
                  return bytesToHex(new Uint8Array(mac));
                }, doneRoute, "crypto");
              },
              "runtime:cf_crypto_hmac_b64url": (rawArgs) => {
                const [secret = "", data = "", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const key = await crypto.subtle.importKey(
                    "raw",
                    UTF8_ENCODER.encode(secret),
                    { name: "HMAC", hash: "SHA-256" },
                    false,
                    ["sign"],
                  );
                  const mac = await crypto.subtle.sign("HMAC", key, UTF8_ENCODER.encode(data));
                  return bytesToBase64Url(new Uint8Array(mac));
                }, doneRoute, "crypto");
              },
              "runtime:cf_crypto_hmac_verify_b64url": (rawArgs) => {
                const [secret = "", data = "", sigB64Url = "", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const sigBytes = base64ToBytes(sigB64Url);
                  if (!sigBytes) return "false";
                  const key = await crypto.subtle.importKey(
                    "raw",
                    UTF8_ENCODER.encode(secret),
                    { name: "HMAC", hash: "SHA-256" },
                    false,
                    ["verify"],
                  );
                  const ok = await crypto.subtle.verify("HMAC", key, sigBytes, UTF8_ENCODER.encode(data));
                  return ok ? "true" : "false";
                }, doneRoute, "crypto");
              },
              "runtime:cf_crypto_ed25519_verify": (rawArgs) => {
                const [pem = "", sigB64 = "", msg = "", doneRoute = ""] = unpackArgList(rawArgs);
                runAsyncOp(async () => {
                  const der = pemToDerBytes(pem);
                  const sigBytes = base64ToBytes(sigB64);
                  if (!der || !sigBytes) return "false";
                  try {
                    const key = await crypto.subtle.importKey(
                      "spki",
                      der,
                      { name: "Ed25519" },
                      false,
                      ["verify"],
                    );
                    const ok = await crypto.subtle.verify("Ed25519", key, sigBytes, UTF8_ENCODER.encode(msg));
                    return ok ? "true" : "false";
                  } catch {
                    return "false";
                  }
                }, doneRoute, "crypto");
              },

              // --- Scratch state & logging ---
              "runtime:cf_state_get": (key) => state.get(String(key ?? "")) ?? "",
              "runtime:cf_state_set": (rawArgs) => {
                const [key = "", value = ""] = unpackArgList(rawArgs);
                state.set(key, value);
              },
              "runtime:cf_log": (msg) => {
                onDiagnostic(String(msg ?? ""));
              },

              // --- Prototype-safe JSON extraction ---
              "runtime:cf_json_get": (rawArgs) => {
                const [jsonStr = "", dotPath = ""] = unpackArgList(rawArgs);
                const { found, value } = resolveJsonPath(jsonStr, dotPath);
                if (!found || value === null || value === undefined) return "";
                if (typeof value === "object") return JSON.stringify(value);
                return String(value);
              },
              "runtime:cf_json_len": (rawArgs) => {
                const [jsonStr = "", dotPath = ""] = unpackArgList(rawArgs);
                const { found, value } = resolveJsonPath(jsonStr, dotPath);
                if (!found || value === null || value === undefined) return 0;
                if (Array.isArray(value) || typeof value === "string") return value.length;
                if (typeof value === "object") return Object.keys(value).length;
                return 0;
              },
              "runtime:cf_json_has": (rawArgs) => {
                const [jsonStr = "", dotPath = ""] = unpackArgList(rawArgs);
                const { found, value } = resolveJsonPath(jsonStr, dotPath);
                return found && value !== null && value !== undefined;
              },
              "runtime:cf_json_canonical": (rawArgs) => {
                const [jsonStr = "", omitKey = ""] = unpackArgList(rawArgs);
                try {
                  return canonicalizeValue(JSON.parse(String(jsonStr)), String(omitKey ?? ""));
                } catch {
                  return "";
                }
              },
            }),
          });

          // Optional `ctx` reference kept available for future waitUntil extensions.
          void ctx;

          activeHandlerStart = performance.now();
          try {
            inst.answer(entryRoute, url.pathname);
          } finally {
            handlerMs += Math.max(0, performance.now() - activeHandlerStart);
            activeHandlerStart = 0;
          }
          checkUnresolved();
        } catch (err) {
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      });
    },
  };
}
