#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { formatAuditReport, scanDirectoryWithExcluded } from "./index.js";

function main(): void {
  const args = process.argv.slice(2);
  let targetPath = ".";
  let jsonMode = false;

  for (const arg of args) {
    if (arg === "--json") {
      jsonMode = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: deno-audit [directory] [--json]");
      console.log("Local static readiness scan for Deno Deploy projects moving to Cloudflare Workers.");
      console.log("More: https://deno.redcenterstudio.com");
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      targetPath = arg;
    }
  }

  const absTarget = resolve(targetPath);
  if (!existsSync(absTarget)) {
    console.error(`Target path does not exist: ${absTarget}`);
    process.exit(1);
  }

  const { report, excludedFiles } = scanDirectoryWithExcluded(absTarget);
  if (jsonMode) {
    console.log(JSON.stringify({ ...report, excludedFiles, scoreIsStaticEstimate: true }, null, 2));
  } else {
    console.log(formatAuditReport(report, excludedFiles));
  }
}

main();
