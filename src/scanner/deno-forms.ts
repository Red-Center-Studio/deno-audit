import ts from "typescript";

/**
 * Shared readers for Deno.serve, std http serve, Deno.cron and import maps. The scanner, the
 * pre-pass and the codemod all use these so they agree on what a call means.
 */

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** Exact import map entry first, then the longest prefix entry (keys ending in "/"). */
export function resolveImportMapSpecifier(spec: string, map: Record<string, string>): string {
  if (hasOwn(map, spec)) return map[spec]!;
  let best: string | null = null;
  for (const key of Object.keys(map)) {
    if (key.endsWith("/") && spec.startsWith(key) && (best === null || key.length > best.length)) {
      best = key;
    }
  }
  if (best !== null) return map[best]! + spec.slice(best.length);
  return spec;
}

export interface NpmPackageRef {
  name: string;
  version: string;
  sub: string;
}

/** Splits "npm:name@1.2.3/sub" and "jsr:@scope/name@^1/sub" into a package name, version and subpath. */
export function parsePackageSpecifier(spec: string): NpmPackageRef | null {
  let body: string;
  let jsr = false;
  if (spec.startsWith("npm:")) body = spec.slice(4);
  else if (spec.startsWith("jsr:")) {
    body = spec.slice(4);
    jsr = true;
  } else return null;
  body = body.replace(/^\/+/, "");
  const m = /^(@[^/@]+\/[^/@]+|[^/@]+)(?:@([^/]+))?(\/.*)?$/.exec(body);
  if (!m) return null;
  let name = m[1]!;
  const version = m[2] ?? "*";
  const sub = m[3] ?? "";
  if (jsr) {
    if (name === "@hono/hono") name = "hono";
    else if (name.startsWith("@std/ulid")) name = "ulid";
    else {
      const sm = /^@([^/]+)\/(.+)$/.exec(name);
      if (!sm) return null;
      name = `@jsr/${sm[1]}__${sm[2]}`;
    }
  }
  return { name, version, sub: jsr && name === "ulid" ? "" : sub };
}

export const STD_HTTP_URL = /^https:\/\/deno\.land\/std(@[^/]+)?\/http\/(server|mod)\.ts$/;

/** What an https import maps to on Workers: an npm package, or a node: built-in. */
export type UrlSpecifierTarget =
  | { kind: "npm"; name: string; version: string; sub: string }
  | { kind: "node"; specifier: string };

/**
 * A small, vetted list of URL imports that have a real npm or node equivalent: zod and hono from
 * deno.land/x, std path, and any esm.sh package (esm.sh serves npm packages under their own name and version).
 * Everything else returns null and is flagged for manual review.
 */
export function parseUrlSpecifier(url: string): UrlSpecifierTarget | null {
  let m = /^https:\/\/deno\.land\/x\/(zod|hono)@v?([0-9][^/]*)\/(.*)$/.exec(url);
  if (m) {
    const name = m[1]!;
    const version = m[2]!;
    const rest = m[3]!;
    if (/^(mod|index)\.ts$/.test(rest)) return { kind: "npm", name, version, sub: "" };
    const mw = /^(?:middleware|helper)\/([a-z0-9-]+)\/index\.ts$/.exec(rest);
    if (name === "hono" && mw) return { kind: "npm", name, version, sub: `/${mw[1]}` };
    return null;
  }
  m = /^https:\/\/deno\.land\/x\/(zod|hono)\/(.*)$/.exec(url);
  if (m && /^(mod|index)\.ts$/.test(m[2]!)) return { kind: "npm", name: m[1]!, version: "*", sub: "" };
  if (/^https:\/\/deno\.land\/std(@[^/]+)?\/path\/(mod|posix)\.ts$/.test(url)) {
    return { kind: "node", specifier: "node:path" };
  }
  m = /^https:\/\/esm\.sh\/(?:v\d+\/)?((?:@[^/@]+\/)?[^/@?]+)(?:@([^/?]+))?(\/[^?]*)?(?:\?.*)?$/.exec(url);
  if (m) {
    const sub = (m[3] ?? "").replace(/\/(index|mod)\.(js|mjs|ts)$/, "").replace(/\.(js|mjs)$/, "");
    return { kind: "npm", name: m[1]!, version: m[2] ?? "*", sub };
  }
  return null;
}

