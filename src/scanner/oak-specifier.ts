export function isOakSpecifier(spec: string, importMap: Record<string, string>): boolean {
  const mapped = importMap[spec] ?? spec;
  const test = (s: string): boolean =>
    s === "oak" ||
    s === "@oak/oak" ||
    s === "@oakserver/oak" ||
    s.startsWith("jsr:@oak/oak") ||
    s.startsWith("npm:@oakserver/oak") ||
    s.startsWith("@oak/oak/") ||
    s.includes("deno.land/x/oak");
  return test(spec) || test(mapped);
}
