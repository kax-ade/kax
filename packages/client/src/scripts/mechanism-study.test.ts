// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const script = resolve(__dirname, "../../scripts/make-cadre-mechanism-study.mjs");

it("writes only the static and animated previews to the requested directory", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cadre-mechanism-study-"));
  try {
    const before = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
    expect(before.status).toBe(1);
    expect(before.stderr).toContain("<output-directory>");
    expect(readdirSync(cwd)).toEqual([]);

    execFileSync(process.execPath, [script, "reference"], { cwd });
    const out = join(cwd, "reference");
    expect(readdirSync(out).sort()).toEqual([
      "cadre-mechanism-study-animated.svg",
      "cadre-mechanism-study.svg",
    ]);
    const staticSvg = readFileSync(join(out, "cadre-mechanism-study.svg"), "utf8");
    const animated = readFileSync(join(out, "cadre-mechanism-study-animated.svg"), "utf8");
    expect(staticSvg).toContain('translate(610 512) scale(.55)');
    expect(animated.match(/<animateTransform /g)).toHaveLength(3);
    expect(animated.replace(/<animateTransform [^>]*\/>/g, "")).toBe(staticSvg);
    const repeat = spawnSync(process.execPath, [script, "reference"], { cwd, encoding: "utf8" });
    expect(repeat.status).toBe(1);
    expect(repeat.stderr).toContain("EEXIST");
    expect(readFileSync(join(out, "cadre-mechanism-study.svg"), "utf8")).toBe(staticSvg);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
