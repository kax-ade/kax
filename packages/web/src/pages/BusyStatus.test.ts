import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every page whose submit button swaps to a busy label says that label through `BusyStatus`.
 *
 * The Login test proves the region announces; this keeps the next form from forgetting one. A
 * page that writes `busy ? t(...)` (or another busy flag, such as `exporting`) into a button and renders no `<BusyStatus` fails here. A page
 * whose existing always-mounted `role="status"` region carries the busy words instead (Device)
 * counts that region.
 */
describe("busy submit buttons", () => {
  const dir = resolve(process.cwd(), "src/pages");
  const pages = readdirSync(dir).filter((name) => name.endsWith(".tsx") && !name.includes(".test."));

  it("announce their busy label on every page that has one", () => {
    const busyPages = pages.filter((name) => /\{(?:busy|exporting) \? t\(/.test(readFileSync(join(dir, name), "utf8")));
    expect(busyPages.length).toBeGreaterThanOrEqual(5);
    for (const name of busyPages) {
      const source = readFileSync(join(dir, name), "utf8");
      const inline = source.match(/role="status"[^\n]*(?:busy|exporting) \? t\(/g)?.length ?? 0;
      const labels = source.match(/\{(?:busy|exporting) \? t\(/g)?.length ?? 0;
      const regions = (source.match(/<BusyStatus /g)?.length ?? 0) + inline;
      expect(regions, `${name} has ${labels} busy button(s) but ${regions} BusyStatus region(s)`).toBe(labels);
    }
  });
});
