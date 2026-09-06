import { expect, it } from "vitest";
import { retainAsepriteDraft, recoveredAsepriteDraft, forgetAsepriteDraft } from "./asepriteDrafts.js";
it("keeps recovery drafts separate across projects, sessions, machines and connections", () => {
  const scope = { machineId: "m1", contextId: "local", workspacePath: "/game" };
  const draft = { name: "Hero", bytes: new Uint8Array([1]) };
  retainAsepriteDraft(scope, draft);
  try {
    expect(recoveredAsepriteDraft({ ...scope })).toBe(draft);
    for (const other of [{ ...scope, workspacePath: "/other" }, { ...scope, contextId: "relay" },
      { ...scope, machineId: "m2" }, { machineId: "m1", contextId: "local", sessionId: "/game" }]) {
      expect(recoveredAsepriteDraft(other)).toBeUndefined();
    }
  } finally { forgetAsepriteDraft(scope); }
});
