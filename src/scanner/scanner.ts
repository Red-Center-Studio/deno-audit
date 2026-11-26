import { isOakSpecifier as isOakSpecifierShared } from "./oak-specifier.js";
import ts from "typescript";
import { parseSource } from "./parse-cache.js";
import { calculateCostComparison } from "./cost-calculator.js";
import {
  findStdServeBindings,
  isStdHttpServerSpecifier,
  parseCronCall,
  resolveCronSchedule,
  resolveImportMapSpecifier,
  resolveStringExpr,
  stdServeCallKind,
} from "./deno-forms.js";
import type {
  DetectedCron,
  DetectedDependency,
  Finding,
  KvAudit,
  KvCallSite,
  KvOperationName,
  ProjectFile,
  ScanReport,
} from "./types.js";

const FS_METHODS = new Set([
  "readFile",
  "readTextFile",
  "writeFile",
  "writeTextFile",
  "readFileSync",
  "readTextFileSync",
  "writeFileSync",
  "writeTextFileSync",
  "readDir",
  "readDirSync",
  "open",
  "openSync",
  "stat",
  "statSync",
  "lstat",
  "mkdir",
  "mkdirSync",
  "remove",
  "removeSync",
  "rename",
  "makeTempFile",
  "makeTempDir",
  "copyFile",
]);

// Deno documents the Deploy sunset as April 2027 and gives no day, so only the month is stated.
const SUNSET_DATE = "2027-04" as const;
const RUNTIME_MAINTENANCE_DATE = "2027-10" as const;
// Approximate countdown target: the end of April 2027.
const SUNSET_UTC_MS = Date.parse("2027-04-30T23:59:59.000Z");

export interface DenoConfigData {
  name?: string;
  imports?: Record<string, string>;
  tasks?: Record<string, string>;
  compilerOptions?: Record<string, unknown>;
}

export function stripJsoncComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = i + 1 < input.length ? input[i + 1]! : "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n") {
        out += "\n";
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export function parseDenoConfig(files: readonly ProjectFile[]): DenoConfigData {
  const merged: DenoConfigData = { imports: {}, tasks: {} };
  const denoFile = files.find(
    (f) => f.path === "deno.json" || f.path === "deno.jsonc"
  );
  if (denoFile) {
    try {
      const parsed = JSON.parse(stripJsoncComments(denoFile.content)) as DenoConfigData;
      if (parsed.name) merged.name = parsed.name;
      if (parsed.imports) merged.imports = { ...parsed.imports };
      if (parsed.tasks) merged.tasks = { ...parsed.tasks };
      if (parsed.compilerOptions && typeof parsed.compilerOptions === "object") merged.compilerOptions = { ...parsed.compilerOptions };
    } catch {
      // Ignore malformed deno.json and continue AST scan.
    }
  }
  const importMapFile = files.find((f) => f.path === "import_map.json");
  if (importMapFile) {
    try {
      const parsed = JSON.parse(stripJsoncComments(importMapFile.content)) as {
        imports?: Record<string, string>;
      };
      if (parsed.imports) {
        merged.imports = { ...merged.imports, ...parsed.imports };
      }
    } catch {
      // Ignore malformed import_map.json.
    }
  }
  return merged;
}

function getLineCol(sf: ts.SourceFile, pos: number): { line: number; column: number } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, column: lc.character + 1 };
}

function classifySpecifier(
  rawSpecifier: string,
  importMap: Record<string, string>
): { resolved: string; kind: DetectedDependency["kind"] } | null {
  const mapped = resolveImportMapSpecifier(rawSpecifier, importMap);
  if (mapped.startsWith("jsr:")) {
    return { resolved: mapped, kind: "jsr" };
  }
  if (mapped.startsWith("npm:")) {
    return { resolved: mapped, kind: "npm" };
  }
  if (mapped.startsWith("https://deno.land/x/")) {
    return { resolved: mapped, kind: "deno_x" };
  }
  if (mapped.startsWith("https://deno.land/std")) {
    return { resolved: mapped, kind: "std" };
  }
  if (mapped.startsWith("https://") || mapped.startsWith("http://")) {
    return { resolved: mapped, kind: "https" };
  }
  if (mapped === "oak" || mapped === "@oak/oak") {
    return { resolved: mapped, kind: "jsr" };
  }
  return null;
}

function isTsSourceFile(path: string): boolean {
  return /\.(ts|tsx|mts|js|jsx|mjs)$/i.test(path);
}

function detectStaticAssetsDir(files: readonly ProjectFile[]): string | null {
  const candidates = ["public", "static", "assets"];
  for (const dir of candidates) {
    const prefix = `${dir}/`;
    if (files.some((f) => f.path.startsWith(prefix))) {
      return `./${dir}`;
    }
  }
  return null;
}

