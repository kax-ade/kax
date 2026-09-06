import { describe, expect, it } from "vitest";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";
import { bundledAction, nodeSourceStates, samePath, selectedNodeSource } from "./nodeSource.js";

function located(path: string, version = "22.14.0") {
  return { path, version, source: "system" as const };
}

function resolution(over: Partial<NodeRuntimeResolutionMsg> = {}): NodeRuntimeResolutionMsg {
  return {
    node: null,
    configured: null,
    system: null,
    systemError: null,
    managed: null,
    managedVersion: "22.14.0",
    minimumMajor: 22,
    ...over,
  };
}

const MANAGED = "C:\\Users\\dev\\.cadre\\node\\v22.14.0\\node.exe";

describe("selectedNodeSource", () => {
  it("reads no configured path as System", () => {
    expect(selectedNodeSource(resolution({ system: located("/usr/bin/node") }), "posix")).toBe("system");
  });

  it("reads a configured path as Custom", () => {
    expect(
      selectedNodeSource(
        resolution({ configured: { path: "/opt/node20/bin/node", version: "22.14.0", error: null } }),
        "posix",
      ),
    ).toBe("custom");
  });

  /**
   * The case the whole no-protocol-change design turns on (§D6).
   *
   * `cadred` resolves configured → system → managed, so clearing the path can never *reach* the
   * bundled runtime while a system Node exists. Choosing Bundled therefore writes the managed
   * binary's own path, and this is the read that makes that round-trip.
   */
  it("reads a configured path equal to the managed one as Bundled", () => {
    const res = resolution({
      configured: { path: MANAGED, version: "22.14.0", error: null },
      managed: { ...located(MANAGED), source: "managed" },
    });
    expect(selectedNodeSource(res, "windows")).toBe("bundled");
  });

  it("compares by the machine's path rules, not the reader's", () => {
    // A Windows daemon reports `C:\...`; a person may have typed `c:/...`. One file, one selection.
    const res = resolution({
      configured: { path: "c:/users/dev/.cadre/node/v22.14.0/node.exe", version: "22.14.0", error: null },
      managed: { ...located(MANAGED), source: "managed" },
    });
    expect(selectedNodeSource(res, "windows")).toBe("bundled");
    // And on a case-sensitive machine those are two different files, so it is a custom path.
    expect(selectedNodeSource(res, "posix")).toBe("custom");
  });

  it("is Custom when a configured path merely resembles a managed one that is not installed", () => {
    // No `managed` means nothing to be equal to, whatever the path spells.
    expect(selectedNodeSource(resolution({ configured: { path: MANAGED, version: null, error: "gone" } }), "windows"))
      .toBe("custom");
  });

  /**
   * Selection follows `configured`, never `node.source`.
   *
   * A custom path that does not run leaves the daemon running the system Node — so a picker reading
   * what is *running* would move the reader's selection to a row they never chose, and the next Save
   * would make that accident permanent.
   */
  it("keeps Custom selected when the custom path is broken and the daemon fell back", () => {
    const res = resolution({
      configured: { path: "/opt/node18/bin/node", version: null, error: "is Node v18.20.4; v22 or newer is needed" },
      system: located("/usr/bin/node"),
      node: located("/usr/bin/node"),
    });
    expect(selectedNodeSource(res, "posix")).toBe("custom");
  });
});

