import ts from "typescript";
import { parseSource } from "./parse-cache.js";
import { resolveImportMapSpecifier } from "./deno-forms.js";
import { parseDenoConfig } from "./scanner.js";
import type { ExcludedFile, ProjectFile } from "./types.js";

export function normPath(p: string): string {
  return p.split("\\").join("/");
}

/** Joins and normalises a posix path ("a/b" + "../c" gives "a/c"). Returns null when it leaves the project. */
function joinPosix(dir: string, rel: string): string | null {
  const parts = (dir === "" ? [] : dir.split("/")).concat(rel.split("/"));
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

export function resolveLocalImport(
  from: string,
  spec: string,
  importMap: Record<string, string>,
  paths: Set<string>
): string | null {
  const mapped = resolveImportMapSpecifier(spec, importMap);
  let rel: string | null;
  if (mapped.startsWith("./") || mapped.startsWith("../")) {
    const viaMap = mapped !== spec;
    const dir = viaMap ? "" : from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "";
    rel = joinPosix(dir, mapped);
  } else if (mapped.startsWith("/")) {
    rel = joinPosix("", mapped);
  } else {
    return null;
  }
  if (rel === null) return null;
  for (const cand of [
    rel,
    rel.replace(/\.js$/, ".ts"),
    rel.replace(/\.js$/, ".tsx"),
    `${rel}.ts`,
    `${rel}/mod.ts`,
    `${rel}/index.ts`,
  ]) {
    if (paths.has(cand)) return cand;
  }
  return null;
}

const EDITOR_DIR = /(^|\/)(\.vscode|\.idea|\.github|\.devcontainer|\.gitlab)\//;
const TEST_NAME = /(^|\/)[^/]*(_test|\.test|_bench|\.bench)\.(ts|tsx|mts|js|jsx|mjs)$/;
const TOOLING_DIR = /(^|\/)(tests?|__tests__|bench|benchmarks|tools|scripts)\//;
const TOOLING_NAME = /(^|\/)scripts\.config\.(ts|js|mjs)$/;
const CODE_FILE = /\.(ts|tsx|mts|js|jsx|mjs)$/i;

/**
 * Splits a project into what becomes the Worker and what does not: Deno tests, benchmarks, tooling
 * scripts and editor or CI settings. A tests or tools module that kept code imports stays, so no
 * import is ever broken.
 */
export function partitionProject(files: readonly ProjectFile[]): { kept: ProjectFile[]; excluded: ExcludedFile[] } {
  const excluded: ExcludedFile[] = [];
  const candidates = new Map<string, string>();
  const keptNow: ProjectFile[] = [];
  for (const f of files) {
    const p = normPath(f.path);
    if (EDITOR_DIR.test(p)) {
      excluded.push({ path: f.path, reason: "editor or CI settings" });
      continue;
    }
    if (CODE_FILE.test(p)) {
      if (TEST_NAME.test(p) || /\bDeno\.(test|bench)\s*\(/.test(f.content)) {
        candidates.set(p, "Deno test or benchmark");
        continue;
      }
      if (TOOLING_DIR.test(p) || TOOLING_NAME.test(p)) {
        candidates.set(p, "tooling script or test helper");
        continue;
      }
    }
    keptNow.push(f);
  }

  if (candidates.size > 0) {
    const codeFiles = files.filter((f) => CODE_FILE.test(f.path) && !EDITOR_DIR.test(normPath(f.path)));
    const importMap = parseDenoConfig(files).imports ?? {};
    const paths = new Set(codeFiles.map((f) => normPath(f.path)));
    const edges = new Map<string, Set<string>>();
    for (const f of codeFiles) {
      const from = normPath(f.path);
      const deps = new Set<string>();
      const sf = parseSource(f.path, f.content);
      for (const st of sf.statements) {
        if (
          (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) &&
          st.moduleSpecifier &&
          ts.isStringLiteral(st.moduleSpecifier)
        ) {
          const target = resolveLocalImport(from, st.moduleSpecifier.text, importMap, paths);
          if (target && target !== from) deps.add(target);
        }
      }
      edges.set(from, deps);
    }
    const rescued = new Set<string>();
    const queue = keptNow.filter((f) => CODE_FILE.test(f.path)).map((f) => normPath(f.path));
    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const dep of edges.get(cur) ?? []) {
        if (candidates.has(dep) && !rescued.has(dep)) {
          rescued.add(dep);
          queue.push(dep);
        }
      }
    }
    const byNorm = new Map(files.map((f) => [normPath(f.path), f] as const));
    for (const [p, reason] of candidates) {
      if (rescued.has(p)) keptNow.push(byNorm.get(p)!);
      else excluded.push({ path: byNorm.get(p)!.path, reason });
    }
  }
  const order = new Map(files.map((f, i) => [f.path, i] as const));
  keptNow.sort((a, b) => order.get(a.path)! - order.get(b.path)!);
  return { kept: keptNow, excluded };
}

