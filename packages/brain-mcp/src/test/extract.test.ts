import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { extract } from "../parse/extract";
import { queryTokens, splitWords } from "../store";

const byName = (r: Awaited<ReturnType<typeof extract>>, q: string) => {
  const s = r.symbols.find((x) => x.qualifiedName === q);
  assert.ok(s, `symbol ${q} not found in ${r.symbols.map((x) => x.qualifiedName).join(", ")}`);
  return s;
};

describe("TypeScript extraction", () => {
  const src = `
import { pool } from "./db/pool";
import type { User } from "../types.js";
export * from "./reexported";
import React from "react";

/**
 * Loads a user.
 * Returns null when missing.
 */
export async function getUserById(id: string, opts?: Options): Promise<User | null> {
  return null;
}

// Store of sessions.
// Backed by memory.
export class SessionStore<T> extends Base {
  private items = new Map<string, T>();
  /** Fetch one. */
  get(id: string): T | undefined { return this.items.get(id); }
  handler = async (x: number) => x + 1;
  static create(): SessionStore<any> { return new SessionStore(); }
}

export interface Options { verbose: boolean }
export type Id = string | number;
export enum Color { Red, Green }
export const MAX = 5;
const helper = (a: number) => a * 2;
const internalValue = 3;
function plain() {}
`;
  it("finds symbols with kind, lines, signature and export flag", async () => {
    const r = await extract("typescript", src);
    const f = byName(r, "getUserById");
    assert.equal(f.kind, "function");
    assert.equal(f.exported, true);
    assert.equal(f.signature, "async function getUserById(id: string, opts?: Options): Promise<User | null>");
    assert.ok(f.startLine < f.endLine);
    assert.equal(byName(r, "SessionStore").kind, "class");
    assert.equal(byName(r, "SessionStore.get").kind, "method");
    assert.equal(byName(r, "SessionStore.create").kind, "method");
    assert.equal(byName(r, "SessionStore.handler").kind, "method"); // arrow-function field
    assert.equal(byName(r, "Options").kind, "interface");
    assert.equal(byName(r, "Id").kind, "type");
    assert.equal(byName(r, "Color").kind, "enum");
    assert.equal(byName(r, "MAX").kind, "variable");
    assert.equal(byName(r, "helper").kind, "function");
    assert.equal(byName(r, "helper").exported, false);
    assert.equal(byName(r, "plain").exported, false);
  });
  it("skips non-exported plain constants", async () => {
    const r = await extract("typescript", src);
    assert.ok(!r.symbols.some((s) => s.name === "internalValue"));
  });
  it("keeps JSDoc and line comments as docstrings", async () => {
    const r = await extract("typescript", src);
    assert.equal(byName(r, "getUserById").docstring, "Loads a user.\nReturns null when missing.");
    assert.equal(byName(r, "SessionStore").docstring, "Store of sessions.\nBacked by memory.");
    assert.equal(byName(r, "SessionStore.get").docstring, "Fetch one.");
    assert.equal(byName(r, "plain").docstring, null);
  });
  it("collects import and re-export specifiers, not other statements", async () => {
    const r = await extract("typescript", src);
    assert.deepEqual(r.imports.map((i) => i.specifier), ["./db/pool", "../types.js", "./reexported", "react"]);
  });
  it("hashes the body: same code same hash, changed code different hash", async () => {
    const a = await extract("typescript", "export function f() { return 1; }");
    const b = await extract("typescript", "export   function f()  {\n  return 1;\n}");
    const c = await extract("typescript", "export function f() { return 2; }");
    assert.equal(a.symbols[0].bodyHash, b.symbols[0].bodyHash);
    assert.notEqual(a.symbols[0].bodyHash, c.symbols[0].bodyHash);
  });
  it("is tolerant of half-written code", async () => {
    const r = await extract("typescript", "export function ok() { return 1; }\nexport function broken(a, {\n");
    assert.equal(r.hadErrors, true);
    assert.ok(r.symbols.some((s) => s.name === "ok"));
  });
  it("parses TSX and JavaScript", async () => {
    const t = await extract("tsx", "export function App(): JSX.Element { return <div/>; }");
    assert.equal(t.symbols[0].name, "App");
    const j = await extract("javascript", "export function a() {}\nclass B { m() {} }");
    assert.deepEqual(j.symbols.map((s) => s.qualifiedName), ["a", "B", "B.m"]);
  });
});

