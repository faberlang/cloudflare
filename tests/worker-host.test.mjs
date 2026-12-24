import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCloudflareWorker } from "../apps/hello-worker/dist/cloudflare-host.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const WASM_PATH = path.join(ROOT, "apps/hello-worker/dist/app.wasm");

const wasmBytes = fs.readFileSync(WASM_PATH);
const wasmModule = new WebAssembly.Module(wasmBytes);

function createMockD1() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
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
            rows.push({ id, title: String(bound[0] ?? ""), tag: bound.length > 1 ? bound[1] : null });
            return { success: true, meta: { changes: 1, last_row_id: id } };
          }
          throw new Error(`unexpected D1 exec SQL: ${sql}`);
        },
        async all() {
          if (/^SELECT id, title, tag FROM notes/i.test(sql)) {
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

function createMockR2() {
  const store = new Map();
  return {
    async put(key, value, opts = {}) {
      const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
      const rec = {
        bytes,
        size: bytes.byteLength,
        etag: `"etag-${bytes.byteLength}"`,
        httpMetadata: opts.httpMetadata ?? {},
        customMetadata: opts.customMetadata ?? {},
        async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
        async text() { return new TextDecoder().decode(bytes); },
      };
      store.set(key, rec);
      return rec;
    },
    async get(key) {
      return store.get(key) ?? null;
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

const fetchedUrls = [];
const doBroadcasts = [];
const worker = createCloudflareWorker(wasmModule, {
  fetchImpl: async (url) => {
    fetchedUrls.push(String(url));
    return new Response(`upstream-ok:${url}`, {
      status: 200,
      headers: { etag: 'W/"abc123"' },
    });
  },
});

const mockDb = createMockD1();
const mockBucket = createMockR2();
const env = {
  APP_NAME: "Faber on Cloudflare",
  UPSTREAM_URL: "https://upstream.test",
  DB: mockDb,
  BUCKET: mockBucket,
  HUB: {
    getByName(name) {
      return {
        async fetch(req) {
          return new Response(JSON.stringify({ do_room: name, path: new URL(req.url).pathname }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
        async broadcast(ev) {
          doBroadcasts.push({ room: name, ev });
          return { delivered: 1 };
        },
      };
    },
  },
  SVC: {
    async fetch(req) {
      assert.ok(req instanceof Request, "service binding fetch receives a Request");
      return new Response(JSON.stringify({ svc: true, url: req.url, redirect: req.redirect }), {
        status: 302,
        headers: { location: "https://evil.invalid" },
      });
    },
  },
  AI: {
    gateway(id) {
      return {
        async run(payload) {
          return new Response(JSON.stringify({ gateway: id, provider: payload.provider }), {
            status: 200,
            headers: { "content-type": "application/json", "x-aig": "ok" },
          });
        },
      };
    },
  },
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

// 3. Typed / nullable D1 insert + list round-trip (null tag + string tag)
const rCreate1 = await worker.fetch(
  new Request("https://demo.workers.dev/api/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Ship Wasm Worker" }),
  }),
  env,
);
assert.equal(rCreate1.status, 201);
assert.deepEqual(await rCreate1.json(), { ok: true, id: 1 });

const rCreate2 = await worker.fetch(
  new Request("https://demo.workers.dev/api/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "With tag", tag: "v1" }),
  }),
  env,
);
assert.equal(rCreate2.status, 201);
assert.deepEqual(await rCreate2.json(), { ok: true, id: 2 });

const rList = await worker.fetch(new Request("https://demo.workers.dev/api/notes"), env);
assert.equal(rList.status, 200);
const listed = await rList.json();
assert.equal(listed.ok, true);
assert.equal(listed.count, 2);
assert.deepEqual(listed.rows, [
  { id: 1, title: "Ship Wasm Worker", tag: null },
  { id: 2, title: "With tag", tag: "v1" },
]);

// 4. Missing D1 binding fails closed with 500
const rNoDb = await worker.fetch(new Request("https://demo.workers.dev/api/notes"), {});
assert.equal(rNoDb.status, 500);
const noDbJson = await rNoDb.json();
assert.equal(noDbJson.ok, false);
assert.match(noDbJson.error, /not configured/);

// 5. Async outbound fetch + response headers + per-request scratch state
const rProxy = await worker.fetch(new Request("https://demo.workers.dev/api/proxy/item-42"), env);
assert.equal(rProxy.status, 200);
assert.deepEqual(await rProxy.json(), {
  id: "item-42",
  upstream_status: 200,
  body: "upstream-ok:https://upstream.test/items/item-42",
  etag: 'W/"abc123"',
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

// 8. Chained Web Crypto HMAC-SHA256 sign -> verify + clock + CSPRNG + base64url + url_encode + origin
const rCrypto = await worker.fetch(new Request("https://demo.workers.dev/api/crypto/roundtrip"), env);
assert.equal(rCrypto.status, 200);
assert.deepEqual(await rCrypto.json(), {
  verified: true,
  nonce_len: 16,
  origin: "https://demo.workers.dev",
  url_enc: "a%20b%2Fc",
  decoded_ok: true,
});

// 9. Canonical JSON + Web Crypto Ed25519 SPKI PEM verification (valid + tampered)
const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const spki = new Uint8Array(await crypto.subtle.exportKey("spki", kp.publicKey));
const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(spki).toString("base64")}\n-----END PUBLIC KEY-----`;
const unsignedCanonical = '{"a":1,"z":"ok"}';
const sigBytes = new Uint8Array(
  await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(unsignedCanonical)),
);
const sigB64 = Buffer.from(sigBytes).toString("base64");

const rEdValid = await worker.fetch(
  new Request("https://demo.workers.dev/api/crypto/ed25519", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      public_key_pem: pem,
      evidence: { z: "ok", a: 1, signature: { alg: "ed25519", value: sigB64 } },
    }),
  }),
  env,
);
assert.equal(rEdValid.status, 200);
assert.deepEqual(await rEdValid.json(), { valid: true, canonical: unsignedCanonical });

const rEdTampered = await worker.fetch(
  new Request("https://demo.workers.dev/api/crypto/ed25519", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      public_key_pem: pem,
      evidence: { z: "tampered", a: 1, signature: { alg: "ed25519", value: sigB64 } },
    }),
  }),
  env,
);
assert.equal(rEdTampered.status, 200);
assert.deepEqual(await rEdTampered.json(), { valid: false, canonical: '{"a":1,"z":"tampered"}' });

// 10. Server-Timing header reports wasm_init, handler, crypto/d1/fetch, and total
const stCrypto = rEdValid.headers.get("server-timing") ?? "";
assert.ok(stCrypto.includes("wasm_init;dur="), `expected wasm_init in ${stCrypto}`);
assert.ok(stCrypto.includes("handler;dur="), `expected handler in ${stCrypto}`);
assert.ok(stCrypto.includes("crypto;dur="), `expected crypto in ${stCrypto}`);
assert.ok(stCrypto.includes("total;dur="), `expected total in ${stCrypto}`);

const rNoTiming = await createCloudflareWorker(wasmModule, { serverTiming: false }).fetch(
  new Request("https://demo.workers.dev/health"),
  env,
);
assert.equal(rNoTiming.headers.get("server-timing"), null);

// 11. Warm Wasm instance reuse keeps concurrent requests fully isolated
const [rConcA, rConcB] = await Promise.all([
  worker.fetch(new Request("https://demo.workers.dev/api/proxy/item-alpha"), env),
  worker.fetch(new Request("https://demo.workers.dev/api/proxy/item-beta"), env),
]);
assert.equal(rConcA.status, 200);
assert.equal(rConcB.status, 200);
assert.equal((await rConcA.json()).id, "item-alpha");
assert.equal((await rConcB.json()).id, "item-beta");
assert.ok((rConcB.headers.get("server-timing") ?? "").includes("wasm_init;dur=0.0"), "warm reuse skips Wasm instantiation");

// 12. AES-256-GCM encrypt/decrypt with AAD + tamper rejection
const aesKeyB64 = crypto.randomBytes(32).toString("base64");
const rAes = await worker.fetch(
  new Request("https://demo.workers.dev/api/crypto/aes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: aesKeyB64, plaintext: "sk-secret-value", aad: "org_1:openrouter:v1" }),
  }),
  env,
);
assert.equal(rAes.status, 200);
assert.deepEqual(await rAes.json(), { plaintext: "sk-secret-value", tamper_rejected: true });

// 13. RS256 signing (PKCS#1 RSA PRIVATE KEY — GitHub App format)
const rsaPair = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const rRs = await worker.fetch(
  new Request("https://demo.workers.dev/api/crypto/rs256", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ private_key_pem: rsaPair.privateKey, message: "hdr.payload" }),
  }),
  env,
);
assert.equal(rRs.status, 200);
const rsData = await rRs.json();
assert.equal(rsData.ok, true);
const rsaVerified = crypto.verify(
  "RSA-SHA256",
  Buffer.from("hdr.payload"),
  rsaPair.publicKey,
  Buffer.from(rsData.sig_b64url, "base64url"),
);
assert.equal(rsaVerified, true, "RS256 PKCS#1 signature verifies with public key");

// 14. R2 binary upload + exact binary download
const binPayload = new Uint8Array([0, 1, 2, 255, 128, 42]);
const rR2Put = await worker.fetch(
  new Request("https://demo.workers.dev/api/r2/item", {
    method: "POST",
    body: binPayload,
  }),
  env,
);
assert.equal(rR2Put.status, 201);
assert.deepEqual(await rR2Put.json(), { ok: true, bytes: 6, size: 6 });

const rR2Get = await worker.fetch(new Request("https://demo.workers.dev/api/r2/item"), env);
assert.equal(rR2Get.status, 200);
assert.deepEqual(new Uint8Array(await rR2Get.arrayBuffer()), binPayload);

// 15. Durable Object fetch handoff + RPC call
const rDoFetch = await worker.fetch(new Request("https://demo.workers.dev/api/do/stream"), env);
assert.equal(rDoFetch.status, 200);
assert.deepEqual(await rDoFetch.json(), { do_room: "room-1", path: "/api/do/stream" });

const rDoCall = await worker.fetch(
  new Request("https://demo.workers.dev/api/do/broadcast", {
    method: "POST",
    body: JSON.stringify({ type: "ping" }),
  }),
  env,
);
assert.equal(rDoCall.status, 200);
assert.deepEqual(await rDoCall.json(), { ok: true, result: { delivered: 1 }, error: "" });
assert.deepEqual(doBroadcasts, [{ room: "room-1", ev: { type: "ping" } }]);

// 16. Service Binding fetch_opts + redirect: "manual" + AI Gateway + sleep_ms
const rSvc = await worker.fetch(new Request("https://demo.workers.dev/api/svc/ping"), env);
assert.equal(rSvc.status, 200);
const svcData = await rSvc.json();
assert.equal(svcData.status, 302);
assert.equal(svcData.headers.location, "https://evil.invalid");

const rAig = await worker.fetch(new Request("https://demo.workers.dev/api/aig/run"), env);
assert.equal(rAig.status, 200);
const aigData = await rAig.json();
assert.equal(aigData.status, 200);
assert.equal(aigData.headers["x-aig"], "ok");
assert.deepEqual(JSON.parse(aigData.body), { gateway: "default", provider: "openrouter" });

const rSleep = await worker.fetch(new Request("https://demo.workers.dev/api/sleep"), env);
assert.equal(rSleep.status, 200);
assert.deepEqual(await rSleep.json(), { slept: true });

// 17. Scheduled cron trigger (`scheduled()`)
const prevCount = mockDb.rows.length;
await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, env);
assert.equal(mockDb.rows.length, prevCount + 1);
assert.equal(mockDb.rows.at(-1).title, "cron:*/5 * * * *");
assert.equal(mockDb.rows.at(-1).tag, "cron");

console.log(`[PASS] cloudflare-host.mjs + hello-worker (${wasmBytes.length}B app.wasm): 17/17 suites verified`);
