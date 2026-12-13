// Reusable Cloudflare Workers host runtime for pure-Faber WebAssembly 1.0 apps.
//
// Bridges Cloudflare's `export default { async fetch(request, env, ctx) }` onto
// Faber's `call 'runtime:cf_*'` / `@ answer` protocol via `./wasm-core.mjs`.
// Zero dependencies; compatible with Cloudflare Workers, Wrangler, and Node 20+.

import { instantiateFaber } from "./wasm-core.mjs";

const BLOCKED_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

  return {
    async fetch(request, env = {}, ctx = undefined) {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const bodyText = method === "GET" || method === "HEAD" ? "" : await request.text();
      const responseHeaders = new Headers();
      const state = new Map();

      let settled = false;
      let pendingAsync = 0;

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

        const runAsyncOp = (work, doneRoute) => {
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
              checkUnresolved();
            });
        };

        let inst;
        try {
          inst = instantiateFaber(wasmModule, {
            onDiagnostic,
            routes: () => ({
              // --- Request inspection ---
              "runtime:cf_req_method": () => method,
              "runtime:cf_req_url": () => request.url,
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
                }, doneRoute);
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
                }, doneRoute);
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
                }, doneRoute);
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
                }, doneRoute);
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
            }),
          });

          // Optional `ctx` reference kept available for future waitUntil extensions.
          void ctx;

          inst.answer(entryRoute, url.pathname);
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
