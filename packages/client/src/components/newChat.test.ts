import { describe, expect, it } from "vitest";
import { newChatTarget } from "./newChat.js";
import type { HostGroup } from "./session-list.js";

/**
 * Which machine a `+` that names none starts on.
 *
 * This is the price of moving the `+` off the machine rows: those rows answered "which machine" by
 * *being* one, and the CHATS row has to infer it. So the inference is a pure function with its rules
 * in a fixed order, and the cases below are the order -- because the failure mode is not a crash, it
 * is a draft opening on a machine the reader did not mean.
 *
 * The fourth rule is the one worth having a test for at all: **it may answer nothing.** A project
 * listing only machines this caller cannot drive has no honest default, and picking one anyway would
 * produce a draft that cannot spawn.
 */

function host(over: Partial<HostGroup> = {}): HostGroup {
  return { machineId: "m-1", name: "Studio", online: true, sessions: [], paths: [], known: true, ...over };
}

/** Every machine is writable unless a case says otherwise. */
const anyWritable = () => true;
const noneWritable = () => false;

describe("newChatTarget", () => {
  it("prefers the box the reader is sitting at", () => {
    const hosts = [host({ machineId: "m-1" }), host({ machineId: "m-2" }), host({ machineId: "m-3" })];
    expect(newChatTarget(hosts, "m-2", anyWritable)).toBe("m-2");
  });

  /*
    ...even when it is one the reader can only watch. Rule 1 identifies a machine they already have
    in mind; only the *picking* in rule 3 has to be defensible, and landing somewhere else than where
    you are sitting would be the surprising answer. The draft itself says what it cannot do.
  */
  it("prefers it even when it is not writable", () => {
    const hosts = [host({ machineId: "m-1" }), host({ machineId: "m-2" })];
    expect(newChatTarget(hosts, "m-2", (id) => id !== "m-2")).toBe("m-2");
  });

  it("ignores this machine when the project does not list it", () => {
    const hosts = [host({ machineId: "m-1" }), host({ machineId: "m-2" })];
    // Falls through to rule 3 rather than returning a machine that is not on screen.
    expect(newChatTarget(hosts, "m-9", anyWritable)).toBe("m-1");
  });

  /*
    Not a guess: there is nothing to guess between. Offline and unwritable are both fine -- the
    per-machine menu offers `New chat here` on them too, and refusing here while the menu one row
    below accepts would be the two entry points disagreeing.

    This case used to include `known: false` and assert the same answer, which was the bug the
    review caught rather than a property: an unnameable machine is refused by the menu, so it must
    be refused here. The three cases below pin that.
  */
  it("takes the only machine, offline or read-only alike", () => {
    const hosts = [host({ machineId: "m-1", online: false })];
    expect(newChatTarget(hosts, undefined, noneWritable)).toBe("m-1");
  });

  it("otherwise takes the first machine that could actually run it", () => {
    const hosts = [
      host({ machineId: "m-offline", online: false }),
      host({ machineId: "m-unknown", known: false }),
      host({ machineId: "m-readonly" }),
      host({ machineId: "m-good" }),
    ];
    expect(newChatTarget(hosts, undefined, (id) => id !== "m-readonly")).toBe("m-good");
  });

  it("answers nothing when no machine qualifies", () => {
    const hosts = [host({ machineId: "m-1" }), host({ machineId: "m-2" })];
    expect(newChatTarget(hosts, undefined, noneWritable)).toBeUndefined();
  });

  it("answers nothing for a project with no machines at all", () => {
    expect(newChatTarget([], "m-1", anyWritable)).toBeUndefined();
  });

  /*
    The pending row is this box *before* it is enrolled: its id is a placeholder the relay would not
    accept, so a draft aimed there could not spawn. Its own row carries the enrol button that fixes
    this, which is the affordance a reader in that state needs.
  */
  it("never targets the pending row, even as the only one", () => {
    expect(newChatTarget([host({ machineId: "pending-local", pending: true })], undefined, anyWritable))
      .toBeUndefined();
  });

  /*
    A synthetic row -- one invented because a session named a machine the roster does not have --
    must not be a target under *any* rule, because `MachineRowMenu` refuses `New chat here` on
    exactly those. Both of these were live defects: rules 1 and 2 did not test `known`, so a lone
    synthetic host was handed over by "there is nothing to guess between", and one that matched
    `thisMachineId` was handed over by rule 1. Raised in review, 2026-08-28.
  */
  it("never targets a machine the roster does not name, even as the only one", () => {
    expect(newChatTarget([host({ machineId: "m-ghost", known: false })], undefined, anyWritable))
      .toBeUndefined();
  });

  it("never targets an unknown machine even when it is this box", () => {
    const hosts = [host({ machineId: "m-ghost", known: false }), host({ machineId: "m-real" })];
    expect(newChatTarget(hosts, "m-ghost", anyWritable)).toBe("m-real");
  });

  it("does not count an unknown row towards being the only machine", () => {
    const hosts = [host({ machineId: "m-ghost", known: false }), host({ machineId: "m-1", online: false })];
    // One *nameable* machine, so rule 2 hands it over despite being offline - the synthetic row must
    // not make this look like two and drop it to rule 3, which would refuse the offline one.
    expect(newChatTarget(hosts, undefined, anyWritable)).toBe("m-1");
  });

  it("does not count the pending row towards being the only machine", () => {
    const hosts = [host({ machineId: "pending-local", pending: true }), host({ machineId: "m-1", online: false })];
    /*
      One *real* machine beside the pending row, so rule 2 applies and hands it over even though it
      is offline. Counting the pending row would make this look like two machines, drop it to rule 3,
      and refuse the offline one -- leaving a project with exactly one usable machine unable to start
      a chat on it.
    */
    expect(newChatTarget(hosts, undefined, anyWritable)).toBe("m-1");
  });
});
