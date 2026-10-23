import { describe, it, expect } from "vitest";
import type { ClientCommandMsg } from "@cadre/protocol";
import { encodeFrame, decodeClientFrame, decodeDaemonFrame } from "./frame.js";

describe("frame codec", () => {
  it("round-trips a client command", () => {
    // `mentions` and `queueWhenBusy` are stated because the codec's own schema defaults them: this
    // fixture is compared against the *decoded* value, so it has to be the decoded shape.
    const cmd: ClientCommandMsg = {
      type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1",
      mentions: [], queueWhenBusy: false, steer: false,
    };
    const decoded = decodeClientFrame(encodeFrame(cmd));
    expect(decoded).toEqual(cmd);
  });

  it("round-trips a daemon event", () => {
    const event = {
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z",
      event: { kind: "assistant_text", data: { text: "hi" } },
    } as const;
    const decoded = decodeDaemonFrame(encodeFrame(event));
    expect(decoded).toEqual(event);
  });

  it("returns null on invalid JSON", () => {
    expect(decodeClientFrame("{not json")).toBeNull();
    expect(decodeDaemonFrame("")).toBeNull();
  });

  it("returns null on schema-invalid payloads", () => {
    expect(decodeClientFrame(JSON.stringify({ type: "nope" }))).toBeNull();
    expect(decodeDaemonFrame(JSON.stringify({ type: "session.event", sessionId: "s" }))).toBeNull();
  });

  /**
   * The one place the transport used to make a whole roster disappear without a word.
   *
   * `onText` is `const event = decodeDaemonFrame(raw); if (!event) return;` -- so a roster the strict
   * schema refused was not a plugin that failed to render, it was *every* plugin on the machine
   * vanishing from the Store (`packages/transport/src/client.ts`). Measured, not assumed. This is
   * the codec's half of that fix: the frame decodes, the entries around the bad one survive, and the
   * one that did not is named in the result.
   */
  it("keeps a roster whose entry carries a contribution kind this build does not know", () => {
    const manifest = (id: string, contributions: unknown[]) => ({
      id, name: id, version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions,
    });
    const raw = JSON.stringify({
      type: "machine.plugins.result",
      machineId: "m-1",
      plugins: [
        { manifest: manifest("cadre.good", [{ kind: "editor", id: "g.e", title: "G", entry: "frame/g.html", scope: { min: "app", max: "app" } }]), enabled: true },
        { manifest: manifest("cadre.future", [{ kind: "timeline", id: "f.t", title: "F" }]), enabled: true },
        { manifest: manifest("cadre.also-good", [{ kind: "widget", id: "a.w", title: "A", entry: "frame/a.html", scope: { min: "app", max: "app" } }]), enabled: true },
      ],
    });

    const decoded = decodeDaemonFrame(raw);
    expect(decoded?.type).toBe("machine.plugins.result");
    const roster = decoded as { plugins: { manifest: { id: string } }[]; unreadable: { pluginId?: string; reason: string }[] };
    // Two of three, not none -- which is what this answered before the tolerant read landed.
    expect(roster.plugins.map((plugin) => plugin.manifest.id)).toEqual(["cadre.good", "cadre.also-good"]);
    expect(roster.unreadable).toEqual([{ pluginId: "cadre.future", name: "cadre.future", reason: "unknown-contribution" }]);
  });

  it("still answers null for an envelope that is not a roster", () => {
    // The repair is of a roster's *entries*, never of the frame boundary: a frame that does not
    // decode is still dropped rather than guessed at.
    expect(decodeDaemonFrame(JSON.stringify({ type: "machine.plugins.result", machineId: "m-1" }))).toBeNull();
    expect(decodeDaemonFrame(JSON.stringify({ type: "session.event", sessionId: "s-1", seq: 0 }))).toBeNull();
  });
});