describe("Python extraction", () => {
  const src = `
import os
import a.b.c as abc
from . import sibling
from .models import User, Group as G
from ..pkg.util import helper
from pkg import mod

class Repo(Base):
    """Stores users.

    Longer description.
    """
    def get(self, id: int) -> "User":
        '''Fetch a user.'''
        return None

    @staticmethod
    def make() -> "Repo":
        return Repo()

    async def load(self):
        pass

    def _private(self): pass

def top_level(a, b=2):
    """Does a thing."""

@decorator(arg)
def decorated(): pass

async def fetch_all(): pass
`;
  it("finds classes, methods, functions, decorators, async", async () => {
    const r = await extract("python", src);
    assert.equal(byName(r, "Repo").kind, "class");
    assert.equal(byName(r, "Repo.get").kind, "method");
    assert.equal(byName(r, "Repo.make").kind, "method");
    assert.equal(byName(r, "Repo.load").signature, "async def load(self)");
    assert.equal(byName(r, "top_level").signature, "def top_level(a, b=2)");
    assert.equal(byName(r, "decorated").kind, "function");
    assert.equal(byName(r, "fetch_all").kind, "function");
    assert.equal(byName(r, "Repo._private").exported, false);
    assert.equal(byName(r, "Repo").exported, true);
  });
  it("reads and dedents docstrings", async () => {
    const r = await extract("python", src);
    assert.equal(byName(r, "Repo").docstring, "Stores users.\n\nLonger description.");
    assert.equal(byName(r, "Repo.get").docstring, "Fetch a user.");
    assert.equal(byName(r, "top_level").docstring, "Does a thing.");
    assert.equal(byName(r, "Repo.load").docstring, null);
  });
  it("collects imports with names", async () => {
    const r = await extract("python", src);
    assert.deepEqual(
      r.imports.map((i) => [i.specifier, i.names]),
      [["os", []], ["a.b.c", []], [".", ["sibling"]], [".models", ["User", "Group"]], ["..pkg.util", ["helper"]], ["pkg", ["mod"]]],
    );
  });
});

describe("search tokenisation", () => {
  it("splits identifiers", () => {
    assert.equal(splitWords("getUserByID"), "get user by id");
    assert.equal(splitWords("SessionStore.get_item"), "session store get item");
    assert.equal(splitWords("HTTPServer"), "http server");
  });
  it("drops stopwords and dedupes", () => {
    assert.deepEqual(queryTokens("how does the user session get the user"), ["user", "session", "get"]);
  });
});

describe("every way a file can name another", () => {
  const specifiers = (r: Awaited<ReturnType<typeof extract>>) => r.imports.map((i) => i.specifier).sort();

  it("TypeScript: import-equals, CommonJS require and dynamic import, wherever they are, but not what cannot be resolved by reading", async () => {
    const src = [
      `import e = require("./e");`,
      `import "./side";`,
      `export * from "./re";`,
      `const a = require("./a");`,
      `const m = await import("./m");`,
      `function f() { return require("./inner"); }`,
      `require.resolve("./not-an-import");`,
      "const t = require(`./template`);",
      `const c = require(name);`,
      `const d = import(\`./\${x}\`);`,
    ].join("\n");
    const r = await extract("typescript", src);
    assert.deepEqual(specifiers(r), ["./a", "./e", "./inner", "./m", "./re", "./side"]);
    assert.equal(r.imports.find((i) => i.specifier === "./a")!.line, 4, "the line of the call, not of the file");
  });

  it("JavaScript: a CommonJS module has imports, which is what its dependency links come from", async () => {
    const src = `"use strict";\nconst { a } = require("./lib/a");\nmodule.exports = { b: require("../b") };\nasync function later() { return (await import("./later.js")).default; }\n`;
    assert.deepEqual(specifiers(await extract("javascript", src)), ["../b", "./later.js", "./lib/a"]);
  });

  it("a file with neither form is read as before", async () => {
    const r = await extract("typescript", `import x from "./x";\nexport const required = 1; // require is only a word here\n`);
    assert.deepEqual(specifiers(r), ["./x"]);
  });
});

describe("Java extraction", () => {
  const src = `
package com.example.app;

import com.example.util.Strings;
import static com.example.util.Checks.checkNotNull;
import com.example.model.*;
import java.util.Map;

/**
 * Stores sessions.
 */
public class SessionStore<T> extends Base implements Closeable {
  public static final int MAX = 5;
  private int count; // not a constant

  public SessionStore() {}

  /** Fetch one. */
  public T get(String id) { return Cache.lookup(id, Map.Entry.class); }
  void internal() {}

  interface Listener { void changed(); }
  public enum Mode { ON, OFF; public boolean isOn() { return this == ON; } }
}
`;
  it("finds types, members and constants", async () => {
    const r = await extract("java", src);
    assert.equal(r.hadErrors, false);
    const cls = byName(r, "SessionStore");
    assert.equal(cls.kind, "class");
    assert.equal(cls.docstring, "Stores sessions.");
    assert.equal(cls.signature, "public class SessionStore<T> extends Base implements Closeable");
    assert.equal(byName(r, "SessionStore.get").docstring, "Fetch one.");
    assert.equal(byName(r, "SessionStore.get").signature, "public T get(String id)");
    assert.equal(byName(r, "SessionStore.SessionStore").kind, "method");
    assert.equal(byName(r, "SessionStore.MAX").signature, "public static final int MAX");
    assert.equal(byName(r, "SessionStore.internal").exported, false);
    assert.equal(byName(r, "SessionStore.Listener.changed").exported, true);
    assert.equal(byName(r, "SessionStore.Mode.isOn").kind, "method");
    assert.ok(!r.symbols.some((s) => s.name === "count"));
  });
  it("records imports and the types used from the same package", async () => {
    const r = await extract("java", src);
    assert.deepEqual(r.imports.filter((i) => i.names.length === 0).map((i) => i.specifier), [
      "com.example.util.Strings", "com.example.util.Checks.checkNotNull", "java.util.Map",
    ]);
    const own = r.imports.find((i) => i.specifier === "com.example.app")!;
    assert.deepEqual(own.names, ["Base", "Closeable", "Cache", "String", "T"].filter((n) => n !== "T").sort());
    assert.deepEqual(r.imports.find((i) => i.specifier === "com.example.model")!.names, own.names);
  });
});
