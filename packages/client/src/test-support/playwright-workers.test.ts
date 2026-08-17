// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

/**
 * How many workers the e2e suite gets on CI.
 *
 * Playwright silently pins itself to **one** worker whenever `CI` is set, and for as long as this
 * config said nothing about workers that default stood: 222 tests ran end to end, 18m45s, while
 * the same files finish in 2.4 minutes across several workers on a developer machine. Nothing
 * failed and no output mentioned it — the suite simply took seven times longer than it needed to,
 * which is the kind of cost that survives indefinitely because it looks like the price of e2e.
 *
 * Read through a fresh import per case, because the value is computed from `process.env.CI` when
 * the module is evaluated: a plain second import would return the first result from the cache.
 * `resetModules` rather than a cache-busting query, which vite refuses as a variable dynamic
 * import ("Unknown variable dynamic import").
 */
async function workersWhen(ci: string | undefined): Promise<number | string | undefined> {
  const previous = process.env.CI;
  if (ci === undefined) delete process.env.CI;
  else process.env.CI = ci;
  vi.resetModules();
  try {
    const mod = await import("../../playwright.config.js");
    return (mod.default as { workers?: number | string }).workers;
  } finally {
    if (previous === undefined) delete process.env.CI;
    else process.env.CI = previous;
  }
}

describe("e2e workers", () => {
  it("is more than one on CI, which is where Playwright would have pinned it", async () => {
    const workers = await workersWhen("true");
    expect(workers, "CI must not fall back to Playwright's single-worker default").not.toBeUndefined();
    expect(Number(workers)).toBeGreaterThan(1);
  });

  it("leaves local runs on Playwright's own default", async () => {
    // `undefined` is not laziness: half the cores is what every developer run has used, and
    // hard-coding CI's number here would slow down the machines that are not the problem.
    await expect(workersWhen(undefined)).resolves.toBeUndefined();
  });
});