function isInsideFunctionLike(node: ts.Node): boolean {
  let curr: ts.Node | undefined = node.parent;
  while (curr) {
    if (
      ts.isFunctionDeclaration(curr) ||
      ts.isFunctionExpression(curr) ||
      ts.isArrowFunction(curr) ||
      ts.isMethodDeclaration(curr)
    ) {
      return true;
    }
    curr = curr.parent;
  }
  return false;
}

function getRootIdentifierName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return getRootIdentifierName(expr.expression);
  if (ts.isElementAccessExpression(expr)) return getRootIdentifierName(expr.expression);
  return null;
}

/** Methods only a Deno KV handle (or a Deno.AtomicOperation) has. */
const KV_ONLY_METHODS = new Set(["atomic", "getMany", "enqueue", "listenQueue", "watch", "check", "sum", "min", "max", "commit"]);

function isKvSelectorArg(arg: ts.Expression | undefined): boolean {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  return arg.properties.some(
    (p) =>
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
      ts.isIdentifier(p.name) &&
      (p.name.text === "prefix" || p.name.text === "start" || p.name.text === "end")
  );
}

interface KvNames {
  /** Names (variables, parameters, properties) known to hold a Deno KV handle anywhere in the project. */
  names: Set<string>;
  /** The project opens Deno KV somewhere, so a receiver the scanner cannot resolve may still be one. */
  projectUsesKv: boolean;
}

function isDenoKvTypeNode(type: ts.TypeNode | undefined): boolean {
  if (!type) return false;
  if (ts.isTypeReferenceNode(type)) {
    if (ts.isQualifiedName(type.typeName) && ts.isIdentifier(type.typeName.left) && type.typeName.left.text === "Deno") {
      return type.typeName.right.text === "Kv";
    }
    if (ts.isIdentifier(type.typeName) && type.typeName.text === "Promise" && type.typeArguments?.[0]) {
      return isDenoKvTypeNode(type.typeArguments[0]);
    }
  }
  if (ts.isUnionTypeNode(type)) return type.types.some(isDenoKvTypeNode);
  return false;
}

function isOpenKvCallExpr(expr: ts.Expression | undefined): boolean {
  let e = expr;
  while (e && (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e))) e = e.expression;
  if (!e) return false;
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken) return isOpenKvCallExpr(e.right);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return isOpenKvCallExpr(e.right);
  return (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    ts.isIdentifier(e.expression.expression) &&
    e.expression.expression.text === "Deno" &&
    e.expression.name.text === "openKv"
  );
}

/** Project-wide pre-pass: which names hold a Deno KV handle (imported db, typed parameter, class property). */
function collectKvNames(files: readonly ProjectFile[]): KvNames {
  const names = new Set<string>(["kv"]);
  let projectUsesKv = false;
  for (const f of files) {
    if (!isTsSourceFile(f.path)) continue;
    if (!/\bDeno\.(openKv|Kv\w*|AtomicOperation)\b/.test(f.content)) continue;
    projectUsesKv = true;
    const sf = parseSource(f.path, f.content);
    const walk = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && (isOpenKvCallExpr(n.initializer) || isDenoKvTypeNode(n.type))) {
        names.add(n.name.text);
      }
      if ((ts.isParameter(n) || ts.isPropertyDeclaration(n) || ts.isPropertySignature(n)) && ts.isIdentifier(n.name) && isDenoKvTypeNode(n.type)) {
        names.add(n.name.text);
      }
      if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken) &&
        isOpenKvCallExpr(n.right)
      ) {
        if (ts.isIdentifier(n.left)) names.add(n.left.text);
        else if (ts.isPropertyAccessExpression(n.left)) names.add(n.left.name.text);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
  return { names, projectUsesKv };
}

function isKvChainReceiver(expr: ts.Expression, kv: KvNames, kvVars: Set<string>): boolean {
  if (ts.isNonNullExpression(expr) || ts.isParenthesizedExpression(expr)) {
    return isKvChainReceiver(expr.expression, kv, kvVars);
  }
  if (ts.isIdentifier(expr)) {
    return kvVars.has(expr.text) || kv.names.has(expr.text);
  }
  // this.store, deps.db, ctx.kv
  if (ts.isPropertyAccessExpression(expr)) {
    return kv.names.has(expr.name.text);
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const method = expr.expression.name.text;
    if (
      method === "atomic" ||
      method === "check" ||
      method === "set" ||
      method === "delete" ||
      method === "sum" ||
      method === "min" ||
      method === "max" ||
      method === "mutate"
    ) {
      return isKvChainReceiver(expr.expression.expression, kv, kvVars) || (kv.projectUsesKv && method !== "set" && method !== "delete" && KV_ONLY_METHODS.has(method));
    }
    if (
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "Deno" &&
      method === "openKv"
    ) {
      return true;
    }
  }
  return false;
}

export const FRESH_UNSUPPORTED_MESSAGE =
  "Fresh projects are not supported by the automated migration yet. Contact us for a manual migration.";

