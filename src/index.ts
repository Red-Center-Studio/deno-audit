import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { partitionProject, scanProjectBase, type ExcludedFile, type ProjectFile, type ScanReport } from "./scanner/scanner-entry.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".wrangler",
  ".deno",
  "coverage",
]);

const INCLUDE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|html|css|svg)$/i;

export function collectDirectoryFiles(rootDir: string): ProjectFile[] {
  const absRoot = resolve(rootDir);
  const files: ProjectFile[] = [];

  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      try {
        const stat = statSync(full);
        if (stat.isDirectory()) {
          walk(full);
        } else if (stat.size <= 2 * 1024 * 1024 && INCLUDE_EXT.test(entry)) {
          files.push({
            path: relative(absRoot, full).split(sep).join("/"),
            content: readFileSync(full, "utf8"),
          });
        }
      } catch {
        // Unreadable or vanished entry: skip it.
      }
    }
  };

  walk(absRoot);
  return files;
}

export function scanDirectory(targetDir: string): ScanReport {
  const absRoot = resolve(targetDir);
  const files = collectDirectoryFiles(absRoot);
  return scanProjectBase(partitionProject(files).kept, {
    sourceLabel: basename(absRoot),
  });
}

/** The audit plus the files the migration leaves out of the Worker (tests, tooling scripts, editor and CI settings). */
export function scanDirectoryWithExcluded(targetDir: string): { report: ScanReport; excludedFiles: ExcludedFile[] } {
  const absRoot = resolve(targetDir);
  const files = collectDirectoryFiles(absRoot);
  const { kept, excluded } = partitionProject(files);
  return {
    report: scanProjectBase(kept, { sourceLabel: basename(absRoot) }),
    excludedFiles: excluded,
  };
}

/** Plain-language lines for the excluded files, shared by the CLI text output. */
export function formatExcludedFiles(excludedFiles: readonly ExcludedFile[]): string[] {
  const lines = [`NOT PART OF THE WORKER (${excludedFiles.length}):`];
  if (excludedFiles.length === 0) {
    lines.push("  No files were left out.");
  } else {
    lines.push("  These files are not copied into the generated project, and nothing imports them:");
    for (const f of excludedFiles) lines.push(`  ${f.path} (${f.reason})`);
  }
  lines.push("");
  return lines;
}

function padRight(value: string, width: number): string {
  if (value.length >= width) return value.slice(0, width - 1) + " ";
  return value + " ".repeat(width - value.length);
}

export function formatAuditReport(report: ScanReport, excludedFiles?: readonly ExcludedFile[]): string {
  const lines: string[] = [];
  const hr = "------------------------------------------------------------------------";

  lines.push("RED CENTER STUDIO: DENO DEPLOY & DENO.OPENKV() MIGRATION AUDIT");
  lines.push(hr);
  lines.push(`Project          : ${report.sourceLabel}`);
  lines.push("Deno Deploy      : scheduled to sunset in April 2027 (Deno gives the month only)");
  lines.push(`Readiness Score  : ${report.readinessScore}/100 (static estimate, nothing was converted)`);
  lines.push(`Recommended Tier : ${report.estimatedTier.toUpperCase()} (${report.routeCount} detected routes)`);
  lines.push(`KV Risk Level    : ${report.kvAudit.riskLevel.toUpperCase()} -> Target: ${report.kvAudit.recommendedTarget}`);
  lines.push(hr);

  lines.push("KV & CONSISTENCY AUDIT:");
  lines.push(
    `  openKv=${report.kvAudit.counts.openKv}  atomic=${report.kvAudit.counts.atomic}  versionstamp=${report.kvAudit.counts.versionstamp}  expireIn=${report.kvAudit.counts.expireIn}  KvU64=${report.kvAudit.counts.kvU64}  list=${report.kvAudit.counts.list}`
  );
  lines.push(`  ${report.kvAudit.summary}`);
  if (report.kvAudit.recommendedTarget === "durable_objects_sqlite") {
    lines.push("  NOTE: Standard Workers KV is eventually consistent; SQLite Durable Objects are required.");
  }
  lines.push("");

  lines.push(`LINE-BY-LINE FINDINGS (${report.findings.length}):`);
  if (report.findings.length === 0) {
    lines.push("  No migration issues detected.");
  } else {
    lines.push(
      `  ${padRight("SEVERITY", 10)}${padRight("LOCATION", 26)}${padRight("SYMBOL", 24)}AUTO`
    );
    for (const f of report.findings) {
      const loc = `${f.file}:${f.line}:${f.column}`;
      lines.push(
        `  ${padRight(f.severity.toUpperCase(), 10)}${padRight(loc, 26)}${padRight(f.symbol, 24)}${
          f.autoMigratable ? "YES" : "REVIEW"
        }`
      );
      lines.push(`    -> ${f.message}`);
    }
  }
  lines.push("");

  if (excludedFiles) lines.push(...formatExcludedFiles(excludedFiles));

  lines.push("ESTIMATED MONTHLY INFRASTRUCTURE COST:");
  lines.push(
    `  Deno Deploy Pro : $${report.costEstimate.denoDeployMonthlyUsd.toFixed(2)}/mo`
  );
  lines.push(
    `  Cloudflare Stack: $${report.costEstimate.cloudflareMonthlyUsd.toFixed(2)}/mo (Est. savings: $${report.costEstimate.monthlySavingsUsd.toFixed(2)}/mo)`
  );
  lines.push(hr);
  lines.push("This is a local static scan. Your code never leaves this machine.");
  lines.push("The score is an estimate: no conversion is run and no build is checked.");
  lines.push("For a free diff preview and the paid migration (code conversion, KV on Durable Objects, GitHub PR):");
  lines.push("  https://deno.redcenterstudio.com");

  return lines.join("\n");
}