describe("nodeSourceStates", () => {
  it("offers all three rows in a fixed order, whatever is available", () => {
    expect(nodeSourceStates(resolution()).map((s) => s.source)).toEqual(["system", "custom", "bundled"]);
  });

  it("refuses System with the resolver's own sentence", () => {
    const [system] = nodeSourceStates(resolution({ systemError: "no `node` on PATH" }));
    expect(system).toMatchObject({ selectable: false, reason: "no `node` on PATH" });
  });

  it("offers System when one was found, with what it is", () => {
    const [system] = nodeSourceStates(resolution({ system: located("/usr/bin/node", "22.14.0") }));
    expect(system).toMatchObject({ selectable: true, located: { path: "/usr/bin/node", version: "22.14.0" } });
    expect(system.reason).toBeUndefined();
  });

  it("keeps Custom selectable even when the configured path is broken", () => {
    // Choosing Custom is typing a path, not picking something that already works — and a reader
    // has to be able to see and correct their own broken choice.
    const states = nodeSourceStates(
      resolution({ configured: { path: "/opt/node18/bin/node", version: null, error: "is Node v18.20.4" } }),
    );
    const custom = states.find((s) => s.source === "custom")!;
    expect(custom.selectable).toBe(true);
    expect(custom.located).toBeNull();
    expect(custom.reason).toBe("is Node v18.20.4");
  });

  /**
   * A configured path that *is* the managed one belongs to Bundled, not to Custom.
   *
   * Both rows read `configured`, so under a Bundled selection the Custom row advertised the
   * downloaded binary as though the reader had chosen it — the same path and version printed twice
   * under two headings. Caught in the first screenshot of this page.
   */
  it("does not let Custom claim the managed path as its own", () => {
    const states = nodeSourceStates(
      resolution({
        configured: { path: MANAGED, version: "22.14.0", error: null },
        managed: { ...located(MANAGED), source: "managed" },
      }),
      "windows",
    );
    expect(states.find((s) => s.source === "custom")!.located).toBeNull();
    expect(states.find((s) => s.source === "bundled")!.located).toMatchObject({ path: MANAGED });
  });

  it("still shows a genuine custom path on the Custom row", () => {
    const states = nodeSourceStates(
      resolution({
        configured: { path: "C:\\tools\\node\\node.exe", version: "22.14.0", error: null },
        managed: { ...located(MANAGED), source: "managed" },
      }),
      "windows",
    );
    expect(states.find((s) => s.source === "custom")!.located).toMatchObject({ path: "C:\\tools\\node\\node.exe" });
  });

  it("cannot select Bundled before it is downloaded, and says nothing accusatory about it", () => {
    const bundled = nodeSourceStates(resolution()).find((s) => s.source === "bundled")!;
    expect(bundled.selectable).toBe(false);
    expect(bundled.located).toBeNull();
    // Not an error: the Download beside the row is what makes it selectable.
    expect(bundled.reason).toBeUndefined();
  });

  it("selects Bundled once one is installed", () => {
    const bundled = nodeSourceStates(resolution({ managed: { ...located(MANAGED), source: "managed" } }))
      .find((s) => s.source === "bundled")!;
    expect(bundled).toMatchObject({ selectable: true, located: { path: MANAGED } });
  });
});

/**
 * The Bundled row's button, and the regression it closes.
 *
 * The old page offered Download whenever the managed runtime was not the one *running*, which
 * incidentally kept a re-download reachable. Gating it on "nothing installed" took that away — and
 * with it the only route to a newer bundled Node once an older one was on disk. Raised by an
 * independent review.
 */
describe("bundledAction", () => {
  it("offers a download when nothing is installed", () => {
    expect(bundledAction(resolution())).toBe("download");
  });

  it("offers nothing when the installed one is the version CADRE ships", () => {
    expect(
      bundledAction(resolution({ managed: { ...located(MANAGED, "22.14.0"), source: "managed" }, managedVersion: "22.14.0" })),
    ).toBeNull();
  });

  it("offers an update when the installed one is a different version", () => {
    expect(
      bundledAction(resolution({ managed: { ...located(MANAGED, "22.12.0"), source: "managed" }, managedVersion: "22.14.0" })),
    ).toBe("update");
  });
});

describe("samePath", () => {
  it("folds case and separators on a windows machine only", () => {
    expect(samePath("C:\\a\\node.exe", "c:/a/node.exe", "windows")).toBe(true);
    expect(samePath("/a/node", "/A/node", "posix")).toBe(false);
    expect(samePath("/a/node", "/a/node", "posix")).toBe(true);
  });

  it("infers the style from the path when the machine has not said", () => {
    // The same fallback `usesWindowsPaths` gives every other caller: a drive letter is evidence.
    expect(samePath("C:\\a\\node.exe", "c:/a/node.exe", undefined)).toBe(true);
    expect(samePath("/a/node", "/A/node", undefined)).toBe(false);
  });
});