/** Fresh (Deno's island framework): fresh.gen.ts, $fresh imports, or routes/ plus islands/. */
function detectFreshProject(
  files: readonly ProjectFile[],
  importMap: Record<string, string>
): string | null {
  const genFile = files.find((f) => /(^|\/)fresh\.gen\.ts$/.test(f.path.split("\\").join("/")));
  if (genFile) return genFile.path;
  for (const [key, value] of Object.entries(importMap)) {
    if (
      key.startsWith("$fresh") ||
      /deno\.land\/x\/fresh|jsr:@fresh\/core|@fresh\/core/.test(value)
    ) {
      return "deno.json";
    }
  }
  for (const f of files) {
    if (!/\.(ts|tsx|js|jsx|mts|mjs)$/i.test(f.path)) continue;
    if (/from\s+["'](\$fresh\/|jsr:@fresh\/core|https:\/\/deno\.land\/x\/fresh)/.test(f.content)) {
      return f.path;
    }
  }
  const norm = files.map((f) => f.path.split("\\").join("/"));
  const hasRoutes = norm.some((p) => /(^|\/)routes\/.+\.(tsx|ts|jsx|js)$/.test(p));
  const hasIslands = norm.some((p) => /(^|\/)islands\/.+\.(tsx|ts|jsx|js)$/.test(p));
  if (hasRoutes && hasIslands) return norm.find((p) => /(^|\/)islands\//.test(p)) ?? "routes/";
  return null;
}

/** Identifiers bound to an oak Router or Application (also imported ones), so counting does not depend on names. */
function collectOakVars(files: readonly ProjectFile[], importMap: Record<string, string>): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const exported = new Set<string>();
  const parsed: Array<{ path: string; sf: ts.SourceFile; oakNames: Set<string> }> = [];
  for (const f of files) {
    if (!isTsSourceFile(f.path)) continue;
    const sf = parseSource(f.path, f.content);
    const ctorNames = new Set<string>();
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && isOakSpecifierShared(st.moduleSpecifier.text, importMap)) {
        const nb = st.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            const orig = (el.propertyName ?? el.name).text;
            if (orig === "Router" || orig === "Application") ctorNames.add(el.name.text);
          }
        }
      }
    }
    parsed.push({ path: f.path, sf, oakNames: ctorNames });
    if (ctorNames.size === 0) continue;
    const vars = new Set<string>();
    const rootIsCtor = (e: ts.Expression): boolean => {
      let cur: ts.Expression = e;
      for (;;) {
        if (ts.isParenthesizedExpression(cur) || ts.isAwaitExpression(cur) || ts.isAsExpression(cur)) cur = cur.expression;
        else if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) cur = cur.expression.expression;
        else break;
      }
      return ts.isNewExpression(cur) && ts.isIdentifier(cur.expression) && ctorNames.has(cur.expression.text);
    };
    const walk = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
        if (n.initializer && rootIsCtor(n.initializer)) vars.add(n.name.text);
        else if (n.type && ts.isTypeReferenceNode(n.type) && ts.isIdentifier(n.type.typeName) && ctorNames.has(n.type.typeName.text)) vars.add(n.name.text);
      }
      if (ts.isParameter(n) && ts.isIdentifier(n.name) && n.type && ts.isTypeReferenceNode(n.type) && ts.isIdentifier(n.type.typeName) && ctorNames.has(n.type.typeName.text)) {
        vars.add(n.name.text);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
    result.set(f.path, vars);
    for (const st of sf.statements) {
      if (ts.isVariableStatement(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
        for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && vars.has(d.name.text)) exported.add(d.name.text);
      }
      if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) if (vars.has((el.propertyName ?? el.name).text)) exported.add(el.name.text);
      }
      if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression) && vars.has(st.expression.text)) exported.add("default");
    }
  }
  // Files that import a tracked router/app by name from another module.
  for (const p of parsed) {
    for (const st of p.sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause) continue;
      const spec = st.moduleSpecifier;
      if (!ts.isStringLiteral(spec) || !(spec.text.startsWith(".") || importMap[spec.text]?.startsWith("./"))) continue;
      const add = (n: string): void => {
        if (!result.has(p.path)) result.set(p.path, new Set());
        result.get(p.path)!.add(n);
      };
      if (st.importClause.name && exported.has("default")) add(st.importClause.name.text);
      const nb = st.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) if (exported.has((el.propertyName ?? el.name).text)) add(el.name.text);
      }
    }
  }
  return result;
}

function isTrackedOakReceiver(recv: ts.Expression, vars: Set<string>): boolean {
  let cur: ts.Expression = recv;
  for (;;) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) cur = cur.expression.expression;
    else break;
  }
  if (ts.isNewExpression(cur)) return ts.isIdentifier(cur.expression) && /^(Router|Application)$/.test(cur.expression.text);
  return ts.isIdentifier(cur) && vars.has(cur.text);
}

