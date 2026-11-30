import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { summarize } from "../cost";
import { Indexer } from "../indexer";
import { Knowledge } from "../okf/knowledge";
import { BrainStore } from "../store";
import { BrainWorkspace } from "../workspace";
import { AdminTools, Resources } from "@app-brain/brain-protocol";
import { cleanDir } from "./cleanDir";
import { connect, fixture, readJson, ready, tool } from "./helpers";

const made: string[] = [];
const stores: BrainStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) { try { s.close(); } catch { /* closed */ } } for (const d of made.splice(0)) cleanDir(d); });

const tmp = () => { const d = mkdtempSync(path.join(tmpdir(), "brain-robust-")); made.push(d); return d; };

async function project(files: Record<string, string> = {}) {
  const ws = tmp();
  const all = { "src/a.ts": "export function a() { return 1; }\n", "src/b.ts": "import { a } from './a';\nexport function b() { return a(); }\n", ...files };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    writeFileSync(path.join(ws, rel), body);
  }
  execFileSync("git", ["init", "-q"], { cwd: ws });
  const bw = new BrainWorkspace(ws);
  await bw.init();
  const store = BrainStore.open(":memory:");
  stores.push(store);
  const indexer = new Indexer(bw, store);
  await indexer.run();
  const k = new Knowledge(bw, () => store, () => {});
  const save = (target: string, summary = "A summary that is long enough to keep.") =>
    k.saveSummary({ target, description: "Does it.", summary, model: "m", client: "agent" });
  return { ws, bw, store, indexer, k, save };
}

const call = (target: string, outcome = "generated") => ({
  target, kind: "file", provider: null, model: "m", mode: "agent", inputTokens: 10, outputTokens: 5, tokensSource: "estimated" as const, costUsd: 0.5, costSource: "price-table", outcome,
});

describe("the database file", () => {
  it("keeps the cost history when the format changes, and rebuilds the index", () => {
    const file = path.join(tmp(), ".cache", "brain.db");
    const s = BrainStore.open(file);
    s.putFile({ path: "a.ts", lang: "typescript", size: 1, mtimeMs: 1, hash: "h", parsed: true, hadErrors: false }, [], []);
    s.logLlmCall(call("a.ts"));
    s.logLlmCall(call("b.ts", "approved"));
    s.close();
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA user_version = 1"); // an older install wrote it
    raw.close();

    const again = BrainStore.open(file);
    stores.push(again);
    assert.equal(again.counts().files, 0, "the index is a cache and is rebuilt");
    assert.deepEqual(again.llmCallRows().map((r) => [r.target, r.outcome, r.cost_usd]), [["a.ts", "generated", 0.5], ["b.ts", "approved", 0.5]], "what generating docs cost is not");
  });

  it("moves a file that is not a database aside and starts again, instead of failing to start", () => {
    const file = path.join(tmp(), ".cache", "brain.db");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "this is not a database. ".repeat(500));
    const s = BrainStore.open(file);
    stores.push(s);
    assert.equal(s.counts().files, 0);
    assert.ok(existsSync(file + ".corrupt"), "kept for a look, not deleted");
  });

  it("does not fail a batch of vectors because one symbol was deleted while it was being embedded", () => {
    const s = BrainStore.open(":memory:");
    stores.push(s);
    const sym = (name: string) => ({ name, qualifiedName: name, kind: "function" as const, startLine: 1, endLine: 1, signature: `function ${name}()`, docstring: null, bodyHash: name, exported: true });
    s.putFile({ path: "a.ts", lang: "typescript", size: 1, mtimeMs: 1, hash: "a", parsed: true, hadErrors: false }, [sym("one"), sym("two")], []);
    const ids = s.symbolsNeedingVectors("m", 10).map((r) => r.id);
    assert.equal(ids.length, 2);
    s.removeFile("a.ts"); // the symbols are gone before their vectors are saved
    s.putFile({ path: "b.ts", lang: "typescript", size: 1, mtimeMs: 1, hash: "b", parsed: true, hadErrors: false }, [sym("three")], []);
    const vec = (x: number) => Float32Array.from([x, 0]);
    assert.doesNotThrow(() => s.putVectors("m", ids.map((id) => ({ symbolId: id, hash: "h" + id, vec: vec(1) }))));
    assert.equal(s.vectorCounts("m").have, ids.filter((id) => s.symbolsByIds([id]).length > 0).length, "only vectors of symbols that still exist are kept");
  });

  it("counts a change to files or edges as a new revision, and a read as none", () => {
    const s = BrainStore.open(":memory:");
    stores.push(s);
    const r0 = s.revision;
    s.counts(); s.files();
    assert.equal(s.revision, r0);
    s.putFile({ path: "a.ts", lang: "typescript", size: 1, mtimeMs: 1, hash: "a", parsed: true, hadErrors: false }, [], []);
    const r1 = s.revision;
    assert.ok(r1 > r0);
    s.replaceImportEdges([]);
    assert.ok(s.revision > r1);
    const r2 = s.revision;
    s.removeFile("a.ts");
    assert.ok(s.revision > r2);
  });
});

