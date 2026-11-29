import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { inSkippedDir, projectDirsOf, scanWorkspace } from "../scan";
import { watchWorkspace } from "../watcher";
import { cleanDir } from "./cleanDir";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) cleanDir(d); });

function repo(files: Record<string, string>, git: boolean): string {
  const dir = mkdtempSync(path.join(tmpdir(), "brain-scan-"));
  made.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  }
  if (git) execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

const CODE = "export function f() { return 1; }\n";
const FILES: Record<string, string> = {
  "src/build/compile.ts": CODE, // a source folder that happens to be called build
  "src/commands/out/print.ts": CODE,
  "src/target/aim.py": "def aim():\n    return 1\n",
  "src/ok.ts": CODE,
  "tools/dist/helper.ts": CODE, // no manifest beside it: not a project's output
  "build/generated.ts": CODE, // the workspace root's own build output
  "dist/bundle.js": CODE,
  "packages/app/package.json": "{}",
  "packages/app/src/index.ts": CODE,
  "packages/app/out/index.js": CODE, // beside a manifest: a package's build output
  "packages/app/dist/index.js": CODE,
  "node_modules/dep/index.js": CODE,
};
const KEPT = ["packages/app/src/index.ts", "src/build/compile.ts", "src/commands/out/print.ts", "src/ok.ts", "src/target/aim.py", "tools/dist/helper.ts"];

describe("which folders are indexed", () => {
  for (const git of [true, false]) {
    it(`keeps source folders named build, out, dist or target, and skips real build output (${git ? "git repository" : "plain folder"})`, async () => {
      const ws = repo(FILES, git);
      const scanned = await scanWorkspace({ workspace: ws, include: [], exclude: [], languages: [] });
      assert.deepEqual(scanned.map((f) => f.path), KEPT);
    });
  }

  it("decides from the path alone, given which folders hold a manifest", () => {
    const projects = projectDirsOf(["package.json", "packages/app/package.json", "svc/pyproject.toml", "src/a.ts"]);
    const skipped = (p: string) => inSkippedDir(p.split("/"), (d) => projects.has(d));
    assert.deepEqual(["out/a.js", "svc/build/x.py", "packages/app/dist/x.js", "a/node_modules/x.js", "build/x.ts"].map(skipped), [true, true, true, true, true]);
    assert.deepEqual(["src/out/a.ts", "src/build/x.ts", "docs/dist/x.ts", "packages/lib/target/x.rs"].map(skipped), [false, false, false, false]);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(20); } return fn(); };
/** inotify watches this process holds (Linux only): what a recursive watcher costs the per-user limit. */
function inotifyWatches(): number {
  let n = 0;
  for (const fd of readdirSync("/proc/self/fdinfo")) {
    try { n += (readFileSync(`/proc/self/fdinfo/${fd}`, "utf8").match(/^inotify /gm) ?? []).length; } catch { /* closed meanwhile */ }
  }
  return n;
}

describe("the file watcher", () => {
  it("reports changes in source folders, including folders made later, and ignores node_modules and the output folder", async () => {
    const ws = repo({ "src/a.ts": CODE, "node_modules/pkg/index.js": CODE, ".brain/knowledge/log.md": "x" }, false);
    let changes = 0;
    const errors: Error[] = [];
    const w = watchWorkspace({ root: ws, outputDirName: ".brain", debounceMs: 30, onChange: () => changes++, onError: (e) => errors.push(e) });
    try {
      writeFileSync(path.join(ws, "src", "a.ts"), CODE + "// changed\n");
      assert.ok(await until(() => changes >= 1), "a change in src is reported");

      mkdirSync(path.join(ws, "src", "deep", "er"), { recursive: true });
      await sleep(300); // the new folders are noticed
      const before = changes;
      writeFileSync(path.join(ws, "src", "deep", "er", "b.ts"), CODE);
      assert.ok(await until(() => changes > before), "a file in a folder created after the watch started is reported");

      await sleep(300);
      const quiet = changes;
      writeFileSync(path.join(ws, "node_modules", "pkg", "index.js"), CODE + "// x\n");
      writeFileSync(path.join(ws, ".brain", "knowledge", "log.md"), "y");
      writeFileSync(path.join(ws, ".env"), "SECRET=1");
      await sleep(400);
      assert.equal(changes, quiet, "ignored folders and secret files do not trigger indexing");
      assert.deepEqual(errors, []);
    } finally { w.close(); }
  });

  it("on Linux does not put a watch on every folder of node_modules", { skip: process.platform !== "linux" }, async () => {
    const files: Record<string, string> = { "src/a.ts": CODE };
    for (let i = 0; i < 300; i++) files[`node_modules/pkg${i}/lib/index.js`] = CODE;
    const ws = repo(files, false);
    const before = inotifyWatches();
    const w = watchWorkspace({ root: ws, outputDirName: ".brain", onChange: () => {} });
    try {
      const used = inotifyWatches() - before;
      assert.ok(used <= 5, `${used} watches for one source folder; Node's recursive watch would have used about 600`);
    } finally { w.close(); }
    assert.equal(inotifyWatches(), before, "closing releases every watch");
  });

  it("on Linux says so when it has to stop adding watches, instead of failing quietly", { skip: process.platform !== "linux" }, async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 10; i++) files[`src/d${i}/a.ts`] = CODE;
    const ws = repo(files, false);
    const errors: Error[] = [];
    const w = watchWorkspace({ root: ws, outputDirName: ".brain", onChange: () => {}, onError: (e) => errors.push(e), maxDirs: 4 });
    try {
      assert.equal(errors.length, 1);
      assert.match(errors[0].message, /only the first 4 folders/);
    } finally { w.close(); }
  });
});