export function scanProject(
  files: readonly ProjectFile[],
  options?: { sourceLabel?: string; now?: Date }
): ScanReport {
  const now = options?.now ?? new Date();
  const sourceLabel = options?.sourceLabel ?? "deno-project";
  const denoConfig = parseDenoConfig(files);
  const importMap = denoConfig.imports ?? {};

  const findings: Finding[] = [];
  const kvCallSites: KvCallSite[] = [];
  const detectedEnvVars = new Set<string>();
  const detectedEntrypoints = new Set<string>();
  const detectedCrons: DetectedCron[] = [];
  const detectedDependencies: DetectedDependency[] = [];
  const seenDeps = new Set<string>();

  let routeCount = 0;
  let usesOak = false;
  let findingSeq = 0;

  const kvCounts = {
    openKv: 0,
    atomic: 0,
    versionstamp: 0,
    expireIn: 0,
    kvU64: 0,
    list: 0,
    simpleReadWrite: 0,
  };

  const addFinding = (item: Omit<Finding, "id">) => {
    findingSeq += 1;
    findings.push({ id: `f-${findingSeq}`, ...item });
  };

  const oakVarsByFile = collectOakVars(files, importMap);
  const kvNames = collectKvNames(files);
  let usesKvTypes = false;

  for (const file of files) {
    if (!isTsSourceFile(file.path)) continue;
    const sf = parseSource(file.path, file.content);
    const oakVars = oakVarsByFile.get(file.path) ?? new Set<string>();

    const stdServe = findStdServeBindings(sf, importMap);
    const kvVars = new Set<string>(["kv"]);
    const mutableTopLevelKind = new Map<string, { kind: string; line: number; column: number }>();
    const flaggedLeaks = new Set<string>();
    const nonKvContainers = new Set<string>();
    let fileImportsOak = false;

    // Pass 1: Top-level declarations (globals, KV handles, imports)
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        const classified = classifySpecifier(spec, importMap);
        if (classified) {
          const depKey = `${file.path}:${spec}`;
          if (!seenDeps.has(depKey)) {
            seenDeps.add(depKey);
            detectedDependencies.push({
              specifier: spec,
              resolvedName: classified.resolved,
              kind: classified.kind,
              file: file.path,
            });
          }
          const lc = getLineCol(sf, stmt.getStart(sf));
          const isOakSpec =
            isOakSpecifierShared(spec, importMap) ||
            classified.resolved.includes("oak") ||
            spec === "oak" ||
            spec === "@oak/oak";
          if (isOakSpec) {
            usesOak = true;
            fileImportsOak = true;
            addFinding({
              file: file.path,
              line: lc.line,
              column: lc.column,
              category: "oak",
              severity: "warning",
              symbol: spec,
              message: `Oak framework import '${spec}' is not natively supported in Workers; auto-rewrites to Hono.`,
              recommendation: "Convert Oak Application/Router and standard routes to Hono<{ Bindings: Env }>.",
              autoMigratable: true,
            });
          } else {
            addFinding({
              file: file.path,
              line: lc.line,
              column: lc.column,
              category: "import",
              severity:
                !isStdHttpServerSpecifier(classified.resolved) &&
                (classified.kind === "https" || classified.kind === "deno_x" || classified.kind === "std")
                  ? "warning"
                  : "info",
              symbol: spec,
              message: `Deno dependency specifier '${spec}' (${classified.kind}) requires npm/package.json resolution.`,
              recommendation: "Resolve specifier into package.json or replace with Web Standard / Node compat equivalent.",
              autoMigratable:
                isStdHttpServerSpecifier(classified.resolved) ||
                !(classified.kind === "https" || classified.kind === "deno_x" || classified.kind === "std"),
            });
          }
        }
      }

      if (ts.isVariableStatement(stmt)) {
        const flags = ts.getCombinedNodeFlags(stmt.declarationList);
        const isMutableBinding = Boolean(flags & ts.NodeFlags.Let) || (stmt.declarationList.flags & ts.NodeFlags.Const) === 0;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const varName = decl.name.text;
          // A cached Deno.Kv handle is stateless (the data lives in the Durable Object), so it is not an isolate leak.
          if (kvNames.names.has(varName)) continue;
          const lc = getLineCol(sf, decl.getStart(sf));
          const init = decl.initializer;

          if (init) {
            if (ts.isNewExpression(init) && ts.isIdentifier(init.expression)) {
              const ctor = init.expression.text;
              if (ctor === "Map" || ctor === "Set") {
                mutableTopLevelKind.set(varName, { kind: `new ${ctor}()`, line: lc.line, column: lc.column });
                nonKvContainers.add(varName);
              }
            } else if (ts.isArrayLiteralExpression(init)) {
              mutableTopLevelKind.set(varName, { kind: "top-level array", line: lc.line, column: lc.column });
            } else if (isMutableBinding) {
              mutableTopLevelKind.set(varName, { kind: "mutable let/var binding", line: lc.line, column: lc.column });
            }
          } else if (isMutableBinding) {
            mutableTopLevelKind.set(varName, { kind: "mutable let/var binding", line: lc.line, column: lc.column });
          }
        }
      }
    }

    // Pass 2: Full AST walk for Deno APIs, KV calls, Oak handlers, and isolate leaks
    const visit = (node: ts.Node): void => {
      // Detect local `const store = await Deno.openKv()`
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        let initExpr = node.initializer;
        if (ts.isAwaitExpression(initExpr)) initExpr = initExpr.expression;
        if (
          ts.isCallExpression(initExpr) &&
          ts.isPropertyAccessExpression(initExpr.expression) &&
          ts.isIdentifier(initExpr.expression.expression) &&
          initExpr.expression.expression.text === "Deno" &&
          initExpr.expression.name.text === "openKv"
        ) {
          kvVars.add(node.name.text);
        }
        if (ts.isNewExpression(initExpr) && ts.isIdentifier(initExpr.expression)) {
          const cName = initExpr.expression.text;
          if (cName === "Map" || cName === "Set") {
            nonKvContainers.add(node.name.text);
          }
        }
      }

      // Detect custom Oak middleware functions `(ctx: Context, next: Next)`
      if (
        fileImportsOak &&
        (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) &&
        node.parameters.length === 2
      ) {
        const p1Type = node.parameters[0]?.type?.getText(sf) ?? "";
        const p2Type = node.parameters[1]?.type?.getText(sf) ?? "";
        const bodyText = node.body?.getText(sf) ?? "";
        if (
          (p1Type.includes("Context") && p2Type.includes("Next")) ||
          (bodyText.includes("ctx.state") && bodyText.includes("next()"))
        ) {
          const lc = getLineCol(sf, node.getStart(sf));
          const fnName = ts.isFunctionDeclaration(node) && node.name ? node.name.text : "middleware";
          addFinding({
            file: file.path,
            line: lc.line,
            column: lc.column,
            category: "oak",
            severity: "warning",
            symbol: fnName,
            message: `Custom Oak middleware '${fnName}' uses ctx.state or post-next() hooks that require manual verification.`,
            recommendation: "Review generated TODO(redcenter-migrator) stub and map ctx.state to Hono c.set()/c.get().",
            autoMigratable: false,
          });
        }
      }

      // Detect isolate leaks (top-level mutable globals mutated inside a function/handler)
      // Only assignments and calls can be leaks, so the ancestor walk runs for those nodes alone.
      if ((ts.isBinaryExpression(node) || ts.isCallExpression(node)) && isInsideFunctionLike(node)) {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) {
          const root = getRootIdentifierName(node.left as ts.Expression);
          if (root && mutableTopLevelKind.has(root) && !flaggedLeaks.has(root)) {
            flaggedLeaks.add(root);
            const decl = mutableTopLevelKind.get(root)!;
            addFinding({
              file: file.path,
              line: decl.line,
              column: decl.column,
              category: "isolate-leak",
              severity: "warning",
              symbol: root,
              message: `Top-level mutable ${decl.kind} '${root}' is mutated inside a request handler and will not persist across Cloudflare Workers isolates.`,
              recommendation: "Move shared mutable state to Durable Objects or Workers KV.",
              autoMigratable: false,
            });
          }
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text;
          const recv = node.expression.expression;
          if (
            ts.isIdentifier(recv) &&
            mutableTopLevelKind.has(recv.text) &&
            ["set", "add", "delete", "clear", "push", "pop", "shift", "unshift", "splice"].includes(method) &&
            !flaggedLeaks.has(recv.text)
          ) {
            flaggedLeaks.add(recv.text);
            const decl = mutableTopLevelKind.get(recv.text)!;
            addFinding({
              file: file.path,
              line: decl.line,
              column: decl.column,
              category: "isolate-leak",
              severity: "warning",
              symbol: recv.text,
              message: `Top-level mutable ${decl.kind} '${recv.text}' (${method}()) loses state between Cloudflare Workers isolates and risks cross-request leakage.`,
              recommendation: "Replace in-memory cache/state with Durable Object storage or Cache API.",
              autoMigratable: false,
            });
          }
        }
      }

      // Any Deno.Kv* type reference means the project holds a Deno KV handle.
      if (
        ts.isQualifiedName(node) &&
        ts.isIdentifier(node.left) &&
        node.left.text === "Deno" &&
        (node.right.text.startsWith("Kv") || node.right.text === "AtomicOperation")
      ) {
        usesKvTypes = true;
      }

      // Detect qualified type reference Deno.KvU64
      if (
        ts.isQualifiedName(node) &&
        ts.isIdentifier(node.left) &&
        node.left.text === "Deno" &&
        node.right.text === "KvU64"
      ) {
        const lc = getLineCol(sf, node.getStart(sf));
        kvCounts.kvU64 += 1;
        kvCallSites.push({
          file: file.path,
          line: lc.line,
          column: lc.column,
          operation: "KvU64",
          detail: "Deno.KvU64 type annotation",
        });
      }

      // Detect property accesses like Deno.KvU64, .versionstamp, url.pathname routes
      if (ts.isPropertyAccessExpression(node)) {
        const objText = node.expression.getText(sf);
        const prop = node.name.text;
        const lc = getLineCol(sf, node.getStart(sf));

        if (objText === "Deno" && prop === "KvU64") {
          kvCounts.kvU64 += 1;
          kvCallSites.push({
            file: file.path,
            line: lc.line,
            column: lc.column,
            operation: "KvU64",
            detail: "Deno.KvU64 64-bit unsigned atomic counter type",
          });
          addFinding({
            file: file.path,
            line: lc.line,
            column: lc.column,
            category: "kv",
            severity: "critical",
            symbol: "Deno.KvU64",
            message: "Deno.KvU64 requires atomic 64-bit counter semantics unavailable in Workers KV.",
            recommendation: "Use SQLite Durable Object DenoKvU64 adapter.",
            autoMigratable: true,
          });
        } else if (prop === "versionstamp") {
          kvCounts.versionstamp += 1;
          kvCallSites.push({
            file: file.path,
            line: lc.line,
            column: lc.column,
            operation: "versionstamp",
            detail: "Optimistic concurrency versionstamp read/check",
          });
          addFinding({
            file: file.path,
            line: lc.line,
            column: lc.column,
            category: "kv",
            severity: "critical",
            symbol: "versionstamp",
            message: "KV versionstamp optimistic concurrency requires strongly consistent SQLite Durable Objects.",
            recommendation: "Route KV reads and atomic checks through DenoKvDurableObject.",
            autoMigratable: true,
          });
        }
      }

      // Detect expireIn property in object literals ({ expireIn: 5000 } and the { expireIn } shorthand)
      if (
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "expireIn"
      ) {
        const lc = getLineCol(sf, node.getStart(sf));
        kvCounts.expireIn += 1;
        kvCallSites.push({
          file: file.path,
          line: lc.line,
          column: lc.column,
          operation: "expireIn",
          detail: `TTL expiration option (${node.getText(sf)})`,
        });
        addFinding({
          file: file.path,
          line: lc.line,
          column: lc.column,
          category: "kv",
          severity: "warning",
          symbol: "expireIn",
          message: "Deno KV expireIn millisecond TTL maps to Durable Object SQLite expires_at + alarm() cleanup.",
          recommendation: "Preserve exact millisecond TTL via DenoKvDurableObject alarms.",
          autoMigratable: true,
        });
      }

      // Detect CallExpressions
      if (ts.isCallExpression(node)) {
        const lc = getLineCol(sf, node.getStart(sf));

        if (stdServeCallKind(node, stdServe)) {
          detectedEntrypoints.add(file.path);
          addFinding({
            file: file.path,
            line: lc.line,
            column: lc.column,
            category: "entrypoint",
            severity: "info",
            symbol: "std http serve",
            message: "std http serve() HTTP entrypoint converts to Cloudflare Worker fetch().",
            recommendation: "Transform to export default { async fetch(request, env, ctx) }.",
            autoMigratable: true,
          });
        }

        if (ts.isPropertyAccessExpression(node.expression)) {
          const recv = node.expression.expression;
          const recvText = recv.getText(sf);
          const method = node.expression.name.text;

          if (recvText === "Deno") {
            if (method === "serve") {
              detectedEntrypoints.add(file.path);
              addFinding({
                file: file.path,
                line: lc.line,
                column: lc.column,
                category: "entrypoint",
                severity: "info",
                symbol: "Deno.serve",
                message: "Deno.serve HTTP entrypoint converts deterministically to Cloudflare Worker fetch().",
                recommendation: "Transform to export default { async fetch(request, env, ctx) }.",
                autoMigratable: true,
              });
            } else if (method === "cron") {
              const cronParts = parseCronCall(node);
              const cronName = resolveStringExpr(cronParts.name, sf) ?? "unnamed-cron";
              const sched = resolveCronSchedule(cronParts.schedule, sf);
              if (sched.ok) {
                detectedCrons.push({ name: cronName, schedule: sched.schedule, file: file.path, line: lc.line });
              }
              addFinding({
                file: file.path,
                line: lc.line,
                column: lc.column,
                category: "cron",
                severity: sched.ok ? "info" : "warning",
                symbol: `Deno.cron(${cronName})`,
                message: sched.ok
                  ? `Deno.cron '${cronName}' (${sched.schedule}) maps to wrangler.jsonc triggers.crons + scheduled().`
                  : `Deno.cron '${cronName}' has a schedule that could not be resolved (${sched.reason}). No trigger is generated.`,
                recommendation: sched.ok
                  ? "Extract cron handler to Worker scheduled() entrypoint."
                  : "Write the schedule as a cron string and add it to wrangler.jsonc triggers.crons by hand.",
                autoMigratable: sched.ok,
              });
            } else if (method === "openKv") {
              kvCounts.openKv += 1;
              kvCallSites.push({
                file: file.path,
                line: lc.line,
                column: lc.column,
                operation: "openKv",
                detail: "Deno.openKv() database handle",
              });
            } else if (
              FS_METHODS.has(method)
            ) {
              addFinding({
                file: file.path,
                line: lc.line,
                column: lc.column,
                category: "filesystem",
                severity: "warning",
                symbol: `Deno.${method}`,
                message: `Deno.${method}() accesses local disk which is unavailable inside Cloudflare Workers isolates.`,
                recommendation: "Replace static asset reads with env.ASSETS.fetch() or dynamic blobs with R2.",
                autoMigratable: false,
              });
            }
          } else if (recvText === "Deno.env" && method === "get") {
            const firstArg = node.arguments[0];
            if (firstArg && ts.isStringLiteral(firstArg)) {
              detectedEnvVars.add(firstArg.text);
              addFinding({
                file: file.path,
                line: lc.line,
                column: lc.column,
                category: "env",
                severity: "info",
                symbol: `Deno.env.get("${firstArg.text}")`,
                message: `Environment secret '${firstArg.text}' maps to Cloudflare env.${firstArg.text} and .dev.vars.`,
                recommendation: "Bind via Env interface and set secrets via wrangler secret put.",
                autoMigratable: true,
              });
            }
          } else if (
            (fileImportsOak || oakVars.size > 0) &&
            ["get", "post", "put", "patch", "delete", "all", "options", "head"].includes(method) &&
            isTrackedOakReceiver(recv, oakVars)
          ) {
            usesOak = true;
            routeCount += 1;
          } else if (
            (fileImportsOak || oakVars.size > 0) &&
            method === "listen" &&
            isTrackedOakReceiver(recv, oakVars)
          ) {
            detectedEntrypoints.add(file.path);
          } else if (
            (isKvChainReceiver(recv, kvNames, kvVars) ||
              (kvNames.projectUsesKv &&
                ((method === "atomic" && node.arguments.length === 0) ||
                  method === "getMany" ||
                  (method === "list" && isKvSelectorArg(node.arguments[0]))))) &&
            !nonKvContainers.has(recvText)
          ) {
            const kvOps: KvOperationName[] = [
              "atomic",
              "check",
              "sum",
              "min",
              "max",
              "commit",
              "list",
              "get",
              "getMany",
              "set",
              "delete",
            ];
            if (kvOps.includes(method as KvOperationName)) {
              const op = method as KvOperationName;
              kvCallSites.push({
                file: file.path,
                line: lc.line,
                column: lc.column,
                operation: op,
                detail: `${recvText}.${op}()`,
              });
              if (op === "atomic") {
                kvCounts.atomic += 1;
                addFinding({
                  file: file.path,
                  line: lc.line,
                  column: lc.column,
                  category: "kv",
                  severity: "critical",
                  symbol: `${recvText}.atomic()`,
                  message:
                    "kv.atomic() cannot run safely on eventually consistent Workers KV and causes race conditions.",
                  recommendation:
                    "Migrate to SQLite Durable Object DenoKvDurableObject synchronous transactionSync().",
                  autoMigratable: true,
                });
              } else if (op === "list") {
                kvCounts.list += 1;
                addFinding({
                  file: file.path,
                  line: lc.line,
                  column: lc.column,
                  category: "kv",
                  severity: "warning",
                  symbol: `${recvText}.list()`,
                  message:
                    "kv.list() requires FoundationDB tuple key ordering across types, which JSON-stringified KV keys break.",
                  recommendation:
                    "Use binary tuple key encoding in SQLite Durable Objects for exact range/prefix parity.",
                  autoMigratable: true,
                });
              } else if (op === "get" || op === "getMany" || op === "set" || op === "delete") {
                kvCounts.simpleReadWrite += 1;
              }
            }
          }
        }
      }

      // Count simple pathname branch checks in Deno.serve apps as routes
      if (
        !fileImportsOak &&
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        node.left.getText(sf).endsWith("pathname") &&
        ts.isStringLiteral(node.right)
      ) {
        routeCount += 1;
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  if (routeCount === 0 && detectedEntrypoints.size > 0) {
    routeCount = 1;
  }

  const usesKv =
    kvCounts.openKv > 0 ||
    kvCounts.atomic > 0 ||
    kvCounts.versionstamp > 0 ||
    kvCounts.kvU64 > 0 ||
    kvCounts.list > 0 ||
    kvCounts.simpleReadWrite > 0 ||
    usesKvTypes;

  const needsStrongConsistency =
    kvCounts.atomic > 0 || kvCounts.versionstamp > 0 || kvCounts.kvU64 > 0;
  const needsOrderingOrTtl = kvCounts.list > 0 || kvCounts.expireIn > 0;

  let riskLevel: KvAudit["riskLevel"] = "none";
  let recommendedTarget: KvAudit["recommendedTarget"] = "none";
  let kvSummary = "No Deno.openKv() usage detected. Stateless Worker deployment recommended.";

  if (usesKv) {
    if (needsStrongConsistency) {
      riskLevel = "critical";
      recommendedTarget = "durable_objects_sqlite";
      kvSummary =
        "Critical KV consistency requirements detected (atomic/versionstamp/KvU64). SQLite Durable Object adapter required to eliminate Workers KV race conditions.";
    } else if (needsOrderingOrTtl) {
      riskLevel = "medium";
      recommendedTarget = "durable_objects_sqlite";
      kvSummary =
        "Ordered prefix scans (kv.list) or millisecond TTL (expireIn) detected. SQLite Durable Object adapter recommended for exact tuple sort parity.";
    } else {
      riskLevel = "low";
      recommendedTarget = "durable_objects_sqlite";
      kvSummary =
        "Deno KV reads and writes detected. They run on the SQLite Durable Object adapter, which keeps Deno KV value types, strong consistency and versionstamps (Workers KV does not).";
    }
  }

  const kvAudit: KvAudit = {
    usesKv,
    riskLevel,
    recommendedTarget,
    summary: kvSummary,
    whyWorkersKvFails:
      "Cloudflare Workers KV is an eventually consistent global cache with up to 60 seconds of propagation lag and no compare-and-set versionstamp transactions, FoundationDB tuple prefix sorting, or atomic uint64 counters. Migrating kv.atomic().check(), versionstamp, or kv.list() onto Workers KV causes silent write races and double-booking bugs. SQLite-backed Durable Objects execute ctx.storage.sql inside single-threaded ACID transactions and preserve exact Deno KV tuple ordering.",
    counts: kvCounts,
    callSites: kvCallSites,
  };

  const freshFile = detectFreshProject(files, importMap);
  if (freshFile) {
    addFinding({
      file: freshFile,
      line: 1,
      column: 1,
      category: "unsupported",
      severity: "critical",
      symbol: "Fresh",
      message: FRESH_UNSUPPORTED_MESSAGE,
      recommendation: "Contact us for a manual migration of this Fresh project.",
      autoMigratable: false,
    });
  }

  // Compute deterministic readiness score (0..100)
  let score = 98;
  for (const f of findings) {
    if (!f.autoMigratable) {
      if (f.category === "isolate-leak") score -= 10;
      else if (f.category === "filesystem") score -= 12;
      else if (f.category === "oak") score -= 7;
      else score -= 8;
    } else if (f.category === "kv" && f.severity === "critical") {
      score -= 4;
    } else if (f.category === "import" && f.severity === "warning") {
      score -= 5;
    }
  }
  if (usesOak) score -= 2;
  const readinessScore = freshFile ? 0 : Math.max(15, Math.min(98, score));

  const daysUntilSunset = Math.max(
    0,
    Math.ceil((SUNSET_UTC_MS - now.getTime()) / (1000 * 60 * 60 * 24))
  );

  const staticAssetsDir = detectStaticAssetsDir(files);
  const estimatedTier: "starter" | "pro" =
    recommendedTarget === "durable_objects_sqlite" || routeCount > 15 ? "pro" : "starter";

  const costEstimate = calculateCostComparison({
    monthlyRequests: usesKv ? 5_000_000 : 2_000_000,
    egressGb: staticAssetsDir ? 120 : 40,
    kvReadsMillions: usesKv ? 12 : 0,
    kvWritesMillions: usesKv ? 2.5 : 0,
    storageGb: usesKv ? 2 : 0.2,
    usesDurableObjectKv: recommendedTarget === "durable_objects_sqlite",
  });

  return {
    sourceLabel,
    scannedAt: now.toISOString(),
    sunsetDate: SUNSET_DATE,
    runtimeMaintenanceDate: RUNTIME_MAINTENANCE_DATE,
    daysUntilSunset,
    readinessScore,
    estimatedTier,
    routeCount,
    detectedEntrypoints: [...detectedEntrypoints],
    detectedEnvVars: [...detectedEnvVars].sort(),
    detectedCrons,
    detectedDependencies,
    hasStaticAssets: staticAssetsDir !== null,
    staticAssetsDir,
    kvAudit,
    findings,
    costEstimate,
    unconvertedCount: 0,
    unconvertedItems: [],
    unsupportedFramework: freshFile ? "fresh" : null,
  };
}