describe("what is waiting for review in the cost view", () => {
  it("is one call per target, however many times it was drafted", async () => {
    const { bw, store, k, save } = await project();
    for (let i = 0; i < 3; i++) await save("src/a.ts");
    const cost = () => summarize(store.llmCallRows(), { pricing: {}, docs: { granularity: "module", autoGenerate: false, maxCostUsd: null } });
    assert.equal((await k.pending()).length, 1);
    assert.equal(cost().totals.pending, 1, "it said 3");
    assert.equal(cost().totals.regenerations, 2);
    await k.review({ target: "src/a.ts", action: "approve", by: "me" });
    assert.deepEqual([cost().totals.pending, cost().totals.approved], [0, 1], "it said 2 waiting for good");
    await save("src/a.ts"); // regenerated after approval: the approval stays, the new draft waits
    assert.deepEqual([cost().totals.pending, cost().totals.approved], [1, 1]);
    void bw;
  });
});

describe("a draft saved while another is being decided on", () => {
  for (const action of ["approve", "reject"] as const) {
    it(`is not thrown away by ${action === "approve" ? "approving" : "rejecting"} the older one`, async () => {
      const { k, save } = await project();
      await save("src/a.ts", "The first version of the summary, long enough.");
      const snapshot = { drafts: (await k.bundle.list("drafts")).concepts, targets: k.targets() }; // what a review in progress was working from
      await save("src/a.ts", "A different, newer summary written in the meantime.");
      await k.review({ target: "src/a.ts", action, by: "me" }, snapshot);
      const waiting = await k.pending();
      assert.equal(waiting.length, 1, "the newer draft is still waiting");
      assert.match((await k.bundle.read("drafts", "files/src/a.ts.md") as { body: string }).body, /newer summary/);
      if (action === "approve") assert.match((await k.bundle.read("knowledge", "files/src/a.ts.md") as { body: string }).body, /first version/);
    });
  }

  it("is removed as before when nothing replaced it", async () => {
    const { k, save } = await project();
    await save("src/a.ts");
    await k.review({ target: "src/a.ts", action: "approve", by: "me" });
    assert.equal((await k.pending()).length, 0);
  });
});

