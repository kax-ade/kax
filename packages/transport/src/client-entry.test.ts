import { describe, it, expect } from "vitest";
import { TransportClient, encodeFrame, decodeDaemonFrame } from "./client-entry.js";

describe("client-entry (browser-safe surface)", () => {
  it("exports TransportClient and frame codecs", () => {
    expect(typeof TransportClient).toBe("function");
    expect(typeof encodeFrame).toBe("function");
    expect(typeof decodeDaemonFrame).toBe("function");
  });

  it("round-trips a daemon frame", () => {
    const frame = encodeFrame({ type: "session.list.result", sessions: [] });
    expect(decodeDaemonFrame(frame)).toEqual({ type: "session.list.result", sessions: [] });
  });
});
