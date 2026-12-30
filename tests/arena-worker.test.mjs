import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { createCloudflareWorker } from "../runtime/cloudflare-host.mjs";

const WORKER_ARENA_SRC = `+++ toml
locale = "en"

+++ faber
answer '@faberlang/cloudflare:respond' (list<string> args) external → void

fn sanitize_chunk(signed round) arena → string {
    mut string buf ← "["
    for exclusive 60 let i {
        if i ≻ 0 {
            buf ← buf + ","
        }
        buf ← buf + «{"i":§,"r":§,"v":"scratch_§_§"}»(i, round, round, i)
    }
    buf ← buf + "]"
    return "chunk:§:§"(round, buf.length())
}

@ public
answer 'http:request' (string req_path) → void {
    mut list<string> summaries ← []
    for exclusive 20 let r {
        summaries.append(sanitize_chunk(r))
    }
    let string body ← «{"path":"§","count":§,"first":"§","last":"§"}»(
        req_path,
        summaries.length(),
        summaries[0],
        summaries[19]
    )
    call '@faberlang/cloudflare:respond' (["200", "application/json; charset=utf-8", body]) ↦ void ⊥ pass
}
`;

const WORKER_ARENA_PROMOTE_SRC = `+++ toml
locale = "en"

+++ faber
answer '@faberlang/cloudflare:respond' (list<string> args) external → void

class Chunk {
    let string label
    let list<string> parts
    let i128 digest
}

fn handle_graph(signed round) arena → list<string> {
    mut list<string> parts ← []
    for exclusive 4 let i {
        let string scratch ← «{"r":§,"i":§,"pad":"scratch_§_§"}»(round, i, round, i)
        parts.append("h§:§:§"(round, i, scratch.length()))
    }
    return parts
}

fn digest_of(signed round) → i128 {
    mut i128 acc ← 1
    for exclusive 4 let i {
        acc ← acc * 1000000007 + 12345
    }
    return acc + round
}

fn wide_digest(signed round) arena → i128 {
    let i128 acc ← digest_of(round)
    return acc
}

fn arena_chunk(signed round) arena → Chunk {
    mut list<string> parts ← []
    for exclusive 3 let i {
        parts.append("p§_§"(round, i))
    }
    return Chunk { label ← "chunk:§"(round), parts ← parts, digest ← digest_of(round) }
}

fn failing_payload(signed round) arena → string ⇥ string {
    let string buf ← "arena-fail:§:§"(round, 2000000000 + round)
    throw buf if buf.length() ≻ 0
    return buf
}

fn caught_error(signed round) → string {
    mut string out ← ""
    do {
        let string v ← failing_payload(round)
        out ← "ok:§"(v)
    }
    catch err {
        match err {
            case string let reason {
                out ← "caught:§"(reason)
            }
        }
    }
    return out
}

@ public
answer 'http:request' (string req_path) → void {
    mut string graph ← ""
    for exclusive 20 let r {
        let list<string> parts ← handle_graph(r)
        graph ← "§[§|§]"(graph, parts[0], parts[3])
    }
    mut string chunks ← ""
    for exclusive 20 let r {
        let Chunk c ← arena_chunk(r)
        chunks ← "§[§|§|§|§]"(chunks, c.label, c.parts[0], c.parts[2], c.digest)
    }
    mut string wides ← ""
    for exclusive 20 let r {
        wides ← "§[§]"(wides, wide_digest(r))
    }
    mut string errs ← ""
    for exclusive 20 let r {
        errs ← "§[§]"(errs, caught_error(r))
    }
    let string body ← «{"path":"§","graph":"§","chunk":"§","wide":"§","err":"§"}»(
        req_path, graph, chunks, wides, errs
    )
    call '@faberlang/cloudflare:respond' (["200", "application/json; charset=utf-8", body]) ↦ void ⊥ pass
}
`;

// Mirrors `digest_of` in WORKER_ARENA_PROMOTE_SRC: four widenings push the value
// past signed 63 bits so the runtime must hold it as a `wide` handle.
function digestOf(round) {
  let acc = 1n;
  for (let i = 0; i < 4; i += 1) {
    acc = acc * 1000000007n + 12345n;
  }
  return acc + BigInt(round);
}

// Mirrors the scratch template built inside `handle_graph`.
function scratchOf(round, i) {
  return `{"r":${round},"i":${i},"pad":"scratch_${round}_${i}"}`;
}

