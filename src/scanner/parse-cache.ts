import ts from "typescript";

/**
 * Parse each (path, content) once per run. The scanner, the analysis dry run and the codemod passes all
 * read the same file text; a SourceFile is read-only for every pass (transforms build new nodes), so the
 * parsed tree is shared instead of rebuilt. One entry per path, replaced when the text changes.
 */
interface Entry {
  content: string;
  kind: ts.ScriptKind | undefined;
  sf: ts.SourceFile;
}

let active: Map<string, Entry> | null = null;

/** Runs fn with a shared parse cache. Nested calls reuse the outer cache; the cache is dropped at the end. */
export function withParseCache<T>(fn: () => T): T {
  if (active) return fn();
  active = new Map();
  try {
    return fn();
  } finally {
    active = null;
  }
}

/** Same as ts.createSourceFile(path, content, Latest, true[, kind]) but shared inside withParseCache. */
export function parseSource(path: string, content: string, kind?: ts.ScriptKind): ts.SourceFile {
  const cache = active;
  if (cache) {
    const hit = cache.get(`${kind ?? ""}|${path}`);
    if (hit && hit.kind === kind && hit.content === content) return hit.sf;
  }
  const sf = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, kind);
  if (cache) cache.set(`${kind ?? ""}|${path}`, { content, kind, sf });
  return sf;
}

