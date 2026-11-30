#!/usr/bin/env node
// How many tokens does an agent read to answer the same question with and without app-brain?
//
//   npm run build && node scripts/benchmark.js /path/to/guava [--json]
//
// It indexes the repository with the real server (nothing is written to it unless it already has .brain/), asks it over MCP,
// and compares the size of the answers with what grep and file reads return. Tokens are estimated as characters / 4, the
// estimate the server uses in its own usage log. No model is called.
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { AdminTools, ENV_ADMIN_TOKEN } = require("../packages/brain-protocol");

const repo = process.argv[2] && path.resolve(process.argv[2]);
if (!repo) {
  console.error("usage: node scripts/benchmark.js <guava checkout> [--json]");
  process.exit(1);
}

const ROOT = "guava/src/com/google/common";
// [file, method]: widely used parts of Guava's public API, chosen before any numbers were seen.
const TARGETS = [
  ["base/Preconditions", "checkNotNull"],
  ["base/Strings", "padStart"],
  ["base/Joiner", "skipNulls"],
  ["base/Splitter", "omitEmptyStrings"],
  ["collect/ImmutableList", "copyOf"],
  ["cache/CacheBuilder", "maximumSize"],
  ["eventbus/EventBus", "register"],
  ["hash/Hashing", "sha256"],
  ["io/Files", "asByteSource"],
  ["util/concurrent/RateLimiter", "tryAcquire"],
];
const WINDOW = 60; // lines a careful agent reads around a grep hit: the Javadoc above and the body below

const tokens = (text) => Math.ceil(text.length / 4);
// grep exits 1 when nothing matches, which is an answer, not a failure.
const grep = (args) => {
  try {
    return execFileSync("grep", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    if (e.status === 1) return "";
    throw e;
  }
};
/** What an agent's file-reading tool returns: the lines, numbered. */
const numbered = (lines, from = 1) => lines.map((l, i) => `${i + from}\t${l}`).join("\n");

async function main() {
  const token = "benchmark";
  const client = new Client({ name: "benchmark", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(__dirname, "../packages/brain-mcp/out/cli.js"), "--workspace", repo, "--no-proxy"],
    env: { ...process.env, [ENV_ADMIN_TOKEN]: token },
    stderr: "ignore",
  }));
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
    if (res.isError) throw new Error(`${name}: ${res.content[0].text}`);
    return res.content[0].text;
  };

  try {
    await call(AdminTools.hello, { adminToken: token });
    const index = JSON.parse(await call(AdminTools.reindex, {}));

    const find = [];
    const dependents = [];
    for (const [file, method] of TARGETS) {
      const rel = `${ROOT}/${file}.java`;
      const cls = path.basename(file);
      const symbol = `${cls}.${method}`;

      // Question 1: where is this method, what is its signature, and what does its documentation say?
      const search = await call("search_code", { query: symbol, limit: 5 });
      const detail = await call("get_symbol", { name: symbol, path: rel });
      if (!JSON.parse(detail).found) throw new Error(`${symbol} not found in ${rel}`);

      const lines = readFileSync(path.join(repo, rel), "utf8").split("\n");
      const located = execFileSync("find", [".", "-name", `${cls}.java`], { cwd: repo, encoding: "utf8" });
      const hits = grep(["-n", `${method}(`, rel]);
      const decl = lines.findIndex((l) => new RegExp(`^\\s*(public|protected)\\b.*\\b${method}\\(`).test(l));
      if (decl < 0) throw new Error(`no declaration of ${symbol} in ${rel}`);
      const from = Math.max(0, decl - WINDOW / 2);

      find.push({
        symbol,
        brain: tokens(search) + tokens(detail),
        careful: tokens(located) + tokens(hits) + tokens(numbered(lines.slice(from, from + WINDOW), from + 1)),
        wholeFile: tokens(located) + tokens(numbered(lines)),
      });

      // Question 2: which files use this class directly? Guava keeps a second copy of itself in android/, which a sensible grep leaves out.
      const impact = await call("impact_of_change", { path: rel, depth: 1, limit: 200 });
      const used = grep(["-rlw", "--include=*.java", "--exclude-dir=android", cls, "."]);
      const parsed = JSON.parse(impact);
      dependents.push({
        cls,
        brain: tokens(impact),
        grep: tokens(used),
        brainFiles: parsed.total,
        brainListed: Math.min(parsed.total, 200),
        grepFiles: used.split("\n").filter(Boolean).length,
      });
    }

    const { tools } = await client.listTools();
    const toolDefinitions = tokens(JSON.stringify(tools.filter((t) => !t.name.startsWith("brain_admin_"))));
    return { index, find, dependents, toolDefinitions };
  } finally {
    await client.close();
  }
}

function report({ index, find, dependents, toolDefinitions }) {
  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
  const n = (v) => v.toLocaleString("en-US");
  const saved = (brain, other) => `${Math.round((1 - brain / other) * 100)}%`;
  const out = [];
  out.push(`Indexed ${n(index.files)} files, ${n(index.symbols)} symbols, ${n(index.edges)} edges.`, "");
  out.push("| Method | With app-brain | grep + 60 lines | grep + whole file |", "|---|--:|--:|--:|");
  for (const r of find) out.push(`| \`${r.symbol}\` | ${n(r.brain)} | ${n(r.careful)} | ${n(r.wholeFile)} |`);
  const [b, c, w] = ["brain", "careful", "wholeFile"].map((k) => sum(find, k));
  out.push(`| **Total** | **${n(b)}** | **${n(c)}** | **${n(w)}** |`);
  out.push(`| Saved by app-brain | | ${saved(b, c)} | ${saved(b, w)} |`, "");
  out.push("| Class | With app-brain | `grep -rlw` | Files: app-brain / grep |", "|---|--:|--:|--:|");
  for (const r of dependents) {
    const files = r.brainFiles > r.brainListed ? `${n(r.brainListed)} of ${n(r.brainFiles)}` : n(r.brainFiles);
    out.push(`| \`${r.cls}\` | ${n(r.brain)} | ${n(r.grep)} | ${files} / ${n(r.grepFiles)} |`);
  }
  out.push(`| **Total** | **${n(sum(dependents, "brain"))}** | **${n(sum(dependents, "grep"))}** | |`);
  const whole = dependents.filter((r) => r.brainFiles === r.brainListed);
  out.push("", `Where app-brain listed every file (${whole.length} classes): ${n(sum(whole, "brain"))} vs ${n(sum(whole, "grep"))} tokens, saved ${saved(sum(whole, "brain"), sum(whole, "grep"))}.`);
  out.push(`Tool definitions an agent loads: about ${n(toolDefinitions)} tokens.`);
  return out.join("\n");
}

main().then(
  (result) => console.log(process.argv.includes("--json") ? JSON.stringify(result, null, 2) : report(result)),
  (e) => {
    console.error(e.message);
    process.exit(1);
  },
);
