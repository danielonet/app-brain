import { lstatSync, readdirSync, watch, type FSWatcher } from "node:fs";
import * as path from "node:path";
import { PROJECT_MANIFEST_NAMES, inSkippedDir, isSecretFile } from "./scan";

export interface WatchOptions {
  root: string;
  /** First segment of the output dir, e.g. ".brain". Changes inside it never trigger indexing. */
  outputDirName: string;
  debounceMs?: number;
  onChange: () => void;
  onError?: (e: Error) => void;
  /** Linux only: the most folders watched one by one. Each costs the kernel an inotify watch, and the per-user limit is shared. */
  maxDirs?: number;
}

const DEFAULT_MAX_DIRS = 30_000;

/**
 * Debounced watcher. It only says "something relevant changed"; the indexer decides what, using mtime and hashes.
 *
 * macOS and Windows have a native recursive watch, so one watcher covers the tree and events in ignored folders are dropped.
 * Linux has none: Node fakes it by putting an inotify watch on every folder, `node_modules` included, which can use up the
 * per-user limit on one big repository and then stop live updates for everything else. So there the folders are walked here,
 * ignored ones are never entered, and a watch is added for each new folder as it appears.
 */
export function watchWorkspace(opts: WatchOptions): { close(): void } {
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  const outputName = opts.outputDirName;

  const projectCache = new Map<string, boolean>();
  const isProject = (dirRel: string) => {
    let known = projectCache.get(dirRel);
    if (known === undefined) {
      try { known = dirRel === "" || readdirSync(path.join(opts.root, dirRel)).some((n) => PROJECT_MANIFEST_NAMES.has(n)); } catch { known = false; }
      projectCache.set(dirRel, known);
    }
    return known;
  };
  const skipped = (segments: string[]) => segments.includes(outputName) || inSkippedDir(segments, isProject);

  const schedule = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      opts.onChange();
    }, opts.debounceMs ?? 400);
  };

  const watchers = new Map<string, FSWatcher>(); // by workspace-relative folder, Linux only
  let nativeRecursive: FSWatcher | null = null;
  let reportedLimit = false;

  if (process.platform === "linux") {
    const maxDirs = opts.maxDirs ?? DEFAULT_MAX_DIRS;
    const drop = (rel: string) => {
      for (const [k, w] of watchers) if (k === rel || k.startsWith(rel + "/")) { w.close(); watchers.delete(k); }
      projectCache.clear(); // a folder that went away may have been a project
    };
    const addTree = (rel: string) => {
      if (closed || watchers.has(rel)) return;
      if (rel && skipped(rel.split("/"))) return;
      if (watchers.size >= maxDirs) {
        if (!reportedLimit) { reportedLimit = true; opts.onError?.(new Error(`watching only the first ${maxDirs} folders; changes in the rest are picked up by a manual re-index`)); }
        return;
      }
      let w: FSWatcher;
      try {
        w = watch(path.join(opts.root, rel), (event, filename) => {
          if (!filename) return;
          const child = rel ? `${rel}/${filename.toString()}` : filename.toString();
          const segments = child.split("/");
          if (skipped(segments) || isSecretFile(child)) return;
          if (event === "rename") {
            // Created, deleted or moved. A new folder needs a watch of its own; a gone one does not need its watch any more.
            try {
              if (lstatSync(path.join(opts.root, child)).isDirectory()) addTree(child); // lstat: a symlink is not followed, so a loop cannot trap us
            } catch { drop(child); }
          }
          schedule();
        });
      } catch (e) {
        opts.onError?.(e as Error); // e.g. the inotify limit: the server still works, just without live updates for this folder
        return;
      }
      w.on("error", () => drop(rel));
      watchers.set(rel, w);
      let entries;
      try { entries = readdirSync(path.join(opts.root, rel), { withFileTypes: true }); } catch { return; }
      for (const e of entries) if (e.isDirectory()) addTree(rel ? `${rel}/${e.name}` : e.name);
    };
    addTree("");
  } else {
    try {
      nativeRecursive = watch(opts.root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = filename.toString().split(path.sep);
        if (skipped(rel) || isSecretFile(rel.join("/"))) return;
        schedule();
      });
      nativeRecursive.on("error", (e) => opts.onError?.(e));
    } catch (e) {
      opts.onError?.(e as Error);
    }
  }

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      nativeRecursive?.close();
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
  };
}
