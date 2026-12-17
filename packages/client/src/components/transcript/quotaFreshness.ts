import type { ProviderQuotaMsg } from "@kax/protocol";

export const QUOTA_STALE_MS = 60_000;

export function quotaIsStale(quota: ProviderQuotaMsg, now: number): boolean {
  const measured = Date.parse(quota.measuredAt);
  return !Number.isFinite(measured) || now - measured >= QUOTA_STALE_MS || measured - now > QUOTA_STALE_MS ||
    quota.windows.some((window) => window.resetsAt !== undefined && Date.parse(window.resetsAt) <= now);
}
