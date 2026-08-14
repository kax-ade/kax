import { describe, expect, it } from "vitest";
import type { MachineInfo } from "@cadre/protocol";
import { pathStylesOf } from "./hostPlatform.js";

const machine = (machineId: string, pathStyle?: MachineInfo["pathStyle"]): [string, MachineInfo] => [
  machineId,
  {
    machineId,
    name: machineId,
    online: true,
    lastSeenAt: "2026-06-15T09:30:00.000Z",
    capabilities: [],
    ...(pathStyle === undefined ? {} : { pathStyle }),
  },
];

describe("pathStylesOf", () => {
  it("answers from the roster, and `undefined` for a machine that said nothing", () => {
    const styleFor = pathStylesOf([machine("m-win", "windows"), machine("m-posix", "posix"), machine("m-quiet")]);

    expect(styleFor("m-win")).toBe("windows");
    expect(styleFor("m-posix")).toBe("posix");
    // Two different silences, one answer: a machine that did not say, and a machine nobody has
    // heard of. Both mean "read the path", never "assume this client's OS" (#33).
    expect(styleFor("m-quiet")).toBeUndefined();
    expect(styleFor("m-unknown")).toBeUndefined();
  });

  /**
   * The lookup is asked about ids that have been through a `cadre://` authority, and
   * `URI.toString()` lower-cases those. Keyed by the advertised spelling, every machine with an
   * upper-case letter in its id would miss - and a miss is indistinguishable from "did not say",
   * which is how a fixed machine would quietly go back to being guessed at.
   */
  it("matches case-insensitively, as the URI authority does", () => {
    const styleFor = pathStylesOf([machine("Studio-Box", "windows")]);

    expect(styleFor("Studio-Box")).toBe("windows");
    expect(styleFor("studio-box")).toBe("windows");
  });

  it("answers for an absent roster without throwing", () => {
    expect(pathStylesOf(undefined)("m-1")).toBeUndefined();
  });
});
