# @redcenterstudio/deno-audit

A free, MIT-licensed command line scan that tells you how ready a Deno Deploy project is to move to Cloudflare Workers. It reads your project folder on your own machine and prints a report. Your code is never uploaded.

Deno Deploy (classic) is scheduled to sunset in April 2027. This tool helps you see what stands between your app and a Workers deploy before you plan the move.

## Usage

```sh
npx @redcenterstudio/deno-audit <dir>
npx @redcenterstudio/deno-audit <dir> --json
```

Use `.` for the current folder. Node 20 or newer is required. `--json` prints the same findings as JSON (the readiness score is marked with `scoreIsStaticEstimate: true`).

## What it checks

- Deno APIs that Workers does not provide: `Deno.serve`, `Deno.env`, file system calls, top-level mutable state that is lost between isolates.
- Oak routers and middleware, and how many routes it finds.
- `Deno.cron` schedules.
- Deno KV usage: `openKv`, `atomic`, versionstamps, `expireIn`, `KvU64`, `list`. It rates the consistency risk and says whether Workers KV is enough or SQLite Durable Objects are needed.
- Fresh projects, which are flagged as not supported by the automatic path.
- A readiness score from 0 to 100, a line-by-line findings table, and the files a migration would leave out (tests, tooling scripts, editor and CI settings).
- A rough monthly infrastructure cost comparison.

## Sample output

```
RED CENTER STUDIO: DENO DEPLOY & DENO.OPENKV() MIGRATION AUDIT
------------------------------------------------------------------------
Project          : kv-atomic-booking
Readiness Score  : 68/100 (static estimate, nothing was converted)
Recommended Tier : PRO (1 detected routes)
KV Risk Level    : CRITICAL -> Target: durable_objects_sqlite
------------------------------------------------------------------------
KV & CONSISTENCY AUDIT:
  openKv=3  atomic=1  versionstamp=3  expireIn=1  KvU64=2  list=1

LINE-BY-LINE FINDINGS (10):
  SEVERITY  LOCATION                  SYMBOL                  AUTO
  CRITICAL  lib/bookings.ts:27:21     kv.atomic()             YES
  WARNING   main.ts:3:7               recentBookingsCache     REVIEW
  ...
```

## What it does not do

- It does not convert your code. The score is a static estimate from a local scan: no conversion is run and no build is checked.
- It does not move your Deno KV data, create Cloudflare resources, or open pull requests.
- It does not send anything over the network.

## Next step

For a free diff preview of the converted code and the paid migration (code conversion, KV on Durable Objects, GitHub pull request), use the hosted migrator: https://deno.redcenterstudio.com

Product page: https://redcenterstudio.com/products/deno-migrator/

Guide: https://redcenterstudio.com/blog/move-deno-deploy-app-to-cloudflare-workers/

## License

MIT. Copyright (c) 2026 Red Center Studio.