export function isStdHttpServerSpecifier(resolved: string): boolean {
  return STD_HTTP_URL.test(resolved) || /^jsr:@std\/http(@[^/]+)?(\/server)?$/.test(resolved);
}

export type StdServeKind = "serve" | "listenAndServe";

export interface StdServeBindings {
  /** Local identifier name to kind. */
  names: Map<string, StdServeKind>;
  /** Local namespace import names (import * as http). */
  namespaces: Set<string>;
  /** Import declarations that carry a std http binding. */
  decls: ts.ImportDeclaration[];
}

export function findStdServeBindings(sf: ts.SourceFile, importMap: Record<string, string>): StdServeBindings {
  const out: StdServeBindings = { names: new Map(), namespaces: new Set(), decls: [] };
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const resolved = resolveImportMapSpecifier(stmt.moduleSpecifier.text, importMap);
    if (!isStdHttpServerSpecifier(resolved)) continue;
    const nb = stmt.importClause?.namedBindings;
    if (!nb) continue;
    let hit = false;
    if (ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (imported === "serve" || imported === "listenAndServe") {
          out.names.set(el.name.text, imported);
          hit = true;
        }
      }
    } else if (ts.isNamespaceImport(nb)) {
      out.namespaces.add(nb.name.text);
      hit = true;
    }
    if (hit) out.decls.push(stmt);
  }
  return out;
}

/** "serve" or "listenAndServe" when the call is a std http server call, else null. */
export function stdServeCallKind(call: ts.CallExpression, std: StdServeBindings): StdServeKind | null {
  const c = call.expression;
  if (ts.isIdentifier(c)) return std.names.get(c.text) ?? null;
  if (
    ts.isPropertyAccessExpression(c) &&
    ts.isIdentifier(c.expression) &&
    std.namespaces.has(c.expression.text) &&
    (c.name.text === "serve" || c.name.text === "listenAndServe")
  ) {
    return c.name.text;
  }
  return null;
}

export function isDenoMemberCall(node: ts.Node, member: string): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "Deno" &&
    node.expression.name.text === member
  );
}

export function unwrapExpr(expr: ts.Expression): ts.Expression {
  let e = expr;
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isTypeAssertionExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

export type ServeHandlerSpec =
  | {
      kind: "fn";
      node: ts.Node;
      params: readonly ts.ParameterDeclaration[];
      body: ts.ConciseBody;
      isAsync: boolean;
    }
  | { kind: "expr"; expr: ts.Expression };

export interface ServeSite {
  handler: ServeHandlerSpec | null;
  options: ts.ObjectLiteralExpression | null;
  /** The argument node the handler came from (for text copies). */
  handlerNode: ts.Node | null;
  reason?: string;
}

function specFromExpr(expr: ts.Expression): ServeHandlerSpec {
  const e = unwrapExpr(expr);
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
    return {
      kind: "fn",
      node: e,
      params: e.parameters,
      body: e.body,
      isAsync: Boolean(e.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)),
    };
  }
  return { kind: "expr", expr: e };
}

function propName(p: ts.ObjectLiteralElementLike): string | null {
  if (!p.name) return null;
  if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) return p.name.text;
  return null;
}

function isHandlerLike(a: ts.Expression): boolean {
  const e = unwrapExpr(a);
  return (
    ts.isArrowFunction(e) ||
    ts.isFunctionExpression(e) ||
    ts.isIdentifier(e) ||
    ts.isPropertyAccessExpression(e) ||
    ts.isCallExpression(e)
  );
}

