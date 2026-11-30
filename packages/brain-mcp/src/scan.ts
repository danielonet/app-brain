import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".go": "go", ".rs": "rust", ".java": "java", ".kt": "kotlin",
  ".cs": "csharp", ".rb": "ruby", ".php": "php", ".c": "c", ".h": "c",
  ".cpp": "cpp", ".cc": "cpp", ".hpp": "cpp", ".swift": "swift", ".scala": "scala",
};

/** Directories never indexed, at any depth, whatever the config says. */
export const ALWAYS_SKIP_DIRS = new Set([".git", "node_modules", ".brain", "__pycache__", ".venv", "venv"]);

/**
 * Names that are build output in most projects, and ordinary source folders in others (`src/build/`, `src/commands/out/`).
 * They are only skipped where they can be a project's own output: at the workspace root, or beside a project manifest.
 */
export const BUILD_OUTPUT_DIRS = new Set(["dist", "out", "build", "target"]);
export const PROJECT_MANIFEST_NAMES: ReadonlySet<string> = new Set([
  "package.json", "tsconfig.json", "pyproject.toml", "setup.py", "setup.cfg", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts",
  "go.mod", "composer.json", "Gemfile", "CMakeLists.txt",
]);

/** The folders ("" is the workspace root) that hold a project manifest, found from a file listing. */
export function projectDirsOf(files: Iterable<string>): Set<string> {
  const dirs = new Set([""]);
  for (const f of files) {
    const i = f.lastIndexOf("/");
    if (PROJECT_MANIFEST_NAMES.has(f.slice(i + 1))) dirs.add(i < 0 ? "" : f.slice(0, i));
  }
  return dirs;
}

/** Whether any folder on this path (a list of its segments) is one that is never indexed. `isProject` says whether a folder holds a manifest. */
export function inSkippedDir(segments: readonly string[], isProject: (dirRel: string) => boolean): boolean {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (ALWAYS_SKIP_DIRS.has(seg)) return true;
    if (BUILD_OUTPUT_DIRS.has(seg) && isProject(segments.slice(0, i).join("/"))) return true;
  }
  return false;
}

/**
 * Files that may contain secrets. Never indexed, never sent to an LLM, whatever
 * the include globs say (PLAN-VSCODE-EXTENSION.md §8).
 */
const SECRET_FILE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|keystore|jks|crt|cer)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.pypirc|credentials(\.json)?)$/i;

export function isSecretFile(relPath: string): boolean {
  return SECRET_FILE.test(relPath);
}

export function languageOf(relPath: string): string | null {
  return LANGUAGE_BY_EXT[path.extname(relPath).toLowerCase()] ?? null;
}

/** Minimal glob: `**` any depth, `*` within a segment, `?` one char. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export interface ScanOptions {
  workspace: string;
  include: string[];
  exclude: string[];
  languages: string[];
}

export interface ScannedFile {
  path: string; // posix, relative to workspace
  language: string;
  size: number;
  mtimeMs: number;
}

async function listWithGit(workspace: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", workspace, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      // windowsHide: the server runs without a console, so on Windows git would open (and flash) a window of its own.
      { maxBuffer: 256 * 1024 * 1024, windowsHide: true },
    );
    return stdout.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

async function walk(dir: string, root: string, out: string[]): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const isProject = dir === root || entries.some((e) => e.isFile() && PROJECT_MANIFEST_NAMES.has(e.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (ALWAYS_SKIP_DIRS.has(entry.name) || (isProject && BUILD_OUTPUT_DIRS.has(entry.name))) continue;
      await walk(path.join(dir, entry.name), root, out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join("/"));
    }
  }
}

export async function scanWorkspace(opts: ScanOptions): Promise<ScannedFile[]> {
  const candidates = (await listWithGit(opts.workspace)) ?? (await (async () => {
    const out: string[] = [];
    await walk(opts.workspace, opts.workspace, out);
    return out;
  })());

  const projects = projectDirsOf(candidates);
  const isProject = (d: string) => projects.has(d);
  const include = opts.include.map(globToRegExp);
  const exclude = opts.exclude.map(globToRegExp);
  const wanted = new Set(opts.languages);
  const files: ScannedFile[] = [];

  for (const rel of candidates) {
    if (inSkippedDir(rel.split("/"), isProject)) continue;
    if (isSecretFile(rel)) continue;
    if (exclude.some((r) => r.test(rel))) continue;
    if (include.length > 0 && !include.some((r) => r.test(rel))) continue;
    const language = languageOf(rel);
    if (!language) continue;
    if (wanted.size > 0 && !wanted.has(language)) continue;
    let st;
    try {
      st = await fs.stat(path.join(opts.workspace, rel));
      if (!st.isFile()) continue; // a submodule or directory
    } catch {
      continue; // listed by git but missing on disk
    }
    files.push({ path: rel, language, size: st.size, mtimeMs: st.mtimeMs });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
