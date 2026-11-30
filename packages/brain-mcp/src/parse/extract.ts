import { createHash } from "node:crypto";
import type { SymbolKind } from "@app-brain/brain-protocol";
import { ExtractResult, ExtractedImport, ExtractedSymbol } from "./types";
import { Node, ParsedLanguage, familyOf, parse } from "./parser";

const MAX_SIGNATURE = 300;
const MAX_DOC = 2000;

const hash = (s: string) => createHash("sha1").update(s.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
const nodes = (list: (Node | null)[]): Node[] => list.filter((n): n is Node => n !== null);
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Source text from the start of `node` up to (not including) its body. */
function signatureOf(node: Node, source: string): string {
  const body = node.childForFieldName("body");
  const end = body ? body.startIndex : node.endIndex;
  let text = squash(source.slice(node.startIndex, end));
  text = text.replace(/[:{]\s*$/, "").trim(); // trailing `:` (Python) or `{`
  return clip(text, MAX_SIGNATURE);
}

function make(
  node: Node, source: string, name: string, prefix: string, kind: SymbolKind, exported: boolean,
  docstring: string | null, sigNode: Node = node,
): ExtractedSymbol {
  return {
    name,
    qualifiedName: prefix ? `${prefix}.${name}` : name,
    kind,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    signature: signatureOf(sigNode, source),
    docstring,
    bodyHash: hash(node.text),
    exported,
  };
}

// ---------------------------------------------------------------------------
// TypeScript / JavaScript
// ---------------------------------------------------------------------------

function cleanComment(text: string): string {
  if (text.startsWith("/*")) {
    return text
      .replace(/^\/\*+\s?/, "")
      .replace(/\s*\*+\/$/, "")
      .split("\n")
      .map((l) => l.replace(/^\s*\* ?/, ""))
      .join("\n")
      .trim();
  }
  return text.replace(/^\/\/\/?\s?/, "").trim();
}

/** Comments directly above `node` (no blank line between), as one docstring. */
function leadingComment(node: Node): string | null {
  const parts: string[] = [];
  let cursor = node;
  let prev = node.previousSibling;
  while (prev && prev.type === "comment" && cursor.startPosition.row - prev.endPosition.row <= 1) {
    parts.unshift(cleanComment(prev.text));
    cursor = prev;
    prev = prev.previousSibling;
  }
  const doc = parts.join("\n").trim();
  return doc ? clip(doc, MAX_DOC) : null;
}

const FUNCTION_VALUE = new Set(["arrow_function", "function_expression", "function", "generator_function"]);

function tsMembers(cls: Node, source: string, className: string, out: ExtractedSymbol[], exported: boolean) {
  const body = cls.childForFieldName("body");
  if (!body) return;
  for (const m of nodes(body.namedChildren)) {
    const nameNode = m.childForFieldName("name");
    if (!nameNode) continue;
    const name = nameNode.text;
    if (m.type === "method_definition" || m.type === "abstract_method_signature") {
      out.push(make(m, source, name, className, "method", exported, leadingComment(m)));
    } else if (m.type === "public_field_definition" || m.type === "field_definition") {
      const value = m.childForFieldName("value");
      if (value && FUNCTION_VALUE.has(value.type)) out.push(make(m, source, name, className, "method", exported, leadingComment(m), value));
    }
  }
}

function tsDeclaration(node: Node, source: string, exported: boolean, doc: string | null, out: ExtractedSymbol[]) {
  const name = node.childForFieldName("name")?.text;
  switch (node.type) {
    case "function_declaration":
    case "generator_function_declaration":
    case "function_signature":
      if (name) out.push(make(node, source, name, "", "function", exported, doc));
      break;
    case "class_declaration":
    case "abstract_class_declaration":
      if (name) {
        out.push(make(node, source, name, "", "class", exported, doc));
        tsMembers(node, source, name, out, exported);
      }
      break;
    case "interface_declaration":
      if (name) out.push(make(node, source, name, "", "interface", exported, doc));
      break;
    case "type_alias_declaration":
      if (name) out.push(make(node, source, name, "", "type", exported, doc, node));
      break;
    case "enum_declaration":
      if (name) out.push(make(node, source, name, "", "enum", exported, doc));
      break;
    case "lexical_declaration":
    case "variable_declaration":
      for (const d of nodes(node.namedChildren)) {
        if (d.type !== "variable_declarator") continue;
        const n = d.childForFieldName("name");
        const value = d.childForFieldName("value");
        if (!n || n.type !== "identifier") continue;
        if (value && FUNCTION_VALUE.has(value.type)) {
          out.push(make(node, source, n.text, "", "function", exported, doc, value));
        } else if (exported) {
          out.push(make(node, source, n.text, "", "variable", true, doc, d));
        }
      }
      break;
  }
}

const unquote = (s: string) => s.replace(/^['"`]|['"`]$/g, "");

function tsImports(root: Node, source: string): ExtractedImport[] {
  const out: ExtractedImport[] = [];
  for (const n of nodes(root.namedChildren)) {
    if (n.type !== "import_statement" && n.type !== "export_statement") continue;
    // `import x from "./a"`, `import "./a"` and `export * from "./a"` have the source on the statement itself;
    // TypeScript's `import x = require("./a")` has it one level down, on an import_require_clause.
    const src = n.childForFieldName("source") ?? nodes(n.namedChildren).find((c) => c.type === "import_require_clause")?.childForFieldName("source");
    if (!src) continue; // `export const x` has no source
    out.push({ specifier: unquote(src.text), line: n.startPosition.row + 1, names: [] });
  }
  // CommonJS `require("./a")` and dynamic `import("./a")`, anywhere in the file. Only a plain string counts: a computed path says
  // nothing about which file it is. Skipped cheaply when the text has neither, which is most files.
  if (/\brequire\s*\(|\bimport\s*\(/.test(source)) {
    for (const call of nodes(root.descendantsOfType("call_expression"))) {
      const fn = call.childForFieldName("function");
      if (!fn || !(fn.type === "import" || (fn.type === "identifier" && fn.text === "require"))) continue;
      const arg = call.childForFieldName("arguments")?.namedChildren[0];
      if (arg && arg.type === "string") out.push({ specifier: unquote(arg.text), line: call.startPosition.row + 1, names: [] });
    }
  }
  return out;
}

function extractTs(root: Node, source: string): { symbols: ExtractedSymbol[]; imports: ExtractedImport[] } {
  const symbols: ExtractedSymbol[] = [];
  for (const n of nodes(root.namedChildren)) {
    if (n.type === "export_statement") {
      const decl = n.childForFieldName("declaration");
      if (decl) tsDeclaration(decl, source, true, leadingComment(n), symbols);
    } else {
      tsDeclaration(n, source, false, leadingComment(n), symbols);
    }
  }
  return { symbols, imports: tsImports(root, source) };
}

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

function pyDocstring(def: Node): string | null {
  const body = def.childForFieldName("body");
  const first = body?.namedChildren[0];
  if (first?.type !== "expression_statement") return null;
  const str = first.namedChildren[0];
  if (str?.type !== "string") return null;
  const raw = str.text.replace(/^[rRbBuUfF]*("""|'''|"|')/, "").replace(/("""|'''|"|')$/, "");
  const lines = raw.split("\n");
  const indent = Math.min(
    ...lines.slice(1).filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length),
    Infinity,
  );
  const dedented = [lines[0], ...lines.slice(1).map((l) => (Number.isFinite(indent) ? l.slice(indent) : l))].join("\n").trim();
  return dedented ? clip(dedented, MAX_DOC) : null;
}

function pyDefinition(node: Node, source: string, prefix: string, out: ExtractedSymbol[], decorated: Node | null) {
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return;
  const name = nameNode.text;
  const outer = decorated ?? node;
  const exported = !name.startsWith("_");
  if (node.type === "function_definition") {
    out.push({ ...make(outer, source, name, prefix, prefix ? "method" : "function", exported, pyDocstring(node), node) });
  } else {
    out.push({ ...make(outer, source, name, prefix, "class", exported, pyDocstring(node), node) });
    const body = node.childForFieldName("body");
    for (const m of nodes(body?.namedChildren ?? [])) pyMember(m, source, prefix ? `${prefix}.${name}` : name, out);
  }
}

function pyMember(n: Node, source: string, prefix: string, out: ExtractedSymbol[]) {
  if (n.type === "decorated_definition") {
    const def = n.childForFieldName("definition");
    if (def && (def.type === "function_definition" || def.type === "class_definition")) pyDefinition(def, source, prefix, out, n);
  } else if (n.type === "function_definition" || n.type === "class_definition") {
    pyDefinition(n, source, prefix, out, null);
  }
}

function dottedText(n: Node): string {
  return n.text.replace(/\s+/g, "");
}

function pyImports(root: Node): ExtractedImport[] {
  const out: ExtractedImport[] = [];
  const visit = (n: Node) => {
    if (n.type === "import_statement") {
      for (const c of nodes(n.namedChildren)) {
        const target = c.type === "aliased_import" ? c.childForFieldName("name") : c;
        if (target && target.type === "dotted_name") out.push({ specifier: dottedText(target), line: n.startPosition.row + 1, names: [] });
      }
    } else if (n.type === "import_from_statement") {
      const mod = n.childForFieldName("module_name");
      if (!mod) return;
      const names: string[] = [];
      for (const c of nodes(n.namedChildren)) {
        if (c.startIndex === mod.startIndex) continue;
        if (c.type === "dotted_name") names.push(dottedText(c));
        else if (c.type === "aliased_import") {
          const nm = c.childForFieldName("name");
          if (nm) names.push(dottedText(nm));
        }
      }
      out.push({ specifier: dottedText(mod), line: n.startPosition.row + 1, names });
    }
  };
  for (const n of nodes(root.namedChildren)) {
    visit(n);
    // imports inside `if TYPE_CHECKING:` / `try:` blocks at top level
    if (n.type === "if_statement" || n.type === "try_statement") {
      for (const d of nodes(n.descendantsOfType(["import_statement", "import_from_statement"]))) visit(d);
    }
  }
  return out;
}

function extractPython(root: Node, source: string): { symbols: ExtractedSymbol[]; imports: ExtractedImport[] } {
  const symbols: ExtractedSymbol[] = [];
  for (const n of nodes(root.namedChildren)) pyMember(n, source, "", symbols);
  return { symbols, imports: pyImports(root) };
}

// ---------------------------------------------------------------------------
// Java
// ---------------------------------------------------------------------------

const JAVA_TYPE_KIND: Record<string, SymbolKind> = {
  class_declaration: "class",
  record_declaration: "class",
  interface_declaration: "interface",
  annotation_type_declaration: "interface",
  enum_declaration: "enum",
};

/** The Javadoc or line comments directly above a declaration. */
function javaComment(node: Node): string | null {
  const parts: string[] = [];
  let cursor = node;
  let prev = node.previousSibling;
  while (prev && (prev.type === "block_comment" || prev.type === "line_comment") && cursor.startPosition.row - prev.endPosition.row <= 1) {
    // A comment after code on the same line belongs to that code.
    if (prev.previousSibling?.endPosition.row === prev.startPosition.row) break;
    parts.unshift(cleanComment(prev.text));
    cursor = prev;
    prev = prev.previousSibling;
  }
  const doc = parts.join("\n").trim();
  return doc ? clip(doc, MAX_DOC) : null;
}

const javaModifiers = (node: Node): string[] =>
  nodes(node.namedChildren).find((c) => c.type === "modifiers")?.children.map((c) => c?.type ?? "") ?? [];

/** `implicit` is true for members of an interface or annotation, which are public unless they say private. */
function javaDeclaration(node: Node, source: string, prefix: string, implicit: boolean, out: ExtractedSymbol[]) {
  const mods = javaModifiers(node);
  const exported = mods.includes("public") || mods.includes("protected") || (implicit && !mods.includes("private"));
  const name = node.childForFieldName("name")?.text;
  const typeKind = JAVA_TYPE_KIND[node.type];
  if (typeKind) {
    if (!name) return;
    out.push(make(node, source, name, prefix, typeKind, exported, javaComment(node)));
    const inner = prefix ? `${prefix}.${name}` : name;
    const isInterface = typeKind === "interface";
    for (const m of nodes(node.childForFieldName("body")?.namedChildren ?? [])) {
      // An enum's methods sit one level down, after its constants.
      const members = m.type === "enum_body_declarations" ? nodes(m.namedChildren) : [m];
      for (const member of members) javaDeclaration(member, source, inner, isInterface, out);
    }
  } else if (node.type === "method_declaration" || node.type === "constructor_declaration" || node.type === "compact_constructor_declaration" || node.type === "annotation_type_element_declaration") {
    if (name) out.push(make(node, source, name, prefix, "method", exported, javaComment(node)));
  } else if (node.type === "field_declaration" || node.type === "constant_declaration") {
    // Only constants: other fields are internal state.
    const constant = node.type === "constant_declaration" || (exported && mods.includes("static") && mods.includes("final"));
    if (!constant) return;
    for (const d of nodes(node.namedChildren)) {
      const field = d.type === "variable_declarator" ? d.childForFieldName("name")?.text : undefined;
      if (!field) continue;
      const value = d.childForFieldName("value");
      const symbol = make(node, source, field, prefix, "variable", exported, javaComment(node));
      if (value) symbol.signature = clip(squash(source.slice(node.startIndex, value.startIndex)).replace(/\s*=$/, ""), MAX_SIGNATURE);
      out.push(symbol);
    }
  }
}

/**
 * Import statements, plus the type names a file uses without importing them: Java needs no import within a package, so those
 * are recorded against the file's own package (and any wildcard import) for the resolver to look up.
 */
function javaImports(root: Node): ExtractedImport[] {
  const out: ExtractedImport[] = [];
  const imported = new Set<string>();
  const wildcards: { pkg: string; line: number }[] = [];
  let pkg = "";
  for (const n of nodes(root.namedChildren)) {
    if (n.type === "package_declaration") {
      pkg = nodes(n.namedChildren).find((c) => c.type === "scoped_identifier" || c.type === "identifier")?.text.replace(/\s+/g, "") ?? "";
    } else if (n.type === "import_declaration") {
      const target = nodes(n.namedChildren).find((c) => c.type === "scoped_identifier" || c.type === "identifier");
      if (!target) continue;
      const dotted = target.text.replace(/\s+/g, "");
      const line = n.startPosition.row + 1;
      const wildcard = nodes(n.namedChildren).some((c) => c.type === "asterisk");
      const isStatic = n.children.some((c) => c?.type === "static");
      if (wildcard && !isStatic) wildcards.push({ pkg: dotted, line });
      else {
        out.push({ specifier: dotted, line, names: [] });
        if (!wildcard) imported.add(dotted.slice(dotted.lastIndexOf(".") + 1));
      }
    }
  }

  const used = new Set<string>();
  const declared = new Set<string>();
  for (const n of nodes(root.descendantsOfType([
    "type_identifier", "method_invocation", "field_access", "method_reference", "marker_annotation", "annotation", "type_parameter",
    ...Object.keys(JAVA_TYPE_KIND),
  ]))) {
    if (n.type in JAVA_TYPE_KIND) {
      const name = n.childForFieldName("name")?.text;
      if (name) declared.add(name);
    } else if (n.type === "type_parameter") {
      const name = n.namedChildren.find((c) => c?.type === "type_identifier")?.text;
      if (name) declared.add(name);
    } else if (n.type === "type_identifier") {
      // In `Map.Entry` only `Map` names something that could be a file of this package.
      const parent = n.parent;
      if (parent?.type === "scoped_type_identifier" && parent.startIndex !== n.startIndex) continue;
      used.add(n.text);
    } else {
      // `Preconditions.checkNotNull(x)`, `Ints.MAX`, `Strings::isNullOrEmpty`, `@Beta`: capitalised names by convention are types.
      const target = n.type === "method_reference" ? n.namedChildren[0] : n.childForFieldName(n.type.endsWith("annotation") ? "name" : "object");
      if (target?.type === "identifier" && /^[A-Z]/.test(target.text)) used.add(target.text);
    }
  }
  const names = [...used].filter((u) => !imported.has(u) && !declared.has(u)).sort();
  if (names.length > 0) {
    for (const w of [{ pkg, line: 1 }, ...wildcards]) {
      if (w.pkg) out.push({ specifier: w.pkg, line: w.line, names });
    }
  }
  return out;
}

function extractJava(root: Node, source: string): { symbols: ExtractedSymbol[]; imports: ExtractedImport[] } {
  const symbols: ExtractedSymbol[] = [];
  for (const n of nodes(root.namedChildren)) javaDeclaration(n, source, "", false, symbols);
  return { symbols, imports: javaImports(root) };
}

// ---------------------------------------------------------------------------

export async function extract(lang: ParsedLanguage, source: string): Promise<ExtractResult> {
  const tree = await parse(lang, source);
  try {
    const root = tree.rootNode;
    const family = familyOf(lang);
    const run = family === "python" ? extractPython : family === "java" ? extractJava : extractTs;
    const { symbols, imports } = run(root, source);
    return { symbols, imports, hadErrors: root.hasError };
  } finally {
    tree.delete();
  }
}