function expectedGraph() {
  let out = "";
  for (let r = 0; r < 20; r += 1) {
    out += `[h${r}:0:${scratchOf(r, 0).length}|h${r}:3:${scratchOf(r, 3).length}]`;
  }
  return out;
}

function expectedChunks() {
  let out = "";
  for (let r = 0; r < 20; r += 1) {
    out += `[chunk:${r}|p${r}_0|p${r}_2|${digestOf(r)}]`;
  }
  return out;
}

function expectedWides() {
  let out = "";
  for (let r = 0; r < 20; r += 1) {
    out += `[${digestOf(r)}]`;
  }
  return out;
}

function expectedErrors() {
  let out = "";
  for (let r = 0; r < 20; r += 1) {
    out += `[caught:arena-fail:${r}:${2000000000 + r}]`;
  }
  return out;
}

let promoteWorkerHost = null;

function arenaPromoteWorker(t) {
  const plugin = process.env.FABER_EMIT_WASM_BIN;
  if (!plugin || !fs.existsSync(plugin)) {
    t.skip("set FABER_EMIT_WASM_BIN to run live arena promotion Worker test");
    return null;
  }
  if (promoteWorkerHost) return promoteWorkerHost;
  const faberBin = process.env.FABER ?? "faber";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-arena-promote-"));
  try {
    const fabPath = path.join(tmpDir, "worker.fab");
    fs.writeFileSync(fabPath, WORKER_ARENA_PROMOTE_SRC, "utf8");

    const hir = spawnSync(faberBin, ["emit", "--target", "hir", fabPath], {
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(hir.status, 0, `faber emit hir failed: ${hir.stderr?.toString("utf8")}`);

    const em = spawnSync(plugin, ["emit", "-"], {
      input: hir.stdout,
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(em.status, 0, `faber-emit-wasm failed: ${em.stderr?.toString("utf8")}`);

    promoteWorkerHost = createCloudflareWorker(new Uint8Array(em.stdout));
    return promoteWorkerHost;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function fetchPromoteJson(worker, route, field, expected) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await worker.fetch(new Request(`https://example.test${route}`), {}, {});
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.path, route);
    assert.equal(json[field], expected, `${field} changed on request ${attempt}`);
  }
}

test("Cloudflare Worker arena function reclaims scratch strings inside a request", async (t) => {
  const plugin = process.env.FABER_EMIT_WASM_BIN;
  if (!plugin || !fs.existsSync(plugin)) {
    t.skip("set FABER_EMIT_WASM_BIN to run live arena Worker test");
    return;
  }
  const faberBin = process.env.FABER ?? "faber";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-arena-worker-"));
  try {
    const fabPath = path.join(tmpDir, "worker.fab");
    fs.writeFileSync(fabPath, WORKER_ARENA_SRC, "utf8");

    const hir = spawnSync(faberBin, ["emit", "--target", "hir", fabPath], {
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(hir.status, 0, `faber emit hir failed: ${hir.stderr?.toString("utf8")}`);

    const em = spawnSync(plugin, ["emit", "-"], {
      input: hir.stdout,
      encoding: null,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(em.status, 0, `faber-emit-wasm failed: ${em.stderr?.toString("utf8")}`);

    const worker = createCloudflareWorker(new Uint8Array(em.stdout));
    const res = await worker.fetch(new Request("https://example.test/arena-check"), {}, {});
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.path, "/arena-check");
    assert.equal(json.count, 20);
    assert.ok(json.first.startsWith("chunk:0:"));
    assert.ok(json.last.startsWith("chunk:19:"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Cloudflare Worker arena exit promotes a handle graph out of the truncated arena", async (t) => {
  const worker = arenaPromoteWorker(t);
  if (!worker) return;
  await fetchPromoteJson(worker, "/arena-graph", "graph", expectedGraph());
});

test("Cloudflare Worker arena exit promotes a wide value out of the truncated arena", async (t) => {
  const worker = arenaPromoteWorker(t);
  if (!worker) return;
  await fetchPromoteJson(worker, "/arena-wide", "wide", expectedWides());
});

test("Cloudflare Worker arena exit promotes a struct holding text, handle, and wide fields", async (t) => {
  const worker = arenaPromoteWorker(t);
  if (!worker) return;
  await fetchPromoteJson(worker, "/arena-chunk", "chunk", expectedChunks());
});

test("Cloudflare Worker arena exit promotes a caught error payload out of the truncated arena", async (t) => {
  const worker = arenaPromoteWorker(t);
  if (!worker) return;
  await fetchPromoteJson(worker, "/arena-error", "err", expectedErrors());
});
