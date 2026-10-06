import { describe, expect, it } from "vitest";
import { codexTitleText, isCodexInternalContext } from "./codex-title.js";

describe("Codex title text", () => {
  it("uses the task objective when the turn is an internal goal continuation", () => {
    const raw = '<codex_internal_context source="goal">Continue working.<objective>修复配置面板</objective>Budget: unlimited.</codex_internal_context>';
    expect(codexTitleText(raw)).toBe("修复配置面板");
  });

  it("prefers a real request following the envelope over its objective", () => {
    const raw = '<codex_internal_context source="goal"><objective>the earlier task</objective></codex_internal_context>\nfix the current bug';
    expect(codexTitleText(raw)?.trim()).toBe("fix the current bug");
  });

  it("keeps a quoted envelope close inside the user objective", () => {
    const raw = '<codex_internal_context source="goal">Continue working.<objective>Fix </codex_internal_context> parsing</objective>Budget: unlimited.</codex_internal_context>';
    expect(codexTitleText(raw)).toBe("Fix </codex_internal_context> parsing");
    expect(codexTitleText(`${raw}\nfix the current bug`)?.trim()).toBe("fix the current bug");
  });

  it("keeps a quoted objective close inside the user objective", () => {
    const raw = '<codex_internal_context source="goal">Continue working.<objective>Fix "</objective>" parsing</objective>Budget: unlimited.</codex_internal_context>';
    expect(codexTitleText(raw)).toBe('Fix "</objective>" parsing');
    expect(codexTitleText(`${raw}\nfix the current bug`)?.trim()).toBe("fix the current bug");
    expect(codexTitleText(`${raw}\n${raw}`)).toBe('Fix "</objective>" parsing');
  });

  it("skips consecutive control envelopes and empty objectives", () => {
    const control = '<codex_internal_context source="goal"><objective> </objective></codex_internal_context>';
    expect(codexTitleText(`${control}\n${control}`)).toBeUndefined();
    expect(codexTitleText(`${control}\n${control}\nmy actual request`)?.trim()).toBe("my actual request");
  });

  it("recognizes truncated cached envelopes without guessing a title from their control text", () => {
    const truncated = '<codex_internal_context source="goal">Continue working';
    expect(isCodexInternalContext(truncated)).toBe(true);
    expect(codexTitleText(truncated)).toBeUndefined();
  });

  it("leaves quoted markers and unrelated tags alone", () => {
    for (const raw of [
      'Explain <codex_internal_context source="goal"> wrappers',
      "<codex_internal_contextual>is a tag in my document",
      "<objective>fix my markup</objective>",
    ]) {
      expect(isCodexInternalContext(raw)).toBe(false);
      expect(codexTitleText(raw)).toBe(raw);
    }
  });
});
