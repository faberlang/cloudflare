# Native Worker tests

[cf_test.fab](cf_test.fab) supplies test-only answers for the scoped Cloudflare contracts. [example.fab](example.fab) exercises a Worker through those contracts on the Faber 1.39 JIT. Run it from this repository with a library parent containing the `cloudflare` checkout.

```sh
faber test --library-home "$LIBRARY_HOME" testing/example.fab
```

The native tests run without Node, Wasm, Cloudflare credentials or network access. D1 uses a recent SQLite CLI on PATH with JSON mode, safe mode and parameter support.

## Use in another package

Faber 1.39 links these overrides from a package-local module. Stage the file from the pinned library checkout before testing. Keep this generated copy out of version control and outside the production source tree.

```sh
mkdir -p fixtures
cp "$LIBRARY_HOME/cloudflare/testing/cf_test.fab" fixtures/cf_test.fab
```

Add `fixtures = "fixtures"` under `[paths.templates]` in faber.toml. In the entry module's inline test section, import the real Worker and the staged host. Adapt the path and expected response to the Worker.

```faber
+++ faber test
import from "./main" let app
import from "§fixtures/cf_test" let mock

describe "Worker" {
    test "health" {
        mock.start()
        mock.request("GET", "https://example.test/health", "")
        call 'http:request' ("") ↦ void ⊥ pass
        assert mock.status() ≡ 200
        mock.finish()
    }
}
```

Run `faber test --library-home "$LIBRARY_HOME" .`. Each case owns a private `.cf-test-<pid>` directory under the working directory. Use synthetic data only. Ignore these directories in git. A failed case can leave its directory for inspection. The host serializes state to disk so independent answer invocations can share it. It supports one active request per test process.

## Driving requests

- Call `start()` once. Start each HTTP request with `request(method, absolute_url, body)`. Use a normalized absolute URL. Set `header(name, value)`, `env(name, value)` and `clock(milliseconds, iso)` after each request reset. The clock defaults to zero and an empty ISO string. Timers queue a completion without advancing the clock.
- Inspect `status()`, `response_header(name)`, `body()` or `body_b64()`. Status zero means no response yet. A new request clears headers, environment, scratch state, recorded calls, fixtures and clock. SQLite files survive.
- Use `expect(operation, payload)` in call order. The payload is the raw string the Worker callback receives. Operation names match the route suffix, including `fetch`, `fetch_opts`, `fetch_cached`, `ai_gateway_run`, `r2:get`, `r2:put`, `do:call`, crypto and compression operations. For `do:fetch` and `pass_assets`, supply a JSON object with status, type and body. For `random_hex`, provide a fixed hex string. Logs and timers are recorded without consuming fixtures.
- Inspect `calls()`, `operation(i)` and `argument(i, position)` using zero-based indices. Check arguments explicitly. Script matching checks the operation name only. An empty callback still records the operation and consumes its fixture.
- Inspect `pending()` and `next_route()`. Faber calls use literal routes, so consume the queued payload and call the real answer explicitly. A callback can enqueue more work. Drain before starting the next request. `finish()` cleans up and fails on leftover fixtures or callbacks.

```faber
let string result ← mock.take("http:listed")
call 'http:listed' (result) ↦ void ⊥ pass
```

## D1 and fidelity

Use `migrate("DB", "migrations")` for ordered SQL files and `seed("DB", sql)` for setup. Use trusted SQL and synthetic parameters only. The host invokes sqlite3 directly with argv, which is subject to OS size limits. Each binding gets a separate file. Queries use positional SQLite parameters. A batch runs in one transaction. Statements execute immediately and completion delivery is deferred. Use one statement per D1 operation. Connection-local state, SQL error strings and change metadata can differ from D1.

R2, Durable Objects, outbound requests, randomness, cryptography and compression use fixtures. Equality checks compare strings without timing guarantees. JSON canonicalization follows Faber sorting and numeric serialization. Keep runtime integration coverage for cryptographic correctness, browser URL and Unicode edge cases, timing headers, WebSockets, races, Worker scheduling and emitted Wasm.

### SQLite batch behavior

The CLI binds parameters through its own temporary table. Those writes would otherwise change the value of SQLite's `changes()` before a conditional update. The test host copies the preceding count into a temporary table (one row per change) and deletes its rows after binding. Use small fixtures. Per-statement result metadata checks `total_changes()` before and after the application SQL so an empty read reports zero changes. The host's own bookkeeping affects absolute `total_changes()` values. The temporary table names `cf_before` and `cf_previous_changes` are reserved for the test host.
