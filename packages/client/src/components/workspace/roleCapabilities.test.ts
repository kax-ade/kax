import { describe, expect, it } from "vitest";
import type { WorkspaceRole } from "@cadre/protocol";
import { workspaceRoleCapabilities, type WorkspaceCapability } from "./roleCapabilities.js";
import { en } from "../../i18n/catalogs/en/index.js";

describe("workspaceRoleCapabilities", () => {
  const cases: [WorkspaceRole | undefined, WorkspaceCapability[]][] = [
    ["owner", ["everything"]],
    ["admin", ["rename", "invite", "manageMembers"]],
    ["member", ["startSessions"]],
    ["viewer", ["readOnly"]],
    // Not `readOnly`: an unknown role is a role we cannot describe, and inventing a description
    // would be indistinguishable from knowing one.
    [undefined, []],
  ];

  for (const [role, expected] of cases) {
    it(`describes ${role ?? "an unknown role"}`, () => {
      expect(workspaceRoleCapabilities(role)).toEqual(expected);
    });
  }

  it("names only slugs the catalog can render", () => {
    for (const [role] of cases) {
      for (const slug of workspaceRoleCapabilities(role)) {
        expect(en.workspace.roles[slug]).toBeTypeOf("string");
      }
    }
  });

  /*
   * Machine reach is not a workspace capability, and saying it is would be an authorization claim
   * the relay contradicts. `permission_routes.go` gates the whole machine-permission surface on
   * `ownerOnly` - the *machine's* owner - and says in as many words that "a workspace admin is not
   * sufficient", because a permission on that plane is what lets somebody run commands on a host.
   * A workspace owner is not automatically a machine owner either: ownership is `machine.OwnerUserID`,
   * per machine. The honest per-person answer is the `machines:` line, which the relay supplies.
   */
  it("claims no authority over machines for any role", () => {
    for (const role of ["owner", "admin", "member", "viewer"] as const) {
      expect(workspaceRoleCapabilities(role).join(" ")).not.toMatch(/machine/i);
      for (const slug of workspaceRoleCapabilities(role)) {
        expect(en.workspace.roles[slug]).not.toMatch(/machine/i);
      }
    }
  });

  /** "everything" is scoped out loud, for the same reason: it is a claim about this workspace. */
  it("scopes the owner's summary to the workspace", () => {
    expect(en.workspace.roles.everything).toMatch(/workspace/i);
  });

  it("gives the owner a summary rather than an enumeration", () => {
    // The list would have to stay exhaustive to stay true, and it cannot.
    expect(workspaceRoleCapabilities("owner")).toHaveLength(1);
  });
});
