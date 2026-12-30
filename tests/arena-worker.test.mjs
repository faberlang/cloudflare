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
