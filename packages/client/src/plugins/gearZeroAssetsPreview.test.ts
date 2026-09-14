import { expect, it } from "vitest";
import { unwrap } from "../../../../plugins/gear-zero-assets/contract.js";
import { animationLabel } from "../../../../plugins/gear-zero-assets/preview.js";

it("keeps meaningful clip names and distinguishes duplicate exporter labels", () => {
  expect([
    animationLabel("Orbital Waltz", 0),
    animationLabel("Armature|Armature|preset:biped: Run ", 1),
    animationLabel("Armature|preset:biped:Run", 2),
    animationLabel("Armature|  ", 3),
  ]).toEqual(["1 · Orbital Waltz", "2 · Run", "3 · Run", "4 · Animation"]);
});

it("shows English shared and cloud errors while preserving their codes and asset content", () => {
  for (const code of ["NETWORK", "SERVER_INVALID", "TASK_ACTIVE", "generated_asset_reuse_disabled"]) {
    try {
      unwrap({ ok: false, error: { code, message: "服务暂不可用" } });
      throw new Error("Expected a request error");
    } catch (error) {
      expect(error).toMatchObject({ code });
      expect((error as Error).message).not.toMatch(/\p{Script=Han}/u);
    }
  }
  const asset = { prompt: "森林精灵", filename: "精灵.png" };
  expect(unwrap({ ok: true, value: asset })).toBe(asset);
});

it("uses an English fallback for unknown localized errors and preserves diagnostic details", () => {
  const failure = { code: "new_cloud_error", message: "服务暂不可用" };
  expect(() => unwrap({ ok: false, error: failure })).toThrow("Asset library request failed. Please retry.");
  try { unwrap({ ok: false, error: failure }); } catch (error) {
    expect(error).toMatchObject({ code: failure.code, cause: failure });
  }
  for (const code of ["constructor", "toString", "valueOf", "__proto__"]) {
    expect(() => unwrap({ ok: false, error: { code, message: "Request rejected." } })).toThrow("Request rejected.");
  }
});