export function parseServeCall(call: ts.CallExpression, flavor: "deno" | StdServeKind): ServeSite {
  const args = call.arguments;
  const none = (reason: string): ServeSite => ({ handler: null, options: null, handlerNode: null, reason });
  if (flavor === "deno") {
    if (args.length === 0) return none("Deno.serve was called without a handler");
    if (args.length >= 2) {
      const optArg = unwrapExpr(args[0]!);
      const options = ts.isObjectLiteralExpression(optArg) ? optArg : null;
      return { handler: specFromExpr(args[1]!), options, handlerNode: args[1]!, reason: undefined };
    }
    const a0 = unwrapExpr(args[0]!);
    if (ts.isObjectLiteralExpression(a0)) {
      for (const p of a0.properties) {
        if (propName(p) !== "handler") continue;
        if (ts.isPropertyAssignment(p)) {
          return { handler: specFromExpr(p.initializer), options: a0, handlerNode: p.initializer };
        }
        if (ts.isShorthandPropertyAssignment(p)) {
          return { handler: { kind: "expr", expr: p.name }, options: a0, handlerNode: p.name };
        }
        if (ts.isMethodDeclaration(p)) {
          return {
            handler: {
              kind: "fn",
              node: p,
              params: p.parameters,
              body: p.body ?? ts.factory.createBlock([]),
              isAsync: Boolean(p.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)),
            },
            options: a0,
            handlerNode: p,
          };
        }
      }
      return { ...none("Deno.serve options have no handler"), options: a0 };
    }
    return { handler: specFromExpr(args[0]!), options: null, handlerNode: args[0]! };
  }
  // std http serve(handler, options?) and listenAndServe(addr, handler)
  let options: ts.ObjectLiteralExpression | null = null;
  for (const a of args) {
    const u = unwrapExpr(a);
    if (ts.isObjectLiteralExpression(u)) {
      options = u;
      break;
    }
  }
  const candidates = [...args].filter((a) => isHandlerLike(a));
  const pick = flavor === "serve" ? candidates[0] : candidates[candidates.length - 1];
  const pickIsFirstOfListen = flavor === "listenAndServe" && args.length < 2;
  if (!pick || pickIsFirstOfListen) {
    return { ...none("std http serve was called without a request handler (legacy async iterator form)"), options };
  }
  return { handler: specFromExpr(pick), options, handlerNode: pick };
}

/** Option keys other than port, hostname and handler, in source order. */
export function unsupportedServeOptionKeys(options: ts.ObjectLiteralExpression | null): string[] {
  if (!options) return [];
  const keys: string[] = [];
  for (const p of options.properties) {
    const n = propName(p);
    if (n === null) {
      keys.push("(computed)");
      continue;
    }
    if (n === "port" || n === "hostname" || n === "handler") continue;
    keys.push(n);
  }
  return keys;
}

export function oneLine(text: string, max = 280): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

// ---------------------------------------------------------------- cron

export type CronSchedule = { ok: true; schedule: string } | { ok: false; reason: string };

function cronField(init: ts.Expression | undefined, sf: ts.SourceFile): string | null {
  if (!init) return "*";
  const e = unwrapExpr(init);
  if (ts.isNumericLiteral(e)) return e.text;
  if (!ts.isObjectLiteralExpression(e)) return null;
  let exact: string | null = null;
  let start: string | null = null;
  let end: string | null = null;
  let every: string | null = null;
  for (const p of e.properties) {
    if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) return null;
    const v = unwrapExpr(p.initializer);
    switch (p.name.text) {
      case "exact":
        if (ts.isNumericLiteral(v)) exact = v.text;
        else if (ts.isArrayLiteralExpression(v) && v.elements.every((x) => ts.isNumericLiteral(x))) {
          exact = v.elements.map((x) => (x as ts.NumericLiteral).text).join(",");
        } else return null;
        break;
      case "start":
        if (!ts.isNumericLiteral(v)) return null;
        start = v.text;
        break;
      case "end":
        if (!ts.isNumericLiteral(v)) return null;
        end = v.text;
        break;
      case "every":
        if (!ts.isNumericLiteral(v)) return null;
        every = v.text;
        break;
      default:
        return null;
    }
  }
  void sf;
  if (exact !== null) return start || end || every ? null : exact;
  if (start !== null || end !== null) {
    if (start === null || end === null) return null;
    return every ? `${start}-${end}/${every}` : `${start}-${end}`;
  }
  if (every !== null) return `*/${every}`;
  return null;
}

