import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { inflateSync } from "node:zlib";

const root = path.resolve(__dirname, "..", "..");
const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

describe("extension manifest", () => {
  it("draws the activity bar icon from a single-colour 24px SVG, which is all VS Code can recolour", () => {
    const icon: string = manifest.contributes.viewsContainers.activitybar[0].icon;
    assert.match(icon, /\.svg$/);
    const svg = readFileSync(path.join(root, icon), "utf8");
    assert.match(svg, /viewBox="0 0 24 24"/);
    // Fills and strokes may be "none" or one colour. VS Code recolours the whole icon, so a second colour would be lost.
    const colours = new Set([...svg.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map((m) => m[1].toLowerCase()).filter((c) => c !== "none"));
    assert.equal(colours.size, 1, `one colour, not ${[...colours].join(", ")}`);
    assert.doesNotMatch(svg, /<image|data:|<script|<style|gradient/i);
  });
  it("ships its status bar icon as a font whose character is the one the manifest names", () => {
    // The status bar can only show icon-font glyphs. A mismatch (wrong file, wrong character) is not an error anywhere: VS Code
    // quietly shows a default icon, so this reads the font's own character map.
    const icons = manifest.contributes.icons;
    const brain = icons?.["brain-logo"]?.default;
    assert.ok(brain, "contributes.icons has brain-logo");
    const font = readFileSync(path.join(root, brain.fontPath));
    assert.equal(font.subarray(0, 4).toString(), "wOFF", "a WOFF font");
    const m = /^\\([0-9A-Fa-f]{4})$/.exec(brain.fontCharacter);
    assert.ok(m, `fontCharacter ${brain.fontCharacter} is a backslash and four hex digits`);
    const code = parseInt(m[1], 16);

    // WOFF 1: a table directory at byte 44, each table deflated when that makes it smaller.
    const tables = new Map<string, Buffer>();
    for (let i = 0, n = font.readUInt16BE(12); i < n; i++) {
      const e = 44 + i * 20;
      const data = font.subarray(font.readUInt32BE(e + 4), font.readUInt32BE(e + 4) + font.readUInt32BE(e + 8));
      tables.set(font.subarray(e, e + 4).toString(), font.readUInt32BE(e + 8) < font.readUInt32BE(e + 12) ? inflateSync(data) : data);
    }
    const cmap = tables.get("cmap")!;
    assert.ok(cmap, "the font has a character map");
    let glyph = 0;
    for (let i = 0, n = cmap.readUInt16BE(2); i < n; i++) {
      const sub = cmap.readUInt32BE(4 + i * 8 + 4);
      if (cmap.readUInt16BE(sub) !== 4) continue; // format 4 covers the basic plane, which is where the private-use characters are
      const segs = cmap.readUInt16BE(sub + 6) / 2;
      for (let s = 0; s < segs; s++) {
        const end = cmap.readUInt16BE(sub + 14 + s * 2), start = cmap.readUInt16BE(sub + 16 + segs * 2 + s * 2);
        const delta = cmap.readUInt16BE(sub + 16 + segs * 4 + s * 2), range = cmap.readUInt16BE(sub + 16 + segs * 6 + s * 2);
        if (code >= start && code <= end && range === 0) glyph = (code + delta) & 0xffff;
      }
    }
    assert.ok(glyph > 0, `the font has a glyph for U+${m[1].toUpperCase()}`);
  });

  it("uses its own icon only where it has contributed it", () => {
    // Anything named brain-* in a $(…) is ours, not a built-in codicon (there is none), so it must be in contributes.icons.
    const source = readFileSync(path.join(root, "src", "format.ts"), "utf8");
    const ours = new Set([...source.matchAll(/\$\((brain[a-z0-9-]*)\)/g)].map((x) => x[1]));
    assert.ok(ours.has("brain-logo"), "the status bar uses the brain");
    for (const id of ours) assert.ok(manifest.contributes.icons?.[id], `$(${id}) is not contributed`);
  });

  it("has a square PNG icon of at least 128px, with a transparent corner", () => {
    const file = path.join(root, manifest.icon);
    const png = readFileSync(file);
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    assert.equal(width, height, "icon must be square");
    assert.ok(width >= 128, `icon is ${width}px; the Marketplace needs at least 128`);
    assert.equal(png[25], 6, "RGBA colour type, so the rounded corners are transparent");
  });

  it("keeps the settings that choose where code goes, or what runs, out of a repository's reach", () => {
    // A repository can ship .vscode/settings.json. Workspace settings are applied silently when the folder is trusted, so anything that
    // points the server at another URL or another program must be machine scoped (user settings only), or opening a cloned repository
    // could send symbol names to a stranger's server or run a stranger's program.
    const props = manifest.contributes.configuration.properties;
    for (const key of ["brain.server.path", "brain.server.nodePath", "brain.search.embeddings.baseUrl", "brain.search.embeddings.model", "brain.llm.baseUrl"]) {
      assert.equal(props[key]?.scope, "machine", `${key} must have scope "machine"`);
    }
  });

  it("lets the review queue select many drafts, and offers bulk approval from its title bar and the palette", () => {
    const source = readFileSync(path.join(root, "src", "extension.ts"), "utf8");
    assert.match(source, /createTreeView\("brain\.review", \{[^}]*canSelectMany: true/);
    const title: { command: string }[] = manifest.contributes.menus["view/title"];
    assert.ok(title.some((m) => m.command === "brain.review.approveMany"));
    assert.ok(!manifest.contributes.menus.commandPalette.some((m: { command: string }) => m.command === "brain.review.approveMany"), "reachable from the palette");
    // right-clicking a selection (not only the inline icons) offers approve and reject
    const context: { command: string; group: string }[] = manifest.contributes.menus["view/item/context"];
    for (const c of ["brain.review.approve", "brain.review.reject"]) assert.ok(context.some((m) => m.command === c && !m.group.startsWith("inline")), c + " in the right-click menu");
  });

  it("registers exactly the commands it contributes", () => {
    const source = readFileSync(path.join(root, "src", "extension.ts"), "utf8");
    const registered = new Set([...source.matchAll(/registerCommand\("([^"]+)"/g)].map((m) => m[1]));
    const contributed = new Set<string>(manifest.contributes.commands.map((c: { command: string }) => c.command));
    assert.deepEqual([...contributed].filter((c) => !registered.has(c)).sort(), [], "contributed but never registered");
    // `brain.initialise` etc. are registered and contributed; internal-only ids would show up here
    assert.deepEqual([...registered].filter((c) => !contributed.has(c)).sort(), [], "registered but not contributed (invisible to users)");
  });

  it("every view in a menu is declared, and every referenced command exists", () => {
    const views = new Set(Object.values(manifest.contributes.views).flat().map((v: any) => v.id));
    const commands = new Set<string>(manifest.contributes.commands.map((c: { command: string }) => c.command));
    for (const items of Object.values(manifest.contributes.menus) as any[][]) {
      for (const m of items) {
        assert.ok(commands.has(m.command), `menu references unknown command ${m.command}`);
        for (const v of String(m.when ?? "").matchAll(/view == ([\w.]+)/g)) assert.ok(views.has(v[1]), `menu references unknown view ${v[1]}`);
      }
    }
  });
});

describe("webviews respect the Content Security Policy", () => {
  it("never create inline style attributes (the CSP blocks them, so bars and layouts would silently break)", () => {
    const media = path.join(root, "media");
    for (const f of readdirSync(media).filter((n) => n.endsWith(".js"))) {
      const src = readFileSync(path.join(media, f), "utf8");
      assert.ok(!/setAttribute\(\s*["']style["']/.test(src), `${f} sets a style attribute`);
      assert.ok(!/\bstyle:\s*[`"']/.test(src), `${f} passes a style string to a helper (use an object, applied through the CSSOM)`);
      assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(src), `${f} writes markup`);
    }
    for (const f of readdirSync(path.join(root, "src")).filter((n) => /Html\.ts$/.test(n))) {
      const src = readFileSync(path.join(root, "src", f), "utf8");
      assert.ok(!/\sstyle\s*=/.test(src), `${f} has an inline style attribute in its markup`);
      assert.ok(!/<script(?![^>]*nonce)/.test(src.replace(/\$\{[^}]*\}/g, "")), `${f} has a script without a nonce`);
    }
  });
});