describe("the knowledge bundle under concurrent writes", () => {
  it("keeps every log entry when many are written at once", async () => {
    const { k } = await project();
    await Promise.all(Array.from({ length: 30 }, (_, i) => k.bundle.log("Update", `entry number ${i}`)));
    const log = readFileSync(k.bundle.dir("knowledge") + "/log.md", "utf8");
    for (let i = 0; i < 30; i++) assert.ok(log.includes(`entry number ${i}\n`) || log.endsWith(`entry number ${i}`), `entry ${i} was lost`);
  });

  it("does not parse a document again until it changes, and gives each caller its own copy", async () => {
    const { k, save } = await project();
    await save("src/a.ts");
    const first = (await k.bundle.list("drafts")).concepts[0];
    (first.fm.brain as Record<string, unknown>).depends_on = ["tampered"]; // what review() does to the copy it is given
    const second = (await k.bundle.list("drafts")).concepts[0];
    assert.notDeepEqual((second.fm.brain as Record<string, unknown>).depends_on, ["tampered"], "a caller's edit does not leak into the cache");
    await save("src/a.ts", "Now a changed summary that is long enough to keep.");
    assert.match((await k.bundle.list("drafts")).concepts[0].body, /changed summary/, "a rewritten document is read again");
  });
});

describe("the documentable targets", () => {
  it("are worked out once per index state, and again when the index changes", async () => {
    const { ws, indexer, k } = await project();
    const first = k.targets();
    assert.equal(k.targets(), first, "same answer, not recomputed");
    writeFileSync(path.join(ws, "src", "c.ts"), "export function c() { return 3; }\n");
    await indexer.run();
    const second = k.targets();
    assert.notEqual(second, first);
    assert.ok(second.some((t) => t.target === "src/c.ts") && !first.some((t) => t.target === "src/c.ts"));
  });

  it("count importers outside a module once, as before", async () => {
    const { k } = await project({ "lib/x.ts": "export const x = 1;\nexport function fx() { return x; }\n", "lib/y.ts": "import { x } from './x';\nexport function fy() { return x; }\n", "src/c.ts": "import { fx } from '../lib/x';\nexport function c() { return fx(); }\n" });
    const lib = k.targets().find((t) => t.kind === "module" && t.target === "lib")!;
    assert.equal(lib.importedBy, 1, "src/c.ts imports lib/x.ts; lib/y.ts is inside the module");
  });
});

describe("index runs", () => {
  it("are joined when asked for while one is already waiting, and queue another when one has started", async () => {
    const { bw, store } = await project();
    let scans = 0;
    const indexer = new Indexer(bw, store, { onProgress: (m) => { if (m === "Scanning files") scans++; } });
    await Promise.all([indexer.run(), indexer.run(), indexer.run(), indexer.run()]);
    assert.equal(scans, 1, "four requests before any run started are one run");
    scans = 0;
    const running = indexer.run();
    await new Promise((r) => setImmediate(r)); // it has started: files changed from here on are not in it
    await Promise.all([running, indexer.run(), indexer.run(), indexer.run()]);
    assert.equal(scans, 2, "one for the run in progress, one more for everything asked for since");
  });
});

describe("the secrets a private server holds", () => {
  it("are not in the environment of the programs it starts, and still work for the server", { skip: process.platform === "win32" }, async () => {
    // A stand-in for git that records the environment it was started with. The server runs git to list files.
    const bin = tmp();
    const dump = path.join(bin, "env.txt");
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\nenv > "${dump}"\nexit 0\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    const KEY = "sk-ant-api03-PRIVATESERVERSECRET0123456789";
    const ws = fixture();
    const c = await connect(ws, { admin: true, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, BRAIN_LLM_MODE: "api-key", BRAIN_LLM_API_KEY: KEY } });
    try {
      await ready(c, 0);
      for (let i = 0; i < 100 && !existsSync(dump); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(dump), "the stand-in git was run");
      const seen = readFileSync(dump, "utf8");
      assert.ok(!seen.includes("BRAIN_ADMIN_TOKEN"), "the admin token reached a child process");
      assert.ok(!seen.includes(KEY) && !seen.includes("BRAIN_LLM_API_KEY"), "the API key reached a child process");
      // ...and the server itself still has both.
      assert.equal((await tool(c, AdminTools.getConfig)).isError, false, "the admin token still works");
      assert.equal((await readJson(c, Resources.status)).llm.ready, true, "the key is still there for the model calls");
    } finally { await c.close(); cleanDir(ws); }
  });
});
