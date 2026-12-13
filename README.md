# Cloudflare for Faber (`cloudflare:*`)

Pure-Faber Cloudflare Workers & D1 library and zero-boilerplate build tool targeting WebAssembly 1.0 (`faber-emit-wasm`).

Every Worker app writes **only `.fab` source + `wrangler.jsonc`** — `faber-cloudflare build` compiles your Faber package to `dist/app.wasm` and automatically emits `dist/worker.mjs`, `dist/cloudflare-host.mjs`, and `dist/wasm-core.mjs` for `wrangler dev` and `wrangler deploy`.

## Modules

- **`cloudflare:worker`** (`src/worker.fab`)
  - Request inspection: `req_method`, `req_url`, `req_origin`, `req_path`, `req_query`, `req_query_param`, `req_header`, `req_body`
  - Environment & secrets: `env_get`, `env_has`
  - Responses & assets: `res_header`, `respond`, `respond_html`, `respond_json`, `respond_text`, `redirect`, `pass_to_assets`
  - Async outbound `fetch`: `fetch_get`, `fetch_send` (results delivered to `@ answer '<done_route>'`)
  - Host clock, CSPRNG, & encoding: `now_ms`, `now_s`, `now_iso`, `random_hex`, `url_encode`, `url_decode`, `base64url_encode`, `base64url_decode`, `timing_safe_eq`
  - Web Crypto bridge (`crypto.subtle`): `sha256_hex`, `hmac_sha256_hex`, `hmac_sha256_b64url`, `hmac_sha256_verify_b64url`, `ed25519_verify_pem` (bridge while native `norma:crypto` Wasm lowering is built in `faber-emit-wasm`)
  - Per-request scratch state, logging, & prototype-safe JSON: `state_get`, `state_set`, `log`, `json_get`, `json_len`, `json_has`, `json_quote`, `json_canonical`, `json_canonical_without`
- **`cloudflare:d1`** (`src/d1.fab`)
  - Parameterised Cloudflare D1 SQL over `env.DB` (or named bindings via `*_on`): `query`, `first`, `exec` (string params) and `query_json`, `first_json`, `exec_json`, `batch_json` (typed/nullable JSON-array params + `db.batch`)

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
