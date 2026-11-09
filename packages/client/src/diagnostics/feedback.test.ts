import { describe, expect, it } from "vitest";
import { feedbackBytes, feedbackDimensions, feedbackPicture, feedbackText, FEEDBACK_IMAGE_LIMIT } from "./feedback.js";

describe("feedback reports", () => {
  it("redacts every selected text section and excludes unselected diagnostics", () => {
    const title = "Problem at /srv/private/alice/project";
    const description = "password=short-secret https://example.com/?code=private-value";
    const text = feedbackText(title, description, "Authorization: Bearer fixture-token", "/srv/private/alice");
    expect(text).toContain("~/project");
    for (const secret of ["short-secret", "private-value", "fixture-token", "/srv/private/alice"]) expect(text).not.toContain(secret);
    expect(feedbackText("title", "body")).not.toContain("Diagnostics");
  });
  it("exports precisely the frozen preview and selected picture without source filename", () => {
    const picture = { dataUrl: "data:image/png;base64,aGVsbG8=", width: 1, height: 1 };
    const report = JSON.parse(new TextDecoder().decode(feedbackBytes("reviewed text", picture)));
    expect(report).toEqual({ format: "cadre-feedback/v1", text: "reviewed text", screenshot: picture });
    expect(JSON.parse(new TextDecoder().decode(feedbackBytes("without image", null))).screenshot).toBeNull();
  });
  it("bounds declared dimensions before image decoding, including compressed large rasters", () => {
    const png = new Uint8Array(24); png.set([137, 80, 78, 71], 0); png.set([73, 72, 68, 82], 12);
    const view = new DataView(png.buffer); view.setUint32(16, 4000); view.setUint32(20, 4000);
    expect(feedbackDimensions(png)).toEqual({ width: 4000, height: 4000 });
    view.setUint32(20, 4001); expect(() => feedbackDimensions(png)).toThrow("invalid-image");
    expect(() => feedbackDimensions(new Uint8Array([255, 216, 255, 224, 0, 1]))).toThrow("invalid-image");
    const jpeg = new Uint8Array([255, 216, 255, 192, 0, 8, 8, 0, 10, 0, 20, 3]);
    expect(feedbackDimensions(jpeg)).toEqual({ width: 20, height: 10 });
    for (const kind of ["VP8X", "VP8 ", "VP8L"]) {
      const webp = new Uint8Array(30); webp.set(new TextEncoder().encode("RIFF"), 0); webp.set(new TextEncoder().encode("WEBP"), 8); webp.set(new TextEncoder().encode(kind), 12);
      if (kind === "VP8X") { webp[24] = 19; webp[27] = 9; }
      else if (kind === "VP8 ") { webp.set([157, 1, 42, 20, 0, 10, 0], 23); }
      else { webp.set([47, 19, 64, 2, 0], 20); }
      expect(feedbackDimensions(webp)).toEqual({ width: 20, height: 10 });
    }
  });
  it("refuses unsupported, empty and oversized input before decoding", async () => {
    for (const file of [new File(["<svg/>"], "private.svg", { type: "image/svg+xml" }), new File([], "empty.png", { type: "image/png" }), new File([new Uint8Array(FEEDBACK_IMAGE_LIMIT + 1)], "large.png", { type: "image/png" })]) {
      await expect(feedbackPicture(file)).rejects.toThrow("invalid-image");
    }
  });
});
