# Cloudflare for Faber (`cloudflare:*`)

Pure-Faber Cloudflare Workers & D1 library and zero-boilerplate build tool targeting WebAssembly 1.0 (`faber emit -t wasm`, bundled in-process in Faber 1.43.0+).

Every Worker app writes **only `.fab` source + `wrangler.jsonc`** — `faber-cloudflare build` compiles your Faber package to `dist/app.wasm` and automatically emits `dist/worker.mjs`, `dist/cloudflare-host.mjs`, and `dist/wasm-core.mjs` for `wrangler dev` and `wrangler deploy`.

The build copies the Wasm runtime into both the Worker output and any separate
client output. Faber 1.39.x uses the original single-file runtime (`wasm-core-1.39.mjs`
fallback retained in `bin/faber-cloudflare`). Newer builds (including Faber 1.43.0+)
also need `vector.mjs` and `tensor.mjs`. Deploy those files beside `wasm-core.mjs`.

The current runtime comes from [Faber's Wasm runtime](https://github.com/faberlang/faber/tree/aa8a97c91d199b8d6f592742b6285ae27c4c9e9d/emitters/wasm/runtime).
When updating it, copy `core.mjs` as `runtime/wasm-core.mjs` and copy
`vector.mjs` and `tensor.mjs` alongside it from the same revision.

## Modules

- **[Native Faber test host](testing/README.md)** runs inline Worker tests on the JIT with local Cloudflare answers, SQLite D1 and scripted services.

- **`cloudflare:worker`** (`src/worker.fab`, scoped `@faberlang/cloudflare:*` external route contracts)
  - Request inspection: `req_method`, `req_url`, `req_origin`, `req_path`, `req_query`, `req_query_param`, `req_header`, `req_body`, `req_body_b64`, `req_body_bytes_len`
  - Environment & secrets: `env_get`, `env_has`
  - Responses & assets: `res_header`, `respond`, `respond_b64`, `respond_html`, `respond_json`, `respond_text`, `redirect`, `pass_to_assets`
  - Async outbound `fetch` & AI Gateway: `fetch_get`, `fetch_send`, `fetch_opts` (headers, `redirect: "manual"`, Service Bindings, edge cache TTL), `fetch_get_cached`, `ai_gateway_run`
  - Host clock, CSPRNG, encoding, compression & timers: `now_ms`, `now_s`, `now_iso`, `random_hex`, `url_encode`, `url_decode`, `base64_encode`, `base64_decode`, `base64url_encode`, `base64url_decode`, `timing_safe_eq`, `gzip_b64`, `gunzip_b64`, `sleep_ms`
  - Web Crypto bridge (`crypto.subtle`): `sha256_hex`, `sha256_b64_hex`, `sha256_b64url`, `hmac_sha256_hex`, `hmac_sha256_b64url`, `hmac_sha256_verify_b64url`, `ed25519_verify_pem`, `aes_gcm_encrypt`, `aes_gcm_decrypt`, `rs256_sign_pem` (PKCS#1 + PKCS#8)
  - Per-request scratch state, logging, & prototype-safe JSON: `state_get`, `state_set`, `log`, `json_get`, `json_len`, `json_has`, `json_keys`, `json_type`, `json_quote`, `json_canonical`, `json_canonical_without`
  - Cron triggers: export `answer 'cf:scheduled' (string meta) → void` handled by `scheduled(controller, env, ctx)`
- **`cloudflare:d1`** (`src/d1.fab`, `@faberlang/cloudflare/d1:*`)
  - Parameterised Cloudflare D1 SQL over `env.DB` (or named bindings via `*_on`): `query`, `first`, `exec` (string params) and `query_json`, `first_json`, `exec_json`, `batch_json` (typed/nullable JSON-array params + `db.batch`)
- **`cloudflare:r2`** (`src/r2.fab`, `@faberlang/cloudflare/r2:*`)
  - Cloudflare R2 object storage: `put`, `put_b64`, `get`, `get_b64`, `delete`
- **`cloudflare:durable`** (`src/durable.fab`, `@faberlang/cloudflare/do:*`)
  - Cloudflare Durable Objects: `fetch` (HTTP/WebSocket handoff) and `call_rpc` (RPC method invocation, fire-and-forget via `ctx.waitUntil` when `done_route = ""`)

## Quick Start

```jsonc
// wrangler.jsonc
{
  "name": "my-faber-worker",
  "main": "dist/worker.mjs",
  "compatibility_date": "2026-04-01",
  "build": {
    "command": "faber-cloudflare build",
    "watch_dir": "src"
  },
  "assets": {
    "directory": "./public",
    "binding": "ASSETS"
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "app-db",
      "database_id": "<your-d1-id>",
      "migrations_dir": "migrations"
    }
  ]
}
```

Then run:
```bash
wrangler d1 migrations apply DB --local
wrangler dev
```

## Verification

```bash
./scripta/check
```

See `apps/hello-worker/` for a complete pure-Faber reference Worker combining `cloudflare:worker`, `cloudflare:d1`, `pagina:pagina`, `pagina:route`, and Workers Static Assets.
