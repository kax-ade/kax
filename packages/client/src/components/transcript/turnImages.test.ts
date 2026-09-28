import { describe, expect, it } from "vitest";
import { imagesOfParts, splitAttachmentImages } from "./turnImages.js";

const call = (toolName: string, args: unknown, result: unknown, isError = false) => ({
  type: "tool-call",
  toolCallId: `c-${toolName}`,
  toolName,
  argsText: JSON.stringify(args),
  result,
  isError,
});

const PNG_B64 = "iVBORw0KGgo=";

describe("imagesOfParts", () => {
  it("counts a Write of an image file once it has come back", () => {
    expect(imagesOfParts([call("Write", { file_path: "/work/out/chart.png" }, "ok")])).toEqual([
      { kind: "file", key: "file:/work/out/chart.png", path: "/work/out/chart.png", name: "chart.png" },
    ]);
  });

  it.each([
    ["a Write of a text file", call("Write", { file_path: "/work/a.ts" }, "ok")],
    ["a Write still in flight", call("Write", { file_path: "/work/a.png" }, undefined)],
    ["a Write that failed", call("Write", { file_path: "/work/a.png" }, "EACCES", true)],
    ["a generation that saved nothing", call("image_generation", { prompt: "x" }, "")],
    ["a plain text result", call("Bash", { command: "ls" }, "a.png\nb.png")],
    ["a block claiming text/html", call("mcp__x__y", {}, { content: [{ type: "image", data: PNG_B64, mimeType: "text/html" }] })],
    ["a text message", { type: "text", text: "![](/a.png)" }],
  ])("ignores %s", (_label, part) => {
    expect(imagesOfParts([part])).toEqual([]);
  });

  it("reads a Codex generation's saved path, which the adapter forwards instead of the bytes", () => {
    const path = "/home/me/.codex/generated_images/s1/ig_1.png";
    expect(imagesOfParts([call("image_generation", { prompt: "sprite" }, path)])).toEqual([
      { kind: "file", key: `file:${path}`, path, name: "ig_1.png" },
    ]);
  });

  it("reads a Windows path's file name", () => {
    const [image] = imagesOfParts([call("Write", { file_path: "C:\\work\\shot.webp" }, "ok")]);
    expect(image).toMatchObject({ kind: "file", name: "shot.webp" });
  });

  it("reads a Claude image block from the JSON string the normalizer stringified the result into", () => {
    const result = JSON.stringify([
      { type: "text", text: "screenshot" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
    ]);
    expect(imagesOfParts([call("mcp__browser__screenshot", {}, result)])).toEqual([
      { kind: "inline", key: "inline:c-mcp__browser__screenshot:1", mime: "image/png", base64: PNG_B64, name: "mcp__browser__screenshot #1" },
    ]);
  });

  it("reads an MCP image block from a result object", () => {
    const [image] = imagesOfParts([call("mcp__x__y", {}, { content: [{ type: "image", data: PNG_B64, mimeType: "image/jpeg" }] })]);
    expect(image).toMatchObject({ kind: "inline", mime: "image/jpeg", base64: PNG_B64 });
  });

  it("counts the same file written twice once", () => {
    const parts = [call("Write", { file_path: "/a.png" }, "ok"), call("Write", { file_path: "/a.png" }, "ok")];
    expect(imagesOfParts(parts)).toHaveLength(1);
  });
});

describe("splitAttachmentImages", () => {
  it("splits staged image paths off the end of a message", () => {
    const text = "look at this\n\n/work/.cadre/attachments/shot-1.png\n/work/.cadre/attachments/shot-2.jpg";
    expect(splitAttachmentImages(text)).toEqual({
      text: "look at this",
      paths: ["/work/.cadre/attachments/shot-1.png", "/work/.cadre/attachments/shot-2.jpg"],
    });
  });

  it("splits a Windows staged path, and a message that is only an attachment", () => {
    expect(splitAttachmentImages("C:\\work\\.cadre\\attachments\\a.png")).toEqual({
      text: "",
      paths: ["C:\\work\\.cadre\\attachments\\a.png"],
    });
  });

  it("finds images anywhere in the staged block, and keeps the other attachments as text", () => {
    const text = "notes\n\n/w/.cadre/attachments/a.png\n/w/.cadre/attachments/spec.pdf\n/w/.cadre/attachments/b.jpg";
    expect(splitAttachmentImages(text)).toEqual({
      text: "notes\n\n/w/.cadre/attachments/spec.pdf",
      paths: ["/w/.cadre/attachments/a.png", "/w/.cadre/attachments/b.jpg"],
    });
  });

  it.each([
    ["a path somewhere else", "see\n\n/tmp/a.png"],
    ["a staged file that is not an image", "see\n\n/work/.cadre/attachments/notes.pdf"],
    ["a path inside a sentence", "compare /work/.cadre/attachments/a.png with the old one"],
  ])("leaves %s as text", (_label, text) => {
    expect(splitAttachmentImages(text)).toEqual({ text, paths: [] });
  });
});
