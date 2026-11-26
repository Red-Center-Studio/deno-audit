import type { CostEstimate, CostUsageInput } from "./types.js";

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

export function calculateCostComparison(input: CostUsageInput): CostEstimate {
  const requests = Math.max(0, input.monthlyRequests);
  const egressGb = Math.max(0, input.egressGb);
  const kvReadsMillions = Math.max(0, input.kvReadsMillions);
  const kvWritesMillions = Math.max(0, input.kvWritesMillions);
  const storageGb = Math.max(0, input.storageGb);

  // Deno Deploy Pro baseline ($20/mo includes 5M requests, 100 GiB egress, 5 GiB KV storage)
  // Plus overage estimates: $2/1M req, $0.30/GiB egress, $0.20/1M reads, $1.00/1M writes, $0.75/GiB storage
  const denoBase = requests <= 100_000 && !input.usesDurableObjectKv ? 0 : 20;
  const denoReqOverage = Math.max(0, (requests - 5_000_000) / 1_000_000) * 2.0;
  const denoEgressOverage = Math.max(0, egressGb - 100) * 0.3;
  const denoKvReads = Math.max(0, kvReadsMillions - 1) * 0.2;
  const denoKvWrites = Math.max(0, kvWritesMillions - 0.5) * 1.0;
  const denoStorageOverage = Math.max(0, storageGb - 5) * 0.75;

  const denoComputeAndRequestsUsd = roundUsd(denoBase + denoReqOverage);
  const denoEgressAndKvUsd = roundUsd(
    denoEgressOverage + denoKvReads + denoKvWrites + denoStorageOverage
  );
  const denoDeployMonthlyUsd = roundUsd(denoComputeAndRequestsUsd + denoEgressAndKvUsd);

  // Cloudflare Workers Paid ($5/mo includes 10M requests, zero egress fees on standard responses)
  // Workers overage: $0.30/1M requests beyond 10M
  const cfBase = 5;
  const cfReqOverage = Math.max(0, (requests - 10_000_000) / 1_000_000) * 0.3;
  const cfWorkersUsd = roundUsd(cfBase + cfReqOverage);

  // Storage pricing:
  // - SQLite Durable Objects: included 1M req & 400K GB-s, then $0.15/1M req, $0.001/1M rows read, $1.00/1M rows written, $0.20/GB-mo
  // - Workers KV: included 10M reads, 1M writes, 1 GB; overage $0.50/1M reads, $5.00/1M writes, $0.50/GB
  let cfKvOrDoUsd = 0;
  if (input.usesDurableObjectKv) {
    const doRequestsM = Math.max(0, kvReadsMillions + kvWritesMillions - 1) * 0.15;
    const doRowsRead = kvReadsMillions * 0.001;
    const doRowsWritten = Math.max(0, kvWritesMillions - 0.05) * 1.0;
    const doStorage = Math.max(0, storageGb - 5) * 0.2;
    cfKvOrDoUsd = roundUsd(doRequestsM + doRowsRead + doRowsWritten + doStorage);
  } else {
    const kvReadOverage = Math.max(0, kvReadsMillions - 10) * 0.5;
    const kvWriteOverage = Math.max(0, kvWritesMillions - 1) * 5.0;
    const kvStorageOverage = Math.max(0, storageGb - 1) * 0.5;
    cfKvOrDoUsd = roundUsd(kvReadOverage + kvWriteOverage + kvStorageOverage);
  }

  const cloudflareMonthlyUsd = roundUsd(cfWorkersUsd + cfKvOrDoUsd);
  const monthlySavingsUsd = roundUsd(denoDeployMonthlyUsd - cloudflareMonthlyUsd);
  const annualSavingsUsd = roundUsd(monthlySavingsUsd * 12);

  return {
    usage: {
      monthlyRequests: requests,
      egressGb,
      kvReadsMillions,
      kvWritesMillions,
      storageGb,
      usesDurableObjectKv: input.usesDurableObjectKv,
    },
    denoDeployMonthlyUsd,
    cloudflareMonthlyUsd,
    monthlySavingsUsd,
    annualSavingsUsd,
    breakdown: {
      denoComputeAndRequestsUsd,
      denoEgressAndKvUsd,
      cfWorkersUsd,
      cfKvOrDoUsd,
    },
    assumptionsNote:
      "Comparison uses Deno Deploy Pro ($20/mo base) vs Cloudflare Workers Paid ($5/mo base, zero standard egress fees) with SQLite Durable Objects or Workers KV.",
  };
}
