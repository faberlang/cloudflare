# `faberlang/cloudflare` — Agent Instructions

Pure-Faber Cloudflare Workers, D1, R2, and Durable Objects route contracts (`cloudflare:*`), zero-boilerplate WebAssembly 1.0 build CLI (`bin/faber-cloudflare`), JS Worker/Wasm host runtime (`runtime/`), and native JIT Worker test host (`testing/`).

## Repository Layout

| Path | Role |
| --- | --- |
| `faber.toml` | Package manifest (`cloudflare`, `balbus` edition, `[routes]` prefixes for `cf`, `d1`, `r2`, `durable`) |
| `src/{worker,d1,r2,durable}.fab` | Scoped `@faberlang/cloudflare*` external route contracts (`cloudflare:{worker,d1,r2,durable}`) |
| `runtime/` | `cloudflare-host.mjs` (Workers `fetch`/`scheduled` bridge), `wasm-core.mjs`, `vector.mjs`, `tensor.mjs`, `wasm-core-1.39.mjs` |
| `bin/faber-cloudflare` | Node CLI (`check`/`build`) compiling `.fab` Workers to `dist/app.wasm` + `dist/worker.mjs` + runtime |
| `testing/` | Native JIT Worker test host (`cf_test.fab`), self-test (`example.fab`), and usage docs (`README.md`) |
| `apps/hello-worker/` | Pure-Faber reference Worker using `cloudflare:*` and `pagina:*` with `wrangler.jsonc` |
| `tests/` | `worker-host.test.mjs` (Node + mock D1/R2/DO/AI/Cron) and `arena-worker.test.mjs` (arena Wasm suite) |
| `scripta/check` | Full local and CI verification script |

## Key Architecture Invariants

- **Wasm runtime sync:** `runtime/wasm-core.mjs`, `runtime/vector.mjs`, and `runtime/tensor.mjs` mirror `faberlang/faber` (`emitters/wasm/runtime/{core,vector,tensor}.mjs`, where `core.mjs` becomes `runtime/wasm-core.mjs`). Always update all three together from the same `faberlang/faber` revision. Keep `runtime/wasm-core-1.39.mjs` intact as the `faber 1.39.x` fallback in `bin/faber-cloudflare` unless explicitly retiring 1.39 support.
- **Contract / host / test-host parity:** Keep `src/*.fab` (`@faberlang/cloudflare`, `@faberlang/cloudflare/d1`, `@faberlang/cloudflare/r2`, `@faberlang/cloudflare/do`), `runtime/cloudflare-host.mjs` dispatch, and `testing/cf_test.fab` native JIT test answers in sync whenever adding or changing routes.
- **Sibling `pagina` dependency:** `apps/hello-worker/` imports `pagina:pagina` and `pagina:route` via `LIBRARY_HOME` (defaults to parent directory `..` when `pagina/` sits beside `cloudflare/`).
- **Test hygiene:** Running `testing/cf_test.fab` creates `.cf-test-<pid>` temporary directories in the working directory; keep them out of git (use synthetic test data only).

## Verification

Run the full check suite from the repo root:

```bash
LIBRARY_HOME=/path/to/libs ./scripta/check
# Optional overrides: FABER=/path/to/faber FABER_EMIT_WASM_BIN=/path/to/emit-wasm
```

`./scripta/check` runs in sequence:
1. `faber check` on `src/worker.fab`, `src/d1.fab`, `src/r2.fab`, and `src/durable.fab`.
2. Native JIT Worker tests: `faber check --deny-warnings testing/cf_test.fab` and `faber test --deny-warnings --library-home "$LIBRARY_HOME" testing/example.fab` (uses `sqlite3` on `PATH` for D1).
3. `bin/faber-cloudflare check` and `bin/faber-cloudflare build` in `apps/hello-worker/`.
4. `node tests/worker-host.test.mjs` against the built `apps/hello-worker/dist/` bundle.
5. `node tests/arena-worker.test.mjs` (skips unless `FABER_EMIT_WASM_BIN` is set).

Note: `.github/workflows/ci.yml` pins `FABER_TAG` (currently `faber-v1.43.0`) and checks out `faberlang/pagina` alongside `cloudflare` before running `./scripta/check`.

## Public Repo Boundary

`faberlang/cloudflare` is a **public** repository. Never commit local filesystem paths, machine hostnames, credentials, or references to private repositories or internal orchestration systems.
