// Reusable Cloudflare Workers host runtime for pure-Faber WebAssembly 1.0 apps.
//
// Bridges Cloudflare's `export default { async fetch(request, env, ctx), async scheduled(controller, env, ctx) }`
// onto Faber's scoped `@faberlang/cloudflare*` external `answer` contracts via `./wasm-core.mjs`.
// Zero dependencies; compatible with Cloudflare Workers, Wrangler, and Node 20+.

import { instantiateFaber } from "./wasm-core.mjs";

const BLOCKED_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

// Module-level RS256 CryptoKey cache (bounded per isolate)
const rs256KeyCache = new Map();

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunk));
    for (let j = 0; j < sub.length; j += 1) {
      binary += String.fromCharCode(sub[j]);
    }
  }
  return btoa(binary);
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64ToBytes(b64) {
  const normalized = String(b64 ?? "").replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  if (!normalized) return new Uint8Array(0);
  if (!/^[A-Za-z0-9+/=]+$/.test(normalized)) return null;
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
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  if (!body) return null;
  return base64ToBytes(body);
}

function derLen(len) {
  if (len < 0x80) return new Uint8Array([len]);
  if (len < 0x100) return new Uint8Array([0x81, len]);
  return new Uint8Array([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function wrapPkcs1ToPkcs8(pkcs1Der) {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const algId = new Uint8Array([
    0x30, 0x0d,
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
  ]);
  const privOctet = concatBytes(new Uint8Array([0x04]), derLen(pkcs1Der.length), pkcs1Der);
  const body = concatBytes(version, algId, privOctet);
  return concatBytes(new Uint8Array([0x30]), derLen(body.length), body);
}

async function importRs256Key(pemRaw) {
  const normalized = String(pemRaw ?? "").replace(/\\n/g, "\n").trim();
  const cached = rs256KeyCache.get(normalized);
  if (cached) return cached;
  const isPkcs1 = normalized.includes("BEGIN RSA PRIVATE KEY");
  const der = pemToDerBytes(normalized);
  if (!der || der.length === 0) throw new Error("invalid or empty RSA private key PEM");
  const pkcs8 = isPkcs1 ? wrapPkcs1ToPkcs8(der) : der;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  if (rs256KeyCache.size >= 8) rs256KeyCache.clear();
  rs256KeyCache.set(normalized, key);
  return key;
}

function parseAesKeyBytes(rawMaterial) {
  const trimmed = String(rawMaterial ?? "").trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) {
      out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  const bytes = base64ToBytes(trimmed);
  if (!bytes || bytes.length !== 32) return null;
  return bytes;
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
  if (
    current !== null &&
    typeof current === "object" &&
    !Array.isArray(current) &&
    !BLOCKED_JSON_KEYS.has(pathStr) &&
    Object.hasOwn(current, pathStr)
  ) {
    return { found: true, value: current[pathStr] };
  }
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

function parseStringMapJson(raw) {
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

function headersToPlainObject(headers) {
  const out = {};
  if (!headers || typeof headers.forEach !== "function") return out;
  headers.forEach((value, key) => {
    const k = String(key).toLowerCase();
    if (!BLOCKED_JSON_KEYS.has(k)) out[k] = String(value);
  });
  return out;
}

function unpackArgList(arg) {
  if (Array.isArray(arg)) return arg.map((v) => String(v ?? ""));
  if (arg === null || arg === undefined) return [];
  return [String(arg)];
}

function resolveDoStub(env, binding, name) {
  if (!env || !binding || BLOCKED_JSON_KEYS.has(binding)) return null;
  const ns = env[binding];
  if (!ns) return null;
  if (typeof ns.getByName === "function") return ns.getByName(name);
  if (typeof ns.idFromName === "function" && typeof ns.get === "function") {
    return ns.get(ns.idFromName(name));
  }
  return null;
}

/**
 * Wraps a pre-compiled `WebAssembly.Module` (imported statically as
 * `import wasmModule from "./app.wasm"`) in a Cloudflare Worker module export.
 *
 * @param {WebAssembly.Module | ArrayBuffer | Uint8Array} wasmModule
 * @param {{
 *   entryRoute?: string,
 *   scheduledRoute?: string,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   serverTiming?: boolean,
 *   onDiagnostic?: (line: string) => void
 * }} [options]
 */
export function createCloudflareWorker(wasmModule, options = {}) {
  const entryRoute = options.entryRoute ?? "http:request";
  const scheduledRoute = options.scheduledRoute ?? "cf:scheduled";
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const nowImpl = options.now ?? (() => Date.now());
  const onDiagnostic = options.onDiagnostic ?? ((line) => console.log(line));
  const emitServerTiming = options.serverTiming !== false;
  let sharedHost = null;

  function ensureSharedHost() {
    if (sharedHost) return 0;
    const initStart = performance.now();
    sharedHost = instantiateFaber(wasmModule, { onDiagnostic });
    return Math.max(0, performance.now() - initStart);
  }

  function buildSharedRoutes({
    env,
    ctx,
    state,
    runAsyncOp,
    request = null,
    url = null,
    method = "GET",
    bodyBytes = new Uint8Array(0),
    responseHeaders = new Headers(),
    settleResponse = () => {},
    rejectRequest = () => {},
    buildServerTiming = () => "",
    incPending = () => {},
    decPending = () => {},
    isSettled = () => false,
    markSettled = () => {},
  }) {
    let cachedBodyText = null;
    let cachedBodyB64 = null;
    const getBodyText = () => {
      if (cachedBodyText === null) cachedBodyText = bodyBytes.byteLength > 0 ? UTF8_DECODER.decode(bodyBytes) : "";
      return cachedBodyText;
    };
    const getBodyB64 = () => {
      if (cachedBodyB64 === null) cachedBodyB64 = bodyBytes.byteLength > 0 ? bytesToBase64(bodyBytes) : "";
      return cachedBodyB64;
    };

    const executeFetch = async (fMethod, targetUrl, headersJson, fBody, optsObj = {}) => {
      try {
        const init = {
          method: (fMethod || "GET").toUpperCase(),
          headers: parseStringMapJson(headersJson),
        };
        if (init.method !== "GET" && init.method !== "HEAD" && fBody) {
          init.body = fBody;
        }
        if (optsObj.redirect === "manual" || optsObj.redirect === "error" || optsObj.redirect === "follow") {
          init.redirect = optsObj.redirect;
        }
        const ttl = Number(optsObj.cache_ttl || 0);
        if (ttl > 0) {
          init.cf = { cacheTtl: Math.floor(ttl), cacheEverything: true };
        }
        const bindingName = typeof optsObj.binding === "string" ? optsObj.binding.trim() : "";
        let res;
        if (bindingName && !BLOCKED_JSON_KEYS.has(bindingName) && env && env[bindingName] && typeof env[bindingName].fetch === "function") {
          res = await env[bindingName].fetch(new Request(targetUrl, init));
        } else {
          res = await fetchImpl(targetUrl, init);
        }
        const text = await res.text();
        return JSON.stringify({
          ok: res.ok,
          status: res.status,
          headers: headersToPlainObject(res.headers),
          body: text,
          error: "",
        });
      } catch (err) {
        return JSON.stringify({
          ok: false,
          status: 0,
          headers: {},
          body: "",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    return {
      // --- Request inspection (`@faberlang/cloudflare:*`) ---
      "@faberlang/cloudflare:req_method": () => method,
      "@faberlang/cloudflare:req_url": () => (request ? request.url : ""),
      "@faberlang/cloudflare:req_origin": () => (url ? url.origin : ""),
      "@faberlang/cloudflare:req_path": () => (url ? url.pathname : ""),
      "@faberlang/cloudflare:req_query": () => (url ? (url.search.startsWith("?") ? url.search.slice(1) : url.search) : ""),
      "@faberlang/cloudflare:req_query_param": (name) => (url ? url.searchParams.get(String(name ?? "")) ?? "" : ""),
      "@faberlang/cloudflare:req_header": (name) => (request ? request.headers.get(String(name ?? "")) ?? "" : ""),
      "@faberlang/cloudflare:req_body": () => getBodyText(),
      "@faberlang/cloudflare:req_body_b64": () => getBodyB64(),
      "@faberlang/cloudflare:req_body_bytes_len": () => bodyBytes.byteLength,

      // --- Environment ---
      "@faberlang/cloudflare:env_get": (name) => {
        const key = String(name ?? "");
        if (!env || BLOCKED_JSON_KEYS.has(key) || !(key in env)) return "";
        const val = env[key];
        return typeof val === "string" || typeof val === "number" || typeof val === "boolean"
          ? String(val)
          : "";
      },
      "@faberlang/cloudflare:env_has": (name) => {
        const key = String(name ?? "");
        return Boolean(env && !BLOCKED_JSON_KEYS.has(key) && key in env && env[key] !== undefined && env[key] !== null);
      },

      // --- Response headers & completion ---
      "@faberlang/cloudflare:res_header": (rawArgs) => {
        const [name = "", value = ""] = unpackArgList(rawArgs);
        if (name) responseHeaders.append(name, value);
      },
      "@faberlang/cloudflare:respond": (rawArgs) => {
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
      "@faberlang/cloudflare:respond_b64": (rawArgs) => {
        const [statusStr = "200", contentType = "application/octet-stream", bodyB64 = ""] =
          unpackArgList(rawArgs);
        const status = Number.parseInt(statusStr, 10) || 200;
        if (contentType && !responseHeaders.has("content-type")) {
          responseHeaders.set("content-type", contentType);
        }
        if (emitServerTiming) {
          responseHeaders.append("server-timing", buildServerTiming());
        }
        const noBody = status === 204 || status === 304 || method === "HEAD";
        const bytes = noBody ? null : (base64ToBytes(bodyB64) ?? new Uint8Array(0));
        settleResponse(new Response(bytes, { status, headers: responseHeaders }));
      },
      "@faberlang/cloudflare:pass_assets": () => {
        if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== "function" || !request) {
          settleResponse(
            new Response("Static assets binding (ASSETS) is not configured", {
              status: 404,
              headers: { "content-type": "text/plain; charset=utf-8" },
            }),
          );
          return;
        }
        incPending();
        Promise.resolve(env.ASSETS.fetch(request))
          .then((res) => settleResponse(res))
          .catch((err) => {
            if (!isSettled()) {
              markSettled();
              rejectRequest(err);
            }
          })
          .finally(() => {
            decPending();
          });
      },

      // --- Async outbound fetch & AI Gateway ---
      "@faberlang/cloudflare:fetch": (rawArgs) => {
        const [fMethod = "GET", targetUrl = "", headersJson = "", fBody = "", doneRoute = ""] =
          unpackArgList(rawArgs);
        runAsyncOp(() => executeFetch(fMethod, targetUrl, headersJson, fBody, {}), doneRoute, "fetch");
      },
      "@faberlang/cloudflare:fetch_opts": (rawArgs) => {
        const [fMethod = "GET", targetUrl = "", headersJson = "", fBody = "", optsJson = "{}", doneRoute = ""] =
          unpackArgList(rawArgs);
        let optsObj = {};
        try {
          const p = JSON.parse(optsJson || "{}");
          if (p && typeof p === "object" && !Array.isArray(p)) optsObj = p;
        } catch {
          optsObj = {};
        }
        runAsyncOp(() => executeFetch(fMethod, targetUrl, headersJson, fBody, optsObj), doneRoute, "fetch");
      },
      "@faberlang/cloudflare:fetch_cached": (rawArgs) => {
        const [targetUrl = "", headersJson = "", ttlStr = "30", doneRoute = ""] = unpackArgList(rawArgs);
        const ttl = Math.max(0, Number.parseInt(ttlStr, 10) || 0);
        runAsyncOp(() => executeFetch("GET", targetUrl, headersJson, "", { cache_ttl: ttl }), doneRoute, "fetch");
      },
      "@faberlang/cloudflare:ai_gateway_run": (rawArgs) => {
        const [binding = "AI", gatewayId = "default", payloadJson = "{}", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const ai = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!ai || typeof ai.gateway !== "function") {
            return JSON.stringify({
              ok: false,
              status: 0,
              headers: {},
              body: "",
              error: `AI Gateway binding '${binding}' is not configured`,
            });
          }
          try {
            const payload = JSON.parse(payloadJson || "{}");
            const res = await ai.gateway(gatewayId).run(payload);
            if (res && typeof res.text === "function" && typeof res.status === "number") {
              const text = await res.text();
              return JSON.stringify({
                ok: res.ok !== undefined ? Boolean(res.ok) : res.status >= 200 && res.status < 300,
                status: res.status,
                headers: headersToPlainObject(res.headers),
                body: text,
                error: "",
              });
            }
            return JSON.stringify({
              ok: true,
              status: 200,
              headers: {},
              body: typeof res === "string" ? res : JSON.stringify(res ?? null),
              error: "",
            });
          } catch (err) {
            return JSON.stringify({
              ok: false,
              status: 0,
              headers: {},
              body: "",
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }, doneRoute, "fetch");
      },

      // --- Cloudflare D1 (`@faberlang/cloudflare/d1:*`) ---
      "@faberlang/cloudflare/d1:query": (rawArgs) => {
        const [binding = "DB", sql = "", doneRoute = "", ...params] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!db || typeof db.prepare !== "function") {
            return JSON.stringify({ ok: false, rows: [], count: 0, error: `D1 binding '${binding}' is not configured` });
          }
          try {
            const stmt = params.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
            const res = await stmt.all();
            const rows = Array.isArray(res?.results) ? res.results : [];
            return JSON.stringify({ ok: true, rows, count: rows.length, error: "" });
          } catch (err) {
            return JSON.stringify({ ok: false, rows: [], count: 0, error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "d1");
      },
      "@faberlang/cloudflare/d1:first": (rawArgs) => {
        const [binding = "DB", sql = "", doneRoute = "", ...params] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!db || typeof db.prepare !== "function") {
            return JSON.stringify({ ok: false, found: false, row: null, error: `D1 binding '${binding}' is not configured` });
          }
          try {
            const stmt = params.length ? db.prepare(sql).bind(...params) : db.prepare(sql);
            const row = await stmt.first();
            return JSON.stringify({ ok: true, found: row !== null && row !== undefined, row: row ?? null, error: "" });
          } catch (err) {
            return JSON.stringify({ ok: false, found: false, row: null, error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "d1");
      },
      "@faberlang/cloudflare/d1:exec": (rawArgs) => {
        const [binding = "DB", sql = "", doneRoute = "", ...params] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!db || typeof db.prepare !== "function") {
            return JSON.stringify({ ok: false, changes: 0, last_row_id: 0, error: `D1 binding '${binding}' is not configured` });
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
            return JSON.stringify({ ok: false, changes: 0, last_row_id: 0, error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "d1");
      },
      "@faberlang/cloudflare/d1:query_json": (rawArgs) => {
        const [binding = "DB", sql = "", paramsJson = "[]", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!db || typeof db.prepare !== "function") {
            return JSON.stringify({ ok: false, rows: [], count: 0, error: `D1 binding '${binding}' is not configured` });
          }
          const parsed = parseD1ParamsJson(paramsJson);
          if (!parsed.ok) return JSON.stringify({ ok: false, rows: [], count: 0, error: parsed.error });
          try {
            const stmt = parsed.params.length ? db.prepare(sql).bind(...parsed.params) : db.prepare(sql);
            const res = await stmt.all();
            const rows = Array.isArray(res?.results) ? res.results : [];
            return JSON.stringify({ ok: true, rows, count: rows.length, error: "" });
          } catch (err) {
            return JSON.stringify({ ok: false, rows: [], count: 0, error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "d1");
      },
      "@faberlang/cloudflare/d1:first_json": (rawArgs) => {
        const [binding = "DB", sql = "", paramsJson = "[]", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!db || typeof db.prepare !== "function") {
            return JSON.stringify({ ok: false, found: false, row: null, error: `D1 binding '${binding}' is not configured` });
          }
          const parsed = parseD1ParamsJson(paramsJson);
          if (!parsed.ok) return JSON.stringify({ ok: false, found: false, row: null, error: parsed.error });
          try {
            const stmt = parsed.params.length ? db.prepare(sql).bind(...parsed.params) : db.prepare(sql);
            const row = await stmt.first();
            return JSON.stringify({ ok: true, found: row !== null && row !== undefined, row: row ?? null, error: "" });
          } catch (err) {
            return JSON.stringify({ ok: false, found: false, row: null, error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "d1");
      },
      "@faberlang/cloudflare/d1:exec_json": (rawArgs) => {
        const [binding = "DB", sql = "", paramsJson = "[]", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!db || typeof db.prepare !== "function") {
            return JSON.stringify({ ok: false, changes: 0, last_row_id: 0, error: `D1 binding '${binding}' is not configured` });
          }
          const parsed = parseD1ParamsJson(paramsJson);
          if (!parsed.ok) return JSON.stringify({ ok: false, changes: 0, last_row_id: 0, error: parsed.error });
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
            return JSON.stringify({ ok: false, changes: 0, last_row_id: 0, error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "d1");
      },
      "@faberlang/cloudflare/d1:batch_json": (rawArgs) => {
        const [binding = "DB", statementsJson = "[]", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const db = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
            return JSON.stringify({ ok: false, results: [], error: `D1 binding '${binding}' with batch() is not configured` });
          }
          let specs;
          try {
            specs = JSON.parse(String(statementsJson));
            if (!Array.isArray(specs)) throw new Error("statements_json must be a JSON array");
          } catch (err) {
            return JSON.stringify({ ok: false, results: [], error: err instanceof Error ? err.message : String(err) });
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
            return JSON.stringify({ ok: false, results: [], error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "d1");
      },

      // --- Cloudflare R2 (`@faberlang/cloudflare/r2:*`) ---
      "@faberlang/cloudflare/r2:put": (rawArgs) => {
        const [binding = "R2", key = "", body = "", contentType = "application/octet-stream", customMetaJson = "", doneRoute = ""] =
          unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const bucket = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!bucket || typeof bucket.put !== "function") {
            return JSON.stringify({ ok: false, key, size: 0, etag: "", error: `R2 binding '${binding}' is not configured` });
          }
          try {
            const putOpts = {};
            const meta = parseStringMapJson(customMetaJson);
            if (contentType || meta.content_encoding) {
              putOpts.httpMetadata = {};
              if (contentType) putOpts.httpMetadata.contentType = contentType;
              if (meta.content_encoding) putOpts.httpMetadata.contentEncoding = meta.content_encoding;
            }
            if (Object.keys(meta).length > 0) putOpts.customMetadata = meta;
            const obj = await bucket.put(key, body, putOpts);
            return JSON.stringify({
              ok: true,
              key,
              size: Number(obj?.size ?? UTF8_ENCODER.encode(body).byteLength),
              etag: String(obj?.etag ?? ""),
              error: "",
            });
          } catch (err) {
            return JSON.stringify({ ok: false, key, size: 0, etag: "", error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "r2");
      },
      "@faberlang/cloudflare/r2:put_b64": (rawArgs) => {
        const [binding = "R2", key = "", bodyB64 = "", contentType = "application/octet-stream", customMetaJson = "", doneRoute = ""] =
          unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const bucket = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!bucket || typeof bucket.put !== "function") {
            return JSON.stringify({ ok: false, key, size: 0, etag: "", error: `R2 binding '${binding}' is not configured` });
          }
          const bytes = base64ToBytes(bodyB64);
          if (!bytes) {
            return JSON.stringify({ ok: false, key, size: 0, etag: "", error: "invalid base64 payload" });
          }
          try {
            const putOpts = {};
            const meta = parseStringMapJson(customMetaJson);
            if (contentType || meta.content_encoding) {
              putOpts.httpMetadata = {};
              if (contentType) putOpts.httpMetadata.contentType = contentType;
              if (meta.content_encoding) putOpts.httpMetadata.contentEncoding = meta.content_encoding;
            }
            if (Object.keys(meta).length > 0) putOpts.customMetadata = meta;
            const obj = await bucket.put(key, bytes, putOpts);
            return JSON.stringify({
              ok: true,
              key,
              size: Number(obj?.size ?? bytes.byteLength),
              etag: String(obj?.etag ?? ""),
              error: "",
            });
          } catch (err) {
            return JSON.stringify({ ok: false, key, size: 0, etag: "", error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "r2");
      },
      "@faberlang/cloudflare/r2:get": (rawArgs) => {
        const [binding = "R2", key = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const bucket = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!bucket || typeof bucket.get !== "function") {
            return JSON.stringify({ ok: false, found: false, body: "", content_type: "", size: 0, etag: "", error: `R2 binding '${binding}' is not configured` });
          }
          try {
            const obj = await bucket.get(key);
            if (!obj) {
              return JSON.stringify({ ok: true, found: false, body: "", content_type: "", size: 0, etag: "", error: "" });
            }
            const text = typeof obj.text === "function" ? await obj.text() : String(obj.body ?? "");
            return JSON.stringify({
              ok: true,
              found: true,
              body: text,
              content_type: String(obj?.httpMetadata?.contentType ?? ""),
              size: Number(obj?.size ?? UTF8_ENCODER.encode(text).byteLength),
              etag: String(obj?.etag ?? ""),
              error: "",
            });
          } catch (err) {
            return JSON.stringify({ ok: false, found: false, body: "", content_type: "", size: 0, etag: "", error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "r2");
      },
      "@faberlang/cloudflare/r2:get_b64": (rawArgs) => {
        const [binding = "R2", key = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const bucket = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!bucket || typeof bucket.get !== "function") {
            return JSON.stringify({ ok: false, found: false, body_b64: "", content_type: "", size: 0, etag: "", error: `R2 binding '${binding}' is not configured` });
          }
          try {
            const obj = await bucket.get(key);
            if (!obj) {
              return JSON.stringify({ ok: true, found: false, body_b64: "", content_type: "", size: 0, etag: "", error: "" });
            }
            const buf = typeof obj.arrayBuffer === "function"
              ? new Uint8Array(await obj.arrayBuffer())
              : UTF8_ENCODER.encode(typeof obj.text === "function" ? await obj.text() : String(obj.body ?? ""));
            return JSON.stringify({
              ok: true,
              found: true,
              body_b64: bytesToBase64(buf),
              content_type: String(obj?.httpMetadata?.contentType ?? ""),
              content_encoding: String(obj?.httpMetadata?.contentEncoding ?? obj?.customMetadata?.encoding ?? ""),
              size: Number(obj?.size ?? buf.byteLength),
              etag: String(obj?.etag ?? ""),
              error: "",
            });
          } catch (err) {
            return JSON.stringify({ ok: false, found: false, body_b64: "", content_type: "", size: 0, etag: "", error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "r2");
      },
      "@faberlang/cloudflare/r2:delete": (rawArgs) => {
        const [binding = "R2", key = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const bucket = env && !BLOCKED_JSON_KEYS.has(binding) ? env[binding] : null;
          if (!bucket || typeof bucket.delete !== "function") {
            return JSON.stringify({ ok: false, error: `R2 binding '${binding}' is not configured` });
          }
          try {
            await bucket.delete(key);
            return JSON.stringify({ ok: true, error: "" });
          } catch (err) {
            return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "r2");
      },

      // --- Cloudflare Durable Objects (`@faberlang/cloudflare/do:*`) ---
      "@faberlang/cloudflare/do:fetch": (rawArgs) => {
        const [binding = "", name = "default"] = unpackArgList(rawArgs);
        const stub = resolveDoStub(env, binding, name);
        if (!stub || typeof stub.fetch !== "function" || !request) {
          settleResponse(
            new Response(
              JSON.stringify({ error: "durable_object_unavailable", detail: `Durable Object binding '${binding}' not bound` }),
              { status: 503, headers: { "content-type": "application/json; charset=utf-8" } },
            ),
          );
          return;
        }
        incPending();
        Promise.resolve(stub.fetch(request))
          .then((res) => settleResponse(res))
          .catch((err) => {
            if (!isSettled()) {
              markSettled();
              rejectRequest(err);
            }
          })
          .finally(() => {
            decPending();
          });
      },
      "@faberlang/cloudflare/do:call": (rawArgs) => {
        const [binding = "", name = "default", methodName = "", payloadJson = "{}", doneRoute = ""] =
          unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const stub = resolveDoStub(env, binding, name);
          if (!stub || !methodName || BLOCKED_JSON_KEYS.has(methodName) || typeof stub[methodName] !== "function") {
            return JSON.stringify({
              ok: false,
              result: null,
              error: `Durable Object '${binding}.${methodName}' is not available`,
            });
          }
          try {
            const arg = payloadJson ? JSON.parse(payloadJson) : undefined;
            const res = await stub[methodName](arg);
            return JSON.stringify({ ok: true, result: res ?? null, error: "" });
          } catch (err) {
            return JSON.stringify({
              ok: false,
              result: null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }, doneRoute, "do");
      },

      // --- Host clock, CSPRNG, encoding, timing-safe eq, & sleep ---
      "@faberlang/cloudflare:now_ms": () => Math.trunc(nowImpl()),
      "@faberlang/cloudflare:now_s": () => Math.floor(nowImpl() / 1000),
      "@faberlang/cloudflare:now_iso": () => new Date(nowImpl()).toISOString(),
      "@faberlang/cloudflare:random_hex": (byteLen) => {
        const n = Math.max(0, Math.min(1024, Number(byteLen) || 0));
        const buf = new Uint8Array(n);
        if (n > 0) crypto.getRandomValues(buf);
        return bytesToHex(buf);
      },
      "@faberlang/cloudflare:url_encode": (s) => encodeURIComponent(String(s ?? "")),
      "@faberlang/cloudflare:url_decode": (s) => {
        try {
          return decodeURIComponent(String(s ?? ""));
        } catch {
          return "";
        }
      },
      "@faberlang/cloudflare:base64_encode": (s) => bytesToBase64(UTF8_ENCODER.encode(String(s ?? ""))),
      "@faberlang/cloudflare:base64_decode": (s) => {
        const bytes = base64ToBytes(s);
        return bytes ? UTF8_DECODER.decode(bytes) : "";
      },
      "@faberlang/cloudflare:b64url_encode": (s) => bytesToBase64Url(UTF8_ENCODER.encode(String(s ?? ""))),
      "@faberlang/cloudflare:b64url_decode": (s) => {
        const bytes = base64ToBytes(s);
        return bytes ? UTF8_DECODER.decode(bytes) : "";
      },
      "@faberlang/cloudflare:timing_safe_eq": (rawArgs) => {
        const [a = "", b = ""] = unpackArgList(rawArgs);
        return timingSafeEqualStr(a, b);
      },
      "@faberlang/cloudflare:sleep_ms": (rawArgs) => {
        const [msStr = "0", doneRoute = ""] = unpackArgList(rawArgs);
        const ms = Math.max(0, Math.min(30000, Number.parseInt(msStr, 10) || 0));
        runAsyncOp(
          () => new Promise((resolve) => setTimeout(() => resolve(""), ms)),
          doneRoute,
          "",
        );
      },

      // --- Web Crypto (`crypto.subtle`) ---
      "@faberlang/cloudflare:crypto_sha256": (rawArgs) => {
        const [data = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const digest = await crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(data));
          return bytesToHex(new Uint8Array(digest));
        }, doneRoute, "crypto");
      },
      "@faberlang/cloudflare:crypto_sha256_b64": (rawArgs) => {
        const [dataB64 = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const bytes = base64ToBytes(dataB64) ?? new Uint8Array(0);
          const digest = await crypto.subtle.digest("SHA-256", bytes);
          return bytesToHex(new Uint8Array(digest));
        }, doneRoute, "crypto");
      },
      "@faberlang/cloudflare:crypto_sha256_b64url": (rawArgs) => {
        const [data = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const digest = await crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(data));
          return bytesToBase64Url(new Uint8Array(digest));
        }, doneRoute, "crypto");
      },
      "@faberlang/cloudflare:crypto_hmac_hex": (rawArgs) => {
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
      "@faberlang/cloudflare:crypto_hmac_b64url": (rawArgs) => {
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
      "@faberlang/cloudflare:crypto_hmac_verify_b64url": (rawArgs) => {
        const [secret = "", data = "", sigB64Url = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const sigBytes = base64ToBytes(sigB64Url);
          if (!sigBytes || sigBytes.length === 0) return "false";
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
      "@faberlang/cloudflare:crypto_ed25519_verify": (rawArgs) => {
        const [pem = "", sigB64 = "", msg = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const der = pemToDerBytes(pem);
          const sigBytes = base64ToBytes(sigB64);
          if (!der || !sigBytes || sigBytes.length === 0) return "false";
          try {
            const key = await crypto.subtle.importKey("spki", der, { name: "Ed25519" }, false, ["verify"]);
            const ok = await crypto.subtle.verify("Ed25519", key, sigBytes, UTF8_ENCODER.encode(msg));
            return ok ? "true" : "false";
          } catch {
            return "false";
          }
        }, doneRoute, "crypto");
      },
      "@faberlang/cloudflare:crypto_aes_gcm_encrypt": (rawArgs) => {
        const [keyMat = "", plaintext = "", aad = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const keyBytes = parseAesKeyBytes(keyMat);
          if (!keyBytes) {
            return JSON.stringify({ ok: false, iv_b64: "", ciphertext_b64: "", error: "AES-256-GCM key must decode to 32 bytes" });
          }
          try {
            const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"]);
            const iv = new Uint8Array(12);
            crypto.getRandomValues(iv);
            const alg = aad ? { name: "AES-GCM", iv, additionalData: UTF8_ENCODER.encode(aad) } : { name: "AES-GCM", iv };
            const ct = await crypto.subtle.encrypt(alg, key, UTF8_ENCODER.encode(plaintext));
            return JSON.stringify({
              ok: true,
              iv_b64: bytesToBase64(iv),
              ciphertext_b64: bytesToBase64(new Uint8Array(ct)),
              error: "",
            });
          } catch (err) {
            return JSON.stringify({ ok: false, iv_b64: "", ciphertext_b64: "", error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "crypto");
      },
      "@faberlang/cloudflare:crypto_aes_gcm_decrypt": (rawArgs) => {
        const [keyMat = "", ivB64 = "", ctB64 = "", aad = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const keyBytes = parseAesKeyBytes(keyMat);
          const iv = base64ToBytes(ivB64);
          const ct = base64ToBytes(ctB64);
          if (!keyBytes || !iv || iv.length !== 12 || !ct || ct.length === 0) {
            return JSON.stringify({ ok: false, plaintext: "", error: "invalid AES-GCM key, IV, or ciphertext" });
          }
          try {
            const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
            const alg = aad ? { name: "AES-GCM", iv, additionalData: UTF8_ENCODER.encode(aad) } : { name: "AES-GCM", iv };
            const pt = await crypto.subtle.decrypt(alg, key, ct);
            return JSON.stringify({ ok: true, plaintext: UTF8_DECODER.decode(new Uint8Array(pt)), error: "" });
          } catch (err) {
            return JSON.stringify({ ok: false, plaintext: "", error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "crypto");
      },
      "@faberlang/cloudflare:crypto_rs256_sign_pem": (rawArgs) => {
        const [pem = "", message = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          try {
            const key = await importRs256Key(pem);
            const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, UTF8_ENCODER.encode(message));
            return JSON.stringify({ ok: true, sig_b64url: bytesToBase64Url(new Uint8Array(sig)), error: "" });
          } catch (err) {
            return JSON.stringify({ ok: false, sig_b64url: "", error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute, "crypto");
      },
      "@faberlang/cloudflare:gzip_b64": (rawArgs) => {
        const [text = "", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const raw = UTF8_ENCODER.encode(String(text ?? ""));
          if (typeof CompressionStream !== "function") {
            return JSON.stringify({ ok: true, b64: bytesToBase64(raw), bytes: raw.byteLength, encoding: "identity", error: "" });
          }
          try {
            const cs = new CompressionStream("gzip");
            const writer = cs.writable.getWriter();
            const writePromise = writer.write(raw).then(() => writer.close());
            const out = new Uint8Array(await new Response(cs.readable).arrayBuffer());
            await writePromise;
            return JSON.stringify({ ok: true, b64: bytesToBase64(out), bytes: out.byteLength, encoding: "gzip", error: "" });
          } catch {
            return JSON.stringify({ ok: true, b64: bytesToBase64(raw), bytes: raw.byteLength, encoding: "identity", error: "" });
          }
        }, doneRoute);
      },
      "@faberlang/cloudflare:gunzip_b64": (rawArgs) => {
        const [dataB64 = "", encoding = "gzip", doneRoute = ""] = unpackArgList(rawArgs);
        runAsyncOp(async () => {
          const bytes = base64ToBytes(dataB64);
          if (!bytes) return JSON.stringify({ ok: false, text: "", error: "invalid base64" });
          const isGzipMagic = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
          if ((encoding !== "gzip" && !isGzipMagic) || typeof DecompressionStream !== "function") {
            return JSON.stringify({ ok: true, text: UTF8_DECODER.decode(bytes), error: "" });
          }
          try {
            const ds = new DecompressionStream("gzip");
            const writer = ds.writable.getWriter();
            const writePromise = writer.write(bytes).then(() => writer.close());
            const out = new Uint8Array(await new Response(ds.readable).arrayBuffer());
            await writePromise;
            return JSON.stringify({ ok: true, text: UTF8_DECODER.decode(out), error: "" });
          } catch (err) {
            return JSON.stringify({ ok: false, text: "", error: err instanceof Error ? err.message : String(err) });
          }
        }, doneRoute);
      },

      // --- Scratch state & logging ---
      "@faberlang/cloudflare:state_get": (key) => state.get(String(key ?? "")) ?? "",
      "@faberlang/cloudflare:state_set": (rawArgs) => {
        const [key = "", value = ""] = unpackArgList(rawArgs);
        state.set(key, value);
      },
      "@faberlang/cloudflare:log": (msg) => {
        onDiagnostic(String(msg ?? ""));
      },

      // --- Prototype-safe JSON extraction ---
      "@faberlang/cloudflare:json_get": (rawArgs) => {
        const [jsonStr = "", dotPath = ""] = unpackArgList(rawArgs);
        const { found, value } = resolveJsonPath(jsonStr, dotPath);
        if (!found || value === null || value === undefined) return "";
        if (typeof value === "object") return JSON.stringify(value);
        return String(value);
      },
      "@faberlang/cloudflare:json_len": (rawArgs) => {
        const [jsonStr = "", dotPath = ""] = unpackArgList(rawArgs);
        const { found, value } = resolveJsonPath(jsonStr, dotPath);
        if (!found || value === null || value === undefined) return 0;
        if (Array.isArray(value) || typeof value === "string") return value.length;
        if (typeof value === "object") return Object.keys(value).length;
        return 0;
      },
      "@faberlang/cloudflare:json_has": (rawArgs) => {
        const [jsonStr = "", dotPath = ""] = unpackArgList(rawArgs);
        const { found, value } = resolveJsonPath(jsonStr, dotPath);
        return found && value !== null && value !== undefined;
      },
      "@faberlang/cloudflare:json_keys": (rawArgs) => {
        const [jsonStr = "", dotPath = ""] = unpackArgList(rawArgs);
        const { found, value } = resolveJsonPath(jsonStr, dotPath);
        if (!found || value === null || typeof value !== "object" || Array.isArray(value)) return "[]";
        return JSON.stringify(Object.keys(value).filter((k) => !BLOCKED_JSON_KEYS.has(k)));
      },
      "@faberlang/cloudflare:json_type": (rawArgs) => {
        const [jsonStr = "", dotPath = ""] = unpackArgList(rawArgs);
        const { found, value } = resolveJsonPath(jsonStr, dotPath);
        if (!found) return "missing";
        if (value === null) return "null";
        if (Array.isArray(value)) return "array";
        const t = typeof value;
        if (t === "boolean") return "bool";
        if (t === "number" || t === "string" || t === "object") return t;
        return "missing";
      },
      "@faberlang/cloudflare:json_canonical": (rawArgs) => {
        const [jsonStr = "", omitKey = ""] = unpackArgList(rawArgs);
        try {
          return canonicalizeValue(JSON.parse(String(jsonStr)), String(omitKey ?? ""));
        } catch {
          return "";
        }
      },
    };
  }

  return {
    async fetch(request, env = {}, ctx = undefined) {
      const reqStart = performance.now();
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const bodyBytes = method === "GET" || method === "HEAD" ? new Uint8Array(0) : new Uint8Array(await request.arrayBuffer());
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
        r2: { count: 0, ms: 0 },
        do: { count: 0, ms: 0 },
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
        if (ioStats.fetch.count > 0) parts.push(`fetch;dur=${ioStats.fetch.ms.toFixed(1)};desc="${ioStats.fetch.count} subreq"`);
        if (ioStats.d1.count > 0) parts.push(`d1;dur=${ioStats.d1.ms.toFixed(1)};desc="${ioStats.d1.count} queries"`);
        if (ioStats.r2.count > 0) parts.push(`r2;dur=${ioStats.r2.ms.toFixed(1)};desc="${ioStats.r2.count} ops"`);
        if (ioStats.do.count > 0) parts.push(`do;dur=${ioStats.do.ms.toFixed(1)};desc="${ioStats.do.count} ops"`);
        if (ioStats.crypto.count > 0) parts.push(`crypto;dur=${ioStats.crypto.ms.toFixed(1)};desc="${ioStats.crypto.count} ops"`);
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

        let inst;
        const runAsyncOp = (work, doneRoute, category = "") => {
          if (!doneRoute) {
            const bg = Promise.resolve()
              .then(work)
              .catch((err) => {
                onDiagnostic(`background op failed: ${err instanceof Error ? err.message : String(err)}`);
              });
            if (ctx && typeof ctx.waitUntil === "function") {
              ctx.waitUntil(bg);
            }
            return;
          }
          pendingAsync += 1;
          const opStart = performance.now();
          const p = Promise.resolve()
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
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(p);
          }
        };

        try {
          wasmInitMs = ensureSharedHost();
          inst = sharedHost.createSession({
            onDiagnostic,
            routes: () =>
              buildSharedRoutes({
                env,
                ctx,
                state,
                runAsyncOp,
                request,
                url,
                method,
                bodyBytes,
                responseHeaders,
                settleResponse,
                rejectRequest: reject,
                buildServerTiming,
                incPending: () => { pendingAsync += 1; },
                decPending: () => { pendingAsync -= 1; checkUnresolved(); },
                isSettled: () => settled,
                markSettled: () => { settled = true; },
              }),
          });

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

    async scheduled(controller = {}, env = {}, ctx = undefined) {
      const state = new Map();
      const bgPromises = [];
      let pendingAsync = 0;
      let settled = false;
      let inst;

      const task = new Promise((resolve, reject) => {
        const finishIfIdle = () => {
          if (!settled && pendingAsync === 0) {
            settled = true;
            Promise.allSettled(bgPromises).then(() => resolve());
          }
        };

        const runAsyncOp = (work, doneRoute) => {
          if (!doneRoute) {
            const bg = Promise.resolve()
              .then(work)
              .catch((err) => {
                onDiagnostic(`scheduled background op failed: ${err instanceof Error ? err.message : String(err)}`);
              });
            bgPromises.push(bg);
            return;
          }
          pendingAsync += 1;
          Promise.resolve()
            .then(work)
            .then((payload) => {
              if (!settled && doneRoute) {
                inst.answer(doneRoute, payload);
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
              finishIfIdle();
            });
        };

        try {
          ensureSharedHost();
          inst = sharedHost.createSession({
            onDiagnostic,
            routes: () => buildSharedRoutes({ env, ctx, state, runAsyncOp }),
          });
          const meta = JSON.stringify({
            cron: String(controller?.cron ?? ""),
            scheduled_time: Number(controller?.scheduledTime ?? nowImpl()),
          });
          inst.answer(scheduledRoute, meta);
          finishIfIdle();
        } catch (err) {
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      });

      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(task);
      }
      return task;
    },
  };
}
