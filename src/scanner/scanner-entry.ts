/**
 * Scanner-only entry point. Imports nothing from the codemod, so a bundler that starts here ships
 * only the static readiness scan (used by the public @redcenterstudio/deno-audit CLI).
 */
export { scanProject as scanProjectBase, parseDenoConfig, stripJsoncComments, FRESH_UNSUPPORTED_MESSAGE } from "./scanner.js";
export { partitionProject } from "./partition.js";
export type { ExcludedFile, ProjectFile, ScanReport, Finding } from "./types.js";
