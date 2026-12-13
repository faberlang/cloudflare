import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCloudflareWorker } from "../runtime/cloudflare-host.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const WASM_PATH = path.join(ROOT, "apps/hello-worker/dist/app.wasm");

const wasmBytes = fs.readFileSync(WASM_PATH);
const wasmModule = new WebAssembly.Module(wasmBytes);

function createMockD1() {
  const rows = [];
  let nextId = 1;
  return {
    prepare(sql) {
      let bound = [];
      return {
        bind(...params) {
          bound = params;
          return this;
        },
        async run() {
          if (/^INSERT INTO notes/i.test(sql)) {
            const id = nextId++;
            rows.push({ id, title: String(bound[0] ?? "") });
            return { success: true, meta: { changes: 1, last_row_id: id } };
          }
          throw new Error(`unexpected D1 exec SQL: ${sql}`);
        },
        async all() {
          if (/^SELECT id, title FROM notes/i.test(sql)) {
            return { results: rows.map((r) => ({ ...r })) };
          }
          throw new Error(`unexpected D1 query SQL: ${sql}`);
        },
        async first() {
          const all = await this.all();
          return all.results[0] ?? null;
        },
      };
    },
  };
}

const fetchedUrls = [];
const worker = createCloudflareWorker(wasmModule, {
  fetchImpl: async (url) => {
    fetchedUrls.push(String(url));
    return new Response(`upstream-ok:${url}`, { status: 200 });
  },
});

const mockDb = createMockD1();
const env = {
  APP_NAME: "Faber on Cloudflare",
  UPSTREAM_URL: "https://upstream.test",
  DB: mockDb,
  ASSETS: {
    fetch: async (req) => new Response(`asset:${new URL(req.url).pathname}`, { status: 200 }),
  },
};

// 1. Sync SSR home route (pagina:pagina + pagina:route + env + headers + cookies)
const rHome = await worker.fetch(
  new Request("https://demo.workers.dev/", {
    headers: {
      cookie: "user=faber",
      origin: "https://demo.workers.dev",
      host: "demo.workers.dev",
    },
  }),
  env,
);
assert.equal(rHome.status, 200);
assert.equal(rHome.headers.get("content-type"), "text/html; charset=utf-8");
assert.equal(rHome.headers.get("x-powered-by"), "faber-wasm");
const homeHtml = await rHome.text();
assert.ok(homeHtml.startsWith("<!doctype html>"), homeHtml);
assert.ok(homeHtml.includes("<h1>Faber on Cloudflare</h1>"), homeHtml);
assert.ok(homeHtml.includes("User=@faber · same_origin=true"), homeHtml);
assert.ok(homeHtml.includes('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"'), homeHtml);

// 2. D1 validation (empty title -> 400)
const rBad = await worker.fetch(
  new Request("https://demo.workers.dev/api/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "   " }),
  }),
  env,
);
assert.equal(rBad.status, 400);

// 3. D1 insert + list round-trip
const rCreate = await worker.fetch(
  new Request("https://demo.workers.dev/api/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Ship Wasm Worker" }),
  }),
  env,
);
assert.equal(rCreate.status, 201);
assert.deepEqual(await rCreate.json(), { ok: true, id: 1 });

const rList = await worker.fetch(new Request("https://demo.workers.dev/api/notes"), env);
assert.equal(rList.status, 200);
const listed = await rList.json();
assert.equal(listed.ok, true);
assert.equal(listed.count, 1);
assert.deepEqual(listed.rows, [{ id: 1, title: "Ship Wasm Worker" }]);

// 4. Missing D1 binding fails closed with 500
const rNoDb = await worker.fetch(new Request("https://demo.workers.dev/api/notes"), {});
assert.equal(rNoDb.status, 500);
const noDbJson = await rNoDb.json();
assert.equal(noDbJson.ok, false);
assert.match(noDbJson.error, /not configured/);

// 5. Async outbound fetch + per-request scratch state
const rProxy = await worker.fetch(new Request("https://demo.workers.dev/api/proxy/item-42"), env);
assert.equal(rProxy.status, 200);
assert.deepEqual(await rProxy.json(), {
  id: "item-42",
  upstream_status: 200,
  body: "upstream-ok:https://upstream.test/items/item-42",
});
assert.deepEqual(fetchedUrls, ["https://upstream.test/items/item-42"]);

// 6. ASSETS passthrough
const rAsset = await worker.fetch(new Request("https://demo.workers.dev/hello.txt"), env);
assert.equal(rAsset.status, 200);
assert.equal(await rAsset.text(), "asset:/hello.txt");

// 7. 404 fallback
const r404 = await worker.fetch(new Request("https://demo.workers.dev/missing"), env);
assert.equal(r404.status, 404);
assert.equal(await r404.text(), "Not found: /missing");

console.log(`[PASS] cloudflare-host.mjs + hello-worker (${wasmBytes.length}B app.wasm): 7/7 routes verified`);