function constStringInitializer(name: string, sf: ts.SourceFile): ts.Expression | null {
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const d of stmt.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return d.initializer;
    }
  }
  return null;
}

export function resolveStringExpr(expr: ts.Expression | undefined, sf: ts.SourceFile): string | null {
  if (!expr) return null;
  const e = unwrapExpr(expr);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isIdentifier(e)) {
    const init = constStringInitializer(e.text, sf);
    if (init) {
      const u = unwrapExpr(init);
      if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text;
    }
  }
  return null;
}

export function resolveCronSchedule(expr: ts.Expression | undefined, sf: ts.SourceFile): CronSchedule {
  if (!expr) return { ok: false, reason: "no schedule argument" };
  const str = resolveStringExpr(expr, sf);
  if (str !== null) return { ok: true, schedule: str };
  const e = unwrapExpr(expr);
  if (ts.isObjectLiteralExpression(e)) {
    const fields: Record<string, ts.Expression | undefined> = {};
    for (const p of e.properties) {
      if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) {
        return { ok: false, reason: "the object schedule uses a form that is not a plain literal" };
      }
      fields[p.name.text] = p.initializer;
    }
    const allowed = new Set(["minute", "hour", "dayOfMonth", "month", "dayOfWeek"]);
    if (Object.keys(fields).some((k) => !allowed.has(k))) {
      return { ok: false, reason: "the object schedule has an unknown field" };
    }
    const parts: string[] = [];
    for (const k of ["minute", "hour", "dayOfMonth", "month", "dayOfWeek"]) {
      const f = cronField(fields[k], sf);
      if (f === null) return { ok: false, reason: `the object schedule field ${k} could not be converted exactly` };
      parts.push(f);
    }
    return { ok: true, schedule: parts.join(" ") };
  }
  return { ok: false, reason: "the schedule is not a string literal, a constant or a plain object" };
}

export interface CronCallParts {
  name: ts.Expression | undefined;
  schedule: ts.Expression | undefined;
  options: ts.Expression | undefined;
  handler: ts.Expression | undefined;
}

/** Deno.cron(name, schedule, [options], handler). */
export function parseCronCall(call: ts.CallExpression): CronCallParts {
  const a = call.arguments;
  if (a.length >= 4) return { name: a[0], schedule: a[1], options: a[2], handler: a[3] };
  if (a.length === 3) return { name: a[0], schedule: a[1], options: undefined, handler: a[2] };
  return { name: a[0], schedule: a[1], options: undefined, handler: undefined };
}

// ---------------------------------------------------------------- scopes

export function isFunctionLikeNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function addBindingNames(name: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) {
    into.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) addBindingNames(el.name, into);
  }
}

function declaredInStatements(stmts: readonly ts.Statement[], into: Set<string>): void {
  for (const s of stmts) {
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) addBindingNames(d.name, into);
    } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) {
      into.add(s.name.text);
    }
  }
}

/** Names declared in function scopes and blocks between the node and the module scope. */
export function enclosingLocalNames(node: ts.Node): Set<string> {
  const locals = new Set<string>();
  for (let p: ts.Node | undefined = node.parent; p && !ts.isSourceFile(p); p = p.parent) {
    if (isFunctionLikeNode(p)) {
      for (const prm of (p as ts.FunctionLikeDeclaration).parameters) addBindingNames(prm.name, locals);
    }
    if (ts.isBlock(p)) declaredInStatements(p.statements, locals);
    if (ts.isCatchClause(p) && p.variableDeclaration) addBindingNames(p.variableDeclaration.name, locals);
    if (
      (ts.isForStatement(p) || ts.isForOfStatement(p) || ts.isForInStatement(p)) &&
      p.initializer &&
      ts.isVariableDeclarationList(p.initializer)
    ) {
      for (const d of p.initializer.declarations) addBindingNames(d.name, locals);
    }
  }
  return locals;
}

/** Identifiers in the subtree that match one of the enclosing local names. */
export function referencedLocals(root: ts.Node, locals: Set<string>): string[] {
  const found = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && locals.has(n.text)) {
      const p = n.parent;
      const isPropName =
        p && ((ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n));
      if (!isPropName) found.add(n.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return [...found];
}
